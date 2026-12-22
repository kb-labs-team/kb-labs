//go:build !windows

package installer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/create/v2/contracts"
)

const (
	wizardCommandTimeout = 5 * time.Minute
	wizardPromptTimeout  = 30 * time.Second
	cliCommandTimeout    = 3 * time.Minute
)

var (
	planLineRegexp   = regexp.MustCompile(`(?m)^Plan: platform\s+\S+`)
	receiptRelSubdir = filepath.Join("current", ".kb", "v2", "receipt.json")
)

type wizardPromptStep struct {
	name   string
	prompt string
	answer string
}

type isolatedInstallerEnv struct {
	homeDir      string
	xdgDataDir   string
	kbHome       string
	platformRoot string
	gatewayURL   string
	envMap       map[string]string
	envSlice     []string
}

type ambientEntry struct {
	rel     string
	mode    fs.FileMode
	size    int64
	modTime int64
	isDir   bool
}

type ambientSnapshot struct {
	path    string
	exists  bool
	entries []ambientEntry
}

// TestRealWizardPTY drives the real kb-create binary inside a POSIX PTY through
// the interactive install wizard prompts using an isolated HOME, XDG_DATA_HOME,
// KB_HOME, KB_PLATFORM_ROOT, and KB_RELEASE_INDEX.
func TestRealWizardPTY(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	releaseIndex := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX"))
	if kbCreateBin == "" || releaseIndex == "" {
		t.Skip("set KB_CREATE_BIN and KB_RELEASE_INDEX to run live PTY wizard suite")
	}

	absBin, absIndex := requireExecutableAndFile(t, kbCreateBin, releaseIndex)
	ambientBefore := captureAmbientSnapshots(t)
	iso := newIsolatedInstallerEnv(t, absIndex)

	t.Cleanup(func() {
		stopPlatformHostBestEffort(t, absBin, iso)
	})

	ctx, cancel := context.WithTimeout(context.Background(), wizardCommandTimeout)
	defer cancel()

	args := []string{
		"install",
		"--index", absIndex,
		"--platform-root", iso.platformRoot,
		"--gateway-url", iso.gatewayURL,
	}
	sess, err := clitest.Start(ctx, clitest.Command{
		Path: absBin,
		Args: args,
		Dir:  iso.homeDir,
		Env:  envSliceToMap(iso.envSlice),
	}, clitest.Options{
		Rows:        40,
		Cols:        120,
		ArtifactDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("start real kb-create PTY session: %v", err)
	}
	t.Cleanup(func() {
		_ = sess.Close()
	})

	bannerCtx, bannerCancel := context.WithTimeout(ctx, wizardPromptTimeout)
	if err := sess.WaitFor(bannerCtx, "Set up KB Labs"); err != nil {
		bannerCancel()
		t.Fatalf("expected wizard banner: %v\nscreen:\n%s", err, sess.Screen())
	}
	bannerCancel()

	steps := []wizardPromptStep{
		{
			name:   "project directory",
			prompt: "Project directory",
			answer: "",
		},
		{
			name:   "scenario",
			prompt: "Scenario [",
			answer: "",
		},
		{
			name:   "platform channel",
			prompt: "Platform channel [",
			answer: "",
		},
		{
			name:   "optional components",
			prompt: "Optional components",
			answer: "",
		},
		{
			name:   "studio access",
			prompt: "Studio access [",
			answer: "local",
		},
	}

	for _, step := range steps {
		stepCtx, stepCancel := context.WithTimeout(ctx, wizardPromptTimeout)
		if err := sess.WaitFor(stepCtx, step.prompt); err != nil {
			stepCancel()
			t.Fatalf("expected %s prompt (%q): %v\nscreen:\n%s", step.name, step.prompt, err, sess.Screen())
		}
		stepCancel()
		if step.answer != "" {
			if err := sess.Type(step.answer); err != nil {
				t.Fatalf("type answer for %s prompt: %v", step.name, err)
			}
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("submit answer for %s prompt: %v", step.name, err)
		}
	}

	planCtx, planCancel := context.WithTimeout(ctx, 2*time.Minute)
	if err := sess.WaitFor(planCtx, "Plan: platform"); err != nil {
		planCancel()
		t.Fatalf("expected resolved install plan output: %v\nscreen:\n%s", err, sess.Screen())
	}
	planCancel()

	if !planLineRegexp.MatchString(sess.Screen()) {
		t.Fatalf("expected Plan line matching %s\nscreen:\n%s", planLineRegexp.String(), sess.Screen())
	}

	exit, err := sess.Wait(ctx)
	if err != nil {
		t.Fatalf("wait for kb-create interactive wizard: %v\nscreen:\n%s", err, sess.Screen())
	}
	if exit.Code != 0 || exit.Signal != "" {
		t.Fatalf("kb-create interactive wizard exited code=%d signal=%q\nscreen:\n%s", exit.Code, exit.Signal, sess.Screen())
	}
	if err := sess.TTYRestored(); err != nil {
		t.Fatalf("PTY terminal state was not restored after wizard exit: %v", err)
	}
	if err := sess.AssertNoSecret(); err != nil {
		t.Fatalf("secret leaked in wizard PTY output: %v", err)
	}

	receipt, receiptBytes := readActiveReceipt(t, iso.platformRoot)
	if len(bytes.TrimSpace(receiptBytes)) == 0 {
		t.Fatal("active receipt file is empty")
	}
	if strings.TrimSpace(receipt.InstallationID) == "" {
		t.Fatalf("active receipt missing installationId: %s", string(receiptBytes))
	}
	if strings.TrimSpace(receipt.Plan.ServiceGraph.PlatformVersion) == "" {
		t.Fatalf("active receipt missing platform version: %s", string(receiptBytes))
	}
	assertCurrentSymlinkValid(t, iso.platformRoot)

	statusPayload, exitCode, rawStatus := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if exitCode != 0 {
		t.Fatalf("kb-create status --json exited %d: %s", exitCode, rawStatus)
	}
	assertStatusHealthy(t, statusPayload, receipt.Plan.ServiceGraph.PlatformVersion, rawStatus)

	stopPlatformHostBestEffort(t, absBin, iso)
	assertNoLiveHostProcesses(t, iso.platformRoot)
	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}

func requireExecutableAndFile(t *testing.T, binPath, filePath string) (string, string) {
	t.Helper()
	absBin, err := filepath.Abs(binPath)
	if err != nil {
		t.Fatalf("resolve KB_CREATE_BIN %q: %v", binPath, err)
	}
	info, err := os.Stat(absBin)
	if err != nil {
		t.Fatalf("stat KB_CREATE_BIN %q: %v", absBin, err)
	}
	if info.IsDir() || info.Mode()&0o111 == 0 {
		t.Fatalf("KB_CREATE_BIN %q is not executable (mode=%v)", absBin, info.Mode())
	}
	absFile := mustAbsExistingFile(t, "KB_RELEASE_INDEX", filePath)
	return absBin, absFile
}

func mustAbsExistingFile(t *testing.T, label, path string) string {
	t.Helper()
	abs, err := filepath.Abs(path)
	if err != nil {
		t.Fatalf("resolve %s %q: %v", label, path, err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		t.Fatalf("stat %s %q: %v", label, abs, err)
	}
	if info.IsDir() {
		t.Fatalf("%s %q must be a file, got directory", label, abs)
	}
	return abs
}

func newIsolatedInstallerEnv(t *testing.T, releaseIndex string) isolatedInstallerEnv {
	t.Helper()
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	xdgDataDir := filepath.Join(base, "xdg-data")
	kbHome := filepath.Join(homeDir, ".kb")
	platformRoot := filepath.Join(base, "platform")
	for _, dir := range []string{homeDir, xdgDataDir, kbHome, platformRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("create isolated dir %q: %v", dir, err)
		}
	}
	gatewayURL := freeLoopbackURL(t)
	envMap := map[string]string{
		"HOME":             homeDir,
		"XDG_DATA_HOME":    xdgDataDir,
		"KB_HOME":          kbHome,
		"KB_PLATFORM_ROOT": platformRoot,
		"KB_RELEASE_INDEX": releaseIndex,
		"NO_COLOR":         "1",
	}
	return isolatedInstallerEnv{
		homeDir:      homeDir,
		xdgDataDir:   xdgDataDir,
		kbHome:       kbHome,
		platformRoot: platformRoot,
		gatewayURL:   gatewayURL,
		envMap:       envMap,
		envSlice:     mergeEnvSlice(os.Environ(), envMap),
	}
}

func freeLoopbackURL(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return "http://" + addr
}

func mergeEnvSlice(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		m[k] = v
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+m[k])
	}
	return out
}

