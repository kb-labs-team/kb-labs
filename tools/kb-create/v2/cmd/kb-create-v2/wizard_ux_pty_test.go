//go:build darwin || linux

package v2cli

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
)

func writeWizardUXTestIndex(t *testing.T, dir string) string {
	t.Helper()
	source := testReleaseCatalog(t, "2.0.0")
	source.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`},
		{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
		{ID: "gateway.bootstrap.adminEmail", Path: "/gateway/bootstrap/adminEmail"},
		{ID: "gateway.bootstrap.tenantId", Path: "/gateway/bootstrap/tenantId"},
		{ID: "gateway.bootstrap.password", Path: "/gateway/bootstrap/password", Secret: true, Generate: true, Env: "KB_BOOTSTRAP_ADMIN_PASSWORD", Services: []string{"gateway"}},
		{ID: "gateway.jwtSecret", Path: "/gateway/jwtSecret", Secret: true, Generate: true, Env: "GATEWAY_JWT_SECRET", Services: []string{"gateway"}},
	}
	source.Platforms[0].Host = testHostOnFreePort(t)
	source.Platforms[0].Profiles = map[string]contracts.ServiceGraph{"default": {PlatformVersion: "2.0.0"}}
	source.Adapters = []catalog.Adapter{{
		Component: catalog.Component{
			ID: "sqlite-stores", Version: "1.0.0",
			Package: "@kb/sqlite-stores", Tarball: "https://example.test/sqlite-stores.tgz", SHA256: "sqlite-stores",
		},
		Provides: []string{"documentDatabase"},
	}}
	release, err := sealTestCatalog(t, source)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(dir, "release-index.json")
	if err := os.WriteFile(indexPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return indexPath
}

func assertNoSecretInTree(t *testing.T, root, secret string) {
	t.Helper()
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(string(data), secret) {
			t.Fatalf("secret value leaked into file %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
}

func TestResumeWizardAcrossCtrlCPTY(t *testing.T) {
	launcher, _ := binaries(t)
	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	indexPath := writeWizardUXTestIndex(t, sb.Root())
	platRoot := filepath.Join(sb.Root(), "platform")
	const secretVal = "SuperSecretResumePass-948271!"

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Run 1: answer non-secret fields, type secret, press Ctrl-C on confirm prompt.
	sess, err := clitest.Start(ctx, sb.Command(launcher, "install", "--index", indexPath, "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatalf("clitest.Start run 1: %v", err)
	}
	prompts := []struct {
		wait  string
		value string
	}{
		{wait: "Project directory", value: ""},
		{wait: "Scenario [", value: "explore"},
		{wait: "Platform channel [", value: ""},
		{wait: "Optional components", value: "studio,workflow"},
		{wait: "Studio access [", value: "secured"},
		{wait: "Admin email:", value: "admin@example.com"},
		{wait: "Admin tenant:", value: "acme"},
	}
	for _, step := range prompts {
		if err := sess.WaitFor(ctx, step.wait); err != nil {
			t.Fatalf("run 1 WaitFor %q: %v\nscreen:\n%s", step.wait, err, sess.Screen())
		}
		if step.value != "" {
			if err := sess.Type(step.value); err != nil {
				t.Fatalf("run 1 Type %q: %v", step.value, err)
			}
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("run 1 Enter: %v", err)
		}
	}
	if err := sess.WaitFor(ctx, "Admin password:"); err != nil {
		t.Fatalf("run 1 WaitFor Admin password: %v\nscreen:\n%s", err, sess.Screen())
	}
	time.Sleep(100 * time.Millisecond)
	if err := sess.Type(secretVal); err != nil {
		t.Fatalf("run 1 Type secret: %v", err)
	}
	if err := sess.Press(clitest.KeyEnter); err != nil {
		t.Fatalf("run 1 Enter secret: %v", err)
	}
	if err := sess.WaitFor(ctx, "Confirm admin password:"); err != nil {
		t.Fatalf("run 1 WaitFor Confirm admin password: %v\nscreen:\n%s", err, sess.Screen())
	}
	time.Sleep(100 * time.Millisecond)
	if err := sess.Press(clitest.KeyCtrlC); err != nil {
		t.Fatalf("run 1 Ctrl-C: %v", err)
	}
	exit, err := sess.Wait(ctx)
	if err != nil {
		t.Fatalf("run 1 Wait: %v", err)
	}
	if exit.Code == 0 {
		t.Fatalf("expected non-zero exit after Ctrl-C, got %+v", exit)
	}
	if err := sess.TTYRestored(); err != nil {
		t.Fatalf("TTY state not restored after Ctrl-C: %v", err)
	}
	if strings.Contains(sess.Screen(), secretVal) {
		t.Fatalf("secret leaked into PTY output")
	}
	_ = sess.Close()

	statePath := filepath.Join(platRoot, "state", "scenarios", "explore.json")
	stateInfo, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("expected persisted scenario state at %s after Ctrl-C: %v", statePath, err)
	}
	if stateInfo.Mode().Perm() != 0o600 {
		t.Fatalf("scenario state permissions = %o, want 0600", stateInfo.Mode().Perm())
	}
	stateBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"scenarioId": "explore"`, `"access.mode": "secured"`, `"admin.email": "admin@example.com"`, `"admin.tenant": "acme"`} {
		if !strings.Contains(string(stateBytes), want) {
			t.Fatalf("saved state missing %s:\n%s", want, stateBytes)
		}
	}
	for _, forbid := range []string{"admin.password", "jwt.secret", secretVal} {
		if strings.Contains(string(stateBytes), forbid) {
			t.Fatalf("saved state leaked forbidden field/value %q", forbid)
		}
	}
	assertNoSecretInTree(t, sb.Root(), secretVal)
	if _, err := os.Stat(filepath.Join(platRoot, "current", ".kb", "v2", "receipt.json")); !os.IsNotExist(err) {
		t.Fatalf("unexpected receipt created after Ctrl-C: err=%v", err)
	}

	// Run 2: rerun with --resume and verify non-secret answers are restored without re-prompting.
	sess2, err := clitest.Start(ctx, sb.Command(launcher, "install", "--resume", "--index", indexPath, "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatalf("clitest.Start run 2: %v", err)
	}
	t.Cleanup(func() { _ = sess2.Close() })

	for _, step := range []struct {
		wait  string
		value string
	}{
		{wait: "Project directory", value: ""},
		{wait: "Platform channel [", value: ""},
		{wait: "Optional components", value: "studio,workflow"},
	} {
		if err := sess2.WaitFor(ctx, step.wait); err != nil {
			t.Fatalf("run 2 WaitFor %q: %v\nscreen:\n%s", step.wait, err, sess2.Screen())
		}
		if step.value != "" {
			if err := sess2.Type(step.value); err != nil {
				t.Fatalf("run 2 Type %q: %v", step.value, err)
			}
		}
		if err := sess2.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("run 2 Enter: %v", err)
		}
	}
	if err := sess2.WaitFor(ctx, "Admin password:"); err != nil {
		t.Fatalf("run 2 WaitFor Admin password: %v\nscreen:\n%s", err, sess2.Screen())
	}
	screen := sess2.Screen()
	if !strings.Contains(screen, `Resuming saved answers for scenario "explore"`) {
		t.Fatalf("run 2 did not announce resumed scenario:\n%s", screen)
	}
	for _, skipped := range []string{"Scenario [", "Studio access [", "Admin email:", "Admin tenant:"} {
		if strings.Contains(screen, skipped) {
			t.Fatalf("run 2 re-prompted for saved answer %q:\n%s", skipped, screen)
		}
	}
	// Generate password + jwt secret, then decline the review summary cleanly.
	if err := sess2.Press(clitest.KeyEnter); err != nil {
		t.Fatalf("run 2 Enter password generate: %v", err)
	}
	if err := sess2.WaitFor(ctx, "Session signing secret:"); err != nil {
		t.Fatalf("run 2 WaitFor Session signing secret: %v\nscreen:\n%s", err, sess2.Screen())
	}
	if err := sess2.Press(clitest.KeyEnter); err != nil {
		t.Fatalf("run 2 Enter jwt generate: %v", err)
	}
	if err := sess2.WaitFor(ctx, "Proceed with installation? [Y/n]"); err != nil {
		t.Fatalf("run 2 WaitFor review prompt: %v\nscreen:\n%s", err, sess2.Screen())
	}
	screen = sess2.Screen()
	for _, want := range []string{"Review installation summary:", "Scenario: explore", "Platform root: " + platRoot, "Access mode: secured", "Components: studio, workflow"} {
		if !strings.Contains(screen, want) {
			t.Fatalf("run 2 review summary missing %q:\n%s", want, screen)
		}
	}
	if err := sess2.Type("n"); err != nil {
		t.Fatal(err)
	}
	if err := sess2.Press(clitest.KeyEnter); err != nil {
		t.Fatal(err)
	}
	exit2, err := sess2.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if exit2.Code == 0 {
		t.Fatalf("expected non-zero exit when declining review prompt, got %+v", exit2)
	}
	if strings.Contains(sess2.Screen(), "Applying installation") {
		t.Fatalf("install started applying after declining review prompt:\n%s", sess2.Screen())
	}
	if _, err := os.Stat(filepath.Join(platRoot, "current", ".kb", "v2", "receipt.json")); !os.IsNotExist(err) {
		t.Fatalf("unexpected receipt created after declining review: err=%v", err)
	}
}