func captureAmbientSnapshots(t *testing.T) []ambientSnapshot {
	t.Helper()
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return nil
	}
	targets := []string{
		filepath.Join(home, ".kb"),
		filepath.Join(home, ".local", "share", "kb-create"),
	}
	snaps := make([]ambientSnapshot, 0, len(targets))
	for _, target := range targets {
		snaps = append(snaps, snapshotDirTree(t, target))
	}
	return snaps
}

func snapshotDirTree(t *testing.T, root string) ambientSnapshot {
	t.Helper()
	info, err := os.Lstat(root)
	if err != nil {
		if os.IsNotExist(err) {
			return ambientSnapshot{path: root, exists: false}
		}
		t.Fatalf("lstat ambient dir %q: %v", root, err)
	}
	if !info.IsDir() {
		return ambientSnapshot{
			path:   root,
			exists: true,
			entries: []ambientEntry{{
				rel:     ".",
				mode:    info.Mode(),
				size:    info.Size(),
				modTime: info.ModTime().UnixNano(),
				isDir:   false,
			}},
		}
	}
	var entries []ambientEntry
	walkErr := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			return relErr
		}
		fi, statErr := d.Info()
		if statErr != nil {
			return statErr
		}
		entries = append(entries, ambientEntry{
			rel:     filepath.ToSlash(rel),
			mode:    fi.Mode(),
			size:    fi.Size(),
			modTime: fi.ModTime().UnixNano(),
			isDir:   d.IsDir(),
		})
		return nil
	})
	if walkErr != nil {
		t.Fatalf("walk ambient dir %q: %v", root, walkErr)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].rel < entries[j].rel })
	return ambientSnapshot{path: root, exists: true, entries: entries}
}

func assertAmbientSnapshotsUnchanged(t *testing.T, before []ambientSnapshot) {
	t.Helper()
	for _, prev := range before {
		after := snapshotDirTree(t, prev.path)
		if prev.exists != after.exists {
			t.Fatalf("ambient directory %q existence changed: before=%v after=%v", prev.path, prev.exists, after.exists)
		}
		if len(prev.entries) != len(after.entries) {
			t.Fatalf("ambient directory %q entry count changed: before=%d after=%d", prev.path, len(prev.entries), len(after.entries))
		}
		for i := range prev.entries {
			if prev.entries[i] != after.entries[i] {
				t.Fatalf("ambient directory %q modified at %+v -> %+v", prev.path, prev.entries[i], after.entries[i])
			}
		}
	}
}

func readActiveReceipt(t *testing.T, platformRoot string) (contracts.InstallReceipt, []byte) {
	t.Helper()
	receiptPath := filepath.Join(platformRoot, receiptRelSubdir)
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		t.Fatalf("read active receipt %q: %v", receiptPath, err)
	}
	var rec contracts.InstallReceipt
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("decode active receipt %q: %v", receiptPath, err)
	}
	return rec, raw
}

func assertCurrentSymlinkValid(t *testing.T, platformRoot string) string {
	t.Helper()
	currentLink := filepath.Join(platformRoot, "current")
	target, err := os.Readlink(currentLink)
	if err != nil {
		t.Fatalf("read current symlink %q: %v", currentLink, err)
	}
	resolved := target
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(platformRoot, target)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		t.Fatalf("stat current symlink target %q: %v", resolved, err)
	}
	if !info.IsDir() {
		t.Fatalf("current symlink target %q is not a directory", resolved)
	}
	return target
}