func TestReviewSummaryDeclineAndConfirmPTY(t *testing.T) {
	launcher, _ := binaries(t)
	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	indexPath := writeWizardUXTestIndex(t, sb.Root())
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	walkWizardToReview := func(t *testing.T, platRoot string) *clitest.Session {
		t.Helper()
		sess, err := clitest.Start(ctx, sb.Command(launcher, "install", "--index", indexPath, "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
		if err != nil {
			t.Fatalf("clitest.Start: %v", err)
		}
		t.Cleanup(func() { _ = sess.Close() })
		for _, step := range []struct {
			wait  string
			value string
		}{
			{wait: "Project directory", value: ""},
			{wait: "Scenario [", value: "custom"},
			{wait: "Platform channel [", value: ""},
			{wait: "Optional components", value: "studio,mcp"},
			{wait: "Studio access [", value: "local"},
		} {
			if err := sess.WaitFor(ctx, step.wait); err != nil {
				t.Fatalf("WaitFor %q: %v\nscreen:\n%s", step.wait, err, sess.Screen())
			}
			if step.value != "" {
				if err := sess.Type(step.value); err != nil {
					t.Fatal(err)
				}
			}
			if err := sess.Press(clitest.KeyEnter); err != nil {
				t.Fatal(err)
			}
		}
		if err := sess.WaitFor(ctx, "Proceed with installation? [Y/n]"); err != nil {
			t.Fatalf("WaitFor review prompt: %v\nscreen:\n%s", err, sess.Screen())
		}
		screen := sess.Screen()
		for _, want := range []string{"Review installation summary:", "Scenario: custom", "Platform root: " + platRoot, "Components: mcp, studio", "Access mode: local"} {
			if !strings.Contains(screen, want) {
				t.Fatalf("review summary missing %q:\n%s", want, screen)
			}
		}
		return sess
	}

	t.Run("decline performs zero filesystem mutations", func(t *testing.T) {
		platRoot := filepath.Join(sb.Root(), "decline-platform")
		sess := walkWizardToReview(t, platRoot)
		if err := sess.Type("n"); err != nil {
			t.Fatal(err)
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatal(err)
		}
		exit, err := sess.Wait(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if exit.Code == 0 {
			t.Fatalf("expected non-zero exit on decline, got %+v", exit)
		}
		screen := sess.Screen()
		if !strings.Contains(screen, "Installation cancelled. No changes were applied.") || strings.Contains(screen, "Applying installation") {
			t.Fatalf("unexpected screen on decline:\n%s", screen)
		}
		if _, err := os.Stat(platRoot); !os.IsNotExist(err) {
			t.Fatalf("expected zero filesystem mutations on decline, but %s exists (err=%v)", platRoot, err)
		}
	})

	t.Run("confirm proceeds to apply", func(t *testing.T) {
		platRoot := filepath.Join(sb.Root(), "confirm-platform")
		sess := walkWizardToReview(t, platRoot)
		if err := sess.Type("y"); err != nil {
			t.Fatal(err)
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatal(err)
		}
		if err := sess.WaitFor(ctx, "Applying installation"); err != nil {
			t.Fatalf("expected confirm to enter apply phase: %v\nscreen:\n%s", err, sess.Screen())
		}
		_, _ = sess.Wait(ctx)
	})
}

func TestDoctorFixInteractivePromptPTY(t *testing.T) {
	launcher, _ := binaries(t)
	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	platRoot := filepath.Join(sb.Root(), "installed")
	port := freeAllocatedGatewayPortWithOffsets(t)
	writeVersionedReceipt(t, platRoot, contracts.InstallReceipt{
		ID:             "doctor-pty-r1",
		InstallationID: "doctor-pty-inst",
		Plan: contracts.ResolvedInstallPlan{
			Schema:       contracts.ResolvedPlanSchema,
			ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.5.0", Services: []contracts.Service{{ID: "gateway", Command: "serve", Port: port, HealthCheck: "/health", Required: true}}},
			Host:         &contracts.HostSpec{Command: "/bin/sh", HealthURL: fmt.Sprintf("http://127.0.0.1:%d/health", port)},
			Request:      contracts.InstallRequest{GatewayURL: fmt.Sprintf("http://127.0.0.1:%d", port)},
		},
	})
	state, err := host.StateForRoot(platRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeStaleState := func(t *testing.T) os.FileInfo {
		t.Helper()
		cmd := exec.Command("true")
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		deadPID := cmd.Process.Pid
		pidPayload, err := json.Marshal(map[string]any{
			"pid":             deadPID,
			"installationId":  "doctor-pty-inst",
			"processIdentity": "dead-token",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(state.HostPID(), pidPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(state.OperationLock(), []byte(fmt.Sprintf("%d update\n", deadPID)), 0o600); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(state.OperationLock())
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	lockBefore := writeStaleState(t)
	registryPath := filepath.Join(sb.Root(), "xdg", "data", "kb-create", "gateway-roots.json")
	if err := os.Remove(registryPath); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// 1. Declining (n) performs zero mutations.
	sessDecline, err := clitest.Start(ctx, sb.Command(launcher, "doctor", "--fix", "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatal(err)
	}
	if err := sessDecline.WaitFor(ctx, "Apply these repairs? [y/N]"); err != nil {
		t.Fatalf("doctor --fix did not prompt: %v\nscreen:\n%s", err, sessDecline.Screen())
	}
	screen := sessDecline.Screen()
	for _, want := range []string{"Planned repair actions for " + platRoot, "Remove stale host PID file", "Clear stale operation lock metadata", "Restore Gateway registry entry"} {
		if !strings.Contains(screen, want) {
			t.Fatalf("doctor --fix prompt missing %q:\n%s", want, screen)
		}
	}
	if err := sessDecline.Type("n"); err != nil {
		t.Fatal(err)
	}
	if err := sessDecline.Press(clitest.KeyEnter); err != nil {
		t.Fatal(err)
	}
	exitDecline, err := sessDecline.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if exitDecline.Code == 0 {
		t.Fatalf("expected non-zero exit when declining doctor --fix, got %+v", exitDecline)
	}
	if !strings.Contains(sessDecline.Screen(), "KB_INSTALL_OPERATION_CANCELLED") {
		t.Fatalf("expected cancellation code on decline:\n%s", sessDecline.Screen())
	}
	_ = sessDecline.Close()
	if _, err := os.Stat(state.HostPID()); err != nil {
		t.Fatalf("declining doctor --fix removed stale host.pid: %v", err)
	}
	if info, err := os.Stat(state.OperationLock()); err != nil || info.Size() == 0 {
		t.Fatalf("declining doctor --fix mutated operation.lock: info=%v err=%v", info, err)
	}
	if _, err := os.Stat(registryPath); !os.IsNotExist(err) {
		t.Fatalf("declining doctor --fix wrote gateway registry: err=%v", err)
	}

	// 2. Confirming (y) executes the exact approved repairs.
	sessConfirm, err := clitest.Start(ctx, sb.Command(launcher, "doctor", "--fix", "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatal(err)
	}
	if err := sessConfirm.WaitFor(ctx, "Apply these repairs? [y/N]"); err != nil {
		t.Fatalf("doctor --fix confirm run did not prompt: %v\nscreen:\n%s", err, sessConfirm.Screen())
	}
	if err := sessConfirm.Type("y"); err != nil {
		t.Fatal(err)
	}
	if err := sessConfirm.Press(clitest.KeyEnter); err != nil {
		t.Fatal(err)
	}
	exitConfirm, err := sessConfirm.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if exitConfirm.Code != 0 {
		t.Fatalf("doctor --fix confirm failed: %+v\nscreen:\n%s", exitConfirm, sessConfirm.Screen())
	}
	_ = sessConfirm.Close()
	if _, err := os.Stat(state.HostPID()); !os.IsNotExist(err) {
		t.Fatalf("confirming doctor --fix did not remove stale host.pid: err=%v", err)
	}
	if lockAfter, err := os.Stat(state.OperationLock()); err != nil || !os.SameFile(lockBefore, lockAfter) || lockAfter.Size() != 0 {
		t.Fatalf("confirming doctor --fix did not clear operation.lock keeping inode: info=%v err=%v", lockAfter, err)
	}
	if _, err := os.Stat(registryPath); err != nil {
		t.Fatalf("confirming doctor --fix did not restore gateway registry: %v", err)
	}

	// 3. Non-interactive --yes skips confirmation prompt even inside a PTY.
	_ = writeStaleState(t)
	sessYes, err := clitest.Start(ctx, sb.Command(launcher, "doctor", "--fix", "--yes", "--platform-root", platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatal(err)
	}
	exitYes, err := sessYes.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if exitYes.Code != 0 {
		t.Fatalf("doctor --fix --yes failed: %+v\nscreen:\n%s", exitYes, sessYes.Screen())
	}
	if strings.Contains(sessYes.Screen(), "Apply these repairs?") {
		t.Fatalf("doctor --fix --yes unexpectedly prompted:\n%s", sessYes.Screen())
	}
	_ = sessYes.Close()
	if _, err := os.Stat(state.HostPID()); !os.IsNotExist(err) {
		t.Fatalf("doctor --fix --yes did not remove stale host.pid: err=%v", err)
	}
}