func runKBCreateJSON(t *testing.T, parent context.Context, bin string, iso isolatedInstallerEnv, args ...string) (map[string]any, int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, cliCommandTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = iso.homeDir
	cmd.Env = iso.envSlice
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			t.Fatalf("run %s %v: %v (stderr=%s)", bin, args, err, stderr.String())
		}
	}

	raw := strings.TrimSpace(stdout.String())
	combined := raw
	if se := strings.TrimSpace(stderr.String()); se != "" {
		combined = fmt.Sprintf("stdout=%s stderr=%s", raw, se)
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatalf("decode JSON output from %s %v (exit=%d): %v (%s)", bin, args, exitCode, err, combined)
	}
	return payload, exitCode, combined
}

func assertStatusHealthy(t *testing.T, payload map[string]any, wantVersion, raw string) {
	t.Helper()
	if payload["ok"] != true {
		t.Fatalf("status ok != true: %s", raw)
	}
	if payload["installed"] != true {
		t.Fatalf("status installed != true: %s", raw)
	}
	if gotVersion, _ := payload["installedVersion"].(string); gotVersion != wantVersion {
		t.Fatalf("status installedVersion=%q, want %q: %s", gotVersion, wantVersion, raw)
	}
	if hostObj, ok := payload["host"].(map[string]any); ok {
		if state, _ := hostObj["state"].(string); state == "unhealthy" {
			t.Fatalf("status host.state is unhealthy: %s", raw)
		}
	}
	if running, _ := payload["running"].(bool); running {
		if reachable, _ := payload["reachable"].(bool); !reachable {
			t.Fatalf("status reports running=true but reachable!=true: %s", raw)
		}
	}
}

func stopPlatformHostBestEffort(t *testing.T, bin string, iso isolatedInstallerEnv) {
	t.Helper()
	if _, err := os.Stat(filepath.Join(iso.platformRoot, receiptRelSubdir)); err != nil {
		if os.IsNotExist(err) {
			return
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "stop", "--platform-root", iso.platformRoot, "--json")
	cmd.Dir = iso.homeDir
	cmd.Env = iso.envSlice
	_ = cmd.Run()
}

func assertNoLiveHostProcesses(t *testing.T, platformRoot string) {
	t.Helper()
	hostStateDir := filepath.Join(platformRoot, "installer", "host")
	for _, name := range []string{"host.pid", "supervisor.pid"} {
		pidPath := filepath.Join(hostStateDir, name)
		data, err := os.ReadFile(pidPath)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			t.Fatalf("read PID file %q: %v", pidPath, err)
		}
		pid := parseRecordedPID(data)
		if pid <= 0 {
			continue
		}
		if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
			t.Fatalf("process %d from %s is still alive (err=%v)", pid, name, err)
		}
	}
}

func parseRecordedPID(data []byte) int {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return 0
	}
	var doc struct {
		PID int `json:"pid"`
	}
	if err := json.Unmarshal([]byte(trimmed), &doc); err == nil && doc.PID > 0 {
		return doc.PID
	}
	if pid, err := strconv.Atoi(trimmed); err == nil && pid > 0 {
		return pid
	}
	return 0
}

func envSliceToMap(slice []string) map[string]string {
	out := make(map[string]string, len(slice))
	for _, entry := range slice {
		if k, v, ok := strings.Cut(entry, "="); ok {
			out[k] = v
		}
	}
	return out
}
