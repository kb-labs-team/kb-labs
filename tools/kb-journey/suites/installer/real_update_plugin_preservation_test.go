//go:build !windows

package installer_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

const (
	pluginPreservationTimeout = 10 * time.Minute
	httpRequestTimeout        = 15 * time.Second
	maxHostLogPreviewChars    = 200
)

type preservedPluginLockEntry struct {
	Key                  string
	Package              string `json:"package"`
	Version              string `json:"version"`
	Source               string `json:"source"`
	MarketplaceSource    string `json:"marketplaceSource"`
	MarketplaceSourceURL string `json:"marketplaceSourceUrl"`
	ArtifactSHA256       string `json:"artifactSha256"`
	Integrity            string `json:"integrity"`
	Enabled              bool   `json:"enabled"`
}

// TestRealUpdatePreservedPluginAvailability drives the real kb-create binary
// through clean V1 install, V1 -> V2 update (omitting --platform-channel to
// guard channel inheritance), restart, and live post-restart assertions that a
// preserved marketplace npm plugin remains locked identically, listed by the
// marketplace API, mounted in studio/registry, reachable on its optional route,
// and free of INTEGRITY_MISMATCH diagnostics in installer/host/host.jsonl.
// case: S-023.23
func TestRealUpdatePreservedPluginAvailability(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	indexV1Path := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V1"))
	indexV2Path := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V2"))
	pluginID := strings.TrimSpace(os.Getenv("KB_PRESERVED_PLUGIN_ID"))
	if kbCreateBin == "" || indexV1Path == "" || indexV2Path == "" || pluginID == "" {
		t.Skip("set KB_CREATE_BIN, KB_RELEASE_INDEX_V1, KB_RELEASE_INDEX_V2, and KB_PRESERVED_PLUGIN_ID to run live update plugin preservation suite")
	}

	absBin, absV1 := requireExecutableAndFile(t, kbCreateBin, indexV1Path)
	absV2 := mustAbsExistingFile(t, "KB_RELEASE_INDEX_V2", indexV2Path)

	v1, v1IndexChannel, err := readVersionAndChannelFromIndex(absV1)
	if err != nil {
		t.Fatalf("read V1 release index: %v", err)
	}
	v2, _, err := readVersionAndChannelFromIndex(absV2)
	if err != nil {
		t.Fatalf("read V2 release index: %v", err)
	}
	if v1 == v2 {
		t.Fatalf("expected distinct V1 and V2 release index versions, got %q", v1)
	}

	var projectDir string
	if rawProject := strings.TrimSpace(os.Getenv("KB_TEST_PROJECT_ROOT")); rawProject != "" {
		absProject, absErr := filepath.Abs(rawProject)
		if absErr != nil {
			t.Fatalf("resolve KB_TEST_PROJECT_ROOT %q: %v", rawProject, absErr)
		}
		info, statErr := os.Stat(absProject)
		if statErr != nil || !info.IsDir() {
			t.Fatalf("KB_TEST_PROJECT_ROOT %q must be an existing directory (err=%v)", absProject, statErr)
		}
		projectDir = absProject
	} else {
		projectDir = filepath.Join(t.TempDir(), "project")
		if err := os.MkdirAll(projectDir, 0o755); err != nil {
			t.Fatalf("create disposable project dir %q: %v", projectDir, err)
		}
	}
	pluginRoute := strings.TrimSpace(os.Getenv("KB_PRESERVED_PLUGIN_ROUTE"))

	ambientBefore := captureAmbientSnapshots(t)
	iso := newIsolatedInstallerEnv(t, absV1)
	t.Cleanup(func() {
		stopPlatformHostBestEffort(t, absBin, iso)
	})

	ctx, cancel := context.WithTimeout(context.Background(), pluginPreservationTimeout)
	defer cancel()

	// 1. Clean install at V1 with project registration.
	applyArgs := []string{
		"apply",
		"--index", absV1,
		"--platform-root", iso.platformRoot,
		"--gateway-url", iso.gatewayURL,
		"--project-root", projectDir,
		"--json",
	}
	if v1IndexChannel == contracts.ChannelCanary {
		applyArgs = append(applyArgs, "--platform-channel", string(v1IndexChannel))
	}
	applyPayload, code, rawApply := runKBCreateJSON(t, ctx, absBin, iso, applyArgs...)
	if code != 0 || applyPayload["ok"] != true {
		t.Fatalf("clean apply V1 (%s) failed (exit=%d): %s", v1, code, rawApply)
	}
	v1Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v1Receipt.Plan.ServiceGraph.PlatformVersion; got != v1 {
		t.Fatalf("V1 active receipt version=%q, want %q", got, v1)
	}
	v1Channel := strings.TrimSpace(v1Receipt.Plan.PlatformChannel)
	v1LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	statusV1, code, rawStatusV1 := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V1 apply exited %d: %s", code, rawStatusV1)
	}
	assertStatusHealthy(t, statusV1, v1, rawStatusV1)

	// 2. Verify target plugin in current/.kb/marketplace.lock before update.
	lockPath := filepath.Join(iso.platformRoot, "current", ".kb", "marketplace.lock")
	beforeLockBytes, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read V1 marketplace lock %q: %v", lockPath, err)
	}
	beforeEntry, err := parsePreservedPluginLockEntry(beforeLockBytes, pluginID)
	if err != nil {
		t.Fatalf("validate V1 marketplace lock for %q: %v", pluginID, err)
	}

	// 3. Update V1 -> V2 without --platform-channel (guards channel inheritance).
	updatePayload, code, rawUpdate := runKBCreateJSON(t, ctx, absBin, iso,
		"update",
		"--index", absV2,
		"--platform-root", iso.platformRoot,
		"--json",
	)
	if code != 0 || updatePayload["ok"] != true {
		t.Fatalf("update V1->V2 (%s->%s) failed (exit=%d): %s", v1, v2, code, rawUpdate)
	}
	v2Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v2Receipt.Plan.ServiceGraph.PlatformVersion; got != v2 {
		t.Fatalf("V2 active receipt version=%q, want %q", got, v2)
	}
	if v1Channel != "" && v2Receipt.Plan.PlatformChannel != v1Channel {
		t.Fatalf("update dropped platformChannel: got %q, want inherited %q", v2Receipt.Plan.PlatformChannel, v1Channel)
	}
	v2LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	if v2LinkTarget == v1LinkTarget {
		t.Fatalf("current symlink target did not advance on V1->V2 update: %q", v2LinkTarget)
	}

	// 4. Restart host (plain first, retrying with --interrupt only if work is in flight).
	restartPayload, code, rawRestart := runKBCreateRestartJSON(t, ctx, absBin, iso, false)
	if code != 0 || restartPayload["ok"] != true {
		if extractErrorCode(restartPayload) != "KB_RESTART_WORK_IN_FLIGHT" {
			t.Fatalf("restart after V1->V2 update failed (exit=%d): %s", code, rawRestart)
		}
		restartPayload, code, rawRestart = runKBCreateRestartJSON(t, ctx, absBin, iso, true)
		if code != 0 || restartPayload["ok"] != true {
			t.Fatalf("restart --interrupt after V1->V2 update failed (exit=%d): %s", code, rawRestart)
		}
	}
	statusV2, code, rawStatusV2 := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V2 restart exited %d: %s", code, rawStatusV2)
	}
	assertStatusHealthy(t, statusV2, v2, rawStatusV2)
	if _, hasPending := statusV2["pendingRestart"]; hasPending {
		t.Fatalf("status still reports pendingRestart after healthy restart: %s", rawStatusV2)
	}

	// 5a. Assert marketplace.lock preserved plugin identity and source URL.
	afterLockBytes, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read V2 marketplace lock %q: %v", lockPath, err)
	}
	afterEntry, err := parsePreservedPluginLockEntry(afterLockBytes, pluginID)
	if err != nil {
		t.Fatalf("validate V2 marketplace lock for %q: %v", pluginID, err)
	}
	if err := assertPreservedLockEntryUnchanged(beforeEntry, afterEntry); err != nil {
		t.Fatalf("preserved plugin %q changed across update: %v", pluginID, err)
	}

	httpClient := &http.Client{Timeout: httpRequestTimeout}
	baseURL := strings.TrimRight(iso.gatewayURL, "/")

	// 5b. Assert live marketplace packages API lists the preserved plugin.
	mpStatus, mpBody := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/marketplace/packages?scope=platform&kind=plugin")
	if mpStatus != http.StatusOK {
		t.Fatalf("GET /api/v1/marketplace/packages returned HTTP %d: %s", mpStatus, string(mpBody))
	}
	if err := assertMarketplacePackagesContainsPlugin(mpBody, pluginID); err != nil {
		t.Fatalf("marketplace packages check failed: %v", err)
	}

	// 5c. Resolve projectId and assert live studio/registry contains the preserved plugin.
	projStatus, projBody := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/projects")
	if projStatus != http.StatusOK {
		t.Fatalf("GET /api/v1/projects returned HTTP %d: %s", projStatus, string(projBody))
	}
	projectID, err := resolveProjectIDFromList(projBody, projectDir)
	if err != nil {
		t.Fatalf("resolve projectId for %q: %v", projectDir, err)
	}

	regPath := "/api/v1/projects/" + url.PathEscape(projectID) + "/rest/studio/registry"
	regStatus, regBody := httpGetBody(t, ctx, httpClient, baseURL+regPath)
	if regStatus != http.StatusOK {
		t.Fatalf("GET %s returned HTTP %d: %s", regPath, regStatus, string(regBody))
	}
	if err := assertStudioRegistryContainsPlugin(regBody, pluginID); err != nil {
		t.Fatalf("studio registry check failed for project %q: %v", projectID, err)
	}

	// 5d. Optional plugin route availability check.
	if pluginRoute != "" {
		if !strings.HasPrefix(pluginRoute, "/") {
			pluginRoute = "/" + pluginRoute
		}
		routeStatus, routeBody := httpGetBody(t, ctx, httpClient, baseURL+pluginRoute)
		if err := assertPluginRouteAvailable(routeStatus, routeBody); err != nil {
			t.Fatalf("plugin route %q unavailable after update+restart: %v", pluginRoute, err)
		}
	}

	// 5e. Assert zero INTEGRITY_MISMATCH diagnostics in installer/host/host.jsonl.
	hostLogPath := filepath.Join(iso.platformRoot, "installer", "host", "host.jsonl")
	mismatches, err := scanHostLogFileIntegrityMismatches(hostLogPath)
	if err != nil {
		t.Fatalf("scan host log %q: %v", hostLogPath, err)
	}
	if len(mismatches) > 0 {
		t.Fatalf("found %d INTEGRITY_MISMATCH diagnostic(s) in %s:\n%s", len(mismatches), hostLogPath, strings.Join(mismatches, "\n"))
	}

	// 6. Clean teardown.
	stopPlatformHostBestEffort(t, absBin, iso)
	assertNoLiveHostProcesses(t, iso.platformRoot)
	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}

func runKBCreateRestartJSON(t *testing.T, parent context.Context, bin string, iso isolatedInstallerEnv, interrupt bool) (map[string]any, int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, cliCommandTimeout)
	defer cancel()

	args := []string{"restart", "--platform-root", iso.platformRoot}
	if interrupt {
		args = append(args, "--interrupt")
	}
	args = append(args, "--json")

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

func extractErrorCode(payload map[string]any) string {
	errObj, ok := payload["error"].(map[string]any)
	if !ok {
		return ""
	}
	code, _ := errObj["code"].(string)
	return strings.TrimSpace(code)
}

func httpGetBody(t *testing.T, parent context.Context, client *http.Client, targetURL string) (int, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, httpRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		t.Fatalf("build GET request for %q: %v", targetURL, err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %q failed: %v", targetURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		t.Fatalf("read response body for %q: %v", targetURL, err)
	}
	return resp.StatusCode, body
}

func readVersionAndChannelFromIndex(indexPath string) (string, contracts.Channel, error) {
	source, err := catalog.LoadFile(indexPath)
	if err != nil {
		return "", "", fmt.Errorf("load release index %q: %w", indexPath, err)
	}
	if err := catalog.Verify(source); err != nil {
		return "", "", fmt.Errorf("verify release index %q: %w", indexPath, err)
	}
	for _, ch := range []contracts.Channel{contracts.ChannelStable, contracts.ChannelCanary} {
		if ver := strings.TrimSpace(source.Channels[ch]); ver != "" {
			return ver, ch, nil
		}
	}
	keys := make([]contracts.Channel, 0, len(source.Channels))
	for k := range source.Channels {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	for _, k := range keys {
		if ver := strings.TrimSpace(source.Channels[k]); ver != "" {
			return ver, k, nil
		}
	}
	return "", "", fmt.Errorf("release index %q has no non-empty channel version", indexPath)
}

func parsePreservedPluginLockEntry(lockBytes []byte, pluginID string) (preservedPluginLockEntry, error) {
	target := strings.TrimSpace(pluginID)
	if target == "" {
		return preservedPluginLockEntry{}, errors.New("plugin ID is required")
	}
	var doc struct {
		Schema  string                              `json:"schema"`
		Plugins map[string]preservedPluginLockEntry `json:"plugins"`
	}
	if err := json.Unmarshal(lockBytes, &doc); err != nil {
		return preservedPluginLockEntry{}, fmt.Errorf("decode marketplace.lock: %w", err)
	}

	var entry preservedPluginLockEntry
	var found bool
	if direct, ok := doc.Plugins[target]; ok {
		entry = direct
		entry.Key = target
		found = true
	} else {
		keys := make([]string, 0, len(doc.Plugins))
		for k := range doc.Plugins {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			candidate := doc.Plugins[k]
			if strings.TrimSpace(candidate.Package) == target {
				entry = candidate
				entry.Key = k
				found = true
				break
			}
		}
	}
	if !found {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q not found in marketplace.lock plugins", target)
	}
	if entry.Source != "marketplace" {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q source=%q, want %q", target, entry.Source, "marketplace")
	}
	if entry.MarketplaceSource != "npm" {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q marketplaceSource=%q, want %q", target, entry.MarketplaceSource, "npm")
	}
	if !isValidSHA256Hex(entry.ArtifactSHA256) {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q artifactSha256=%q is not valid 64-char lowercase hex", target, entry.ArtifactSHA256)
	}
	if !strings.HasPrefix(entry.Integrity, "sha512-") {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q integrity=%q must start with \"sha512-\"", target, entry.Integrity)
	}
	if strings.TrimSpace(entry.MarketplaceSourceURL) == "" {
		return preservedPluginLockEntry{}, fmt.Errorf("plugin %q missing marketplaceSourceUrl", target)
	}
	return entry, nil
}

func assertPreservedLockEntryUnchanged(before, after preservedPluginLockEntry) error {
	if before.ArtifactSHA256 != after.ArtifactSHA256 {
		return fmt.Errorf("artifactSha256 changed: before=%q after=%q", before.ArtifactSHA256, after.ArtifactSHA256)
	}
	if before.MarketplaceSourceURL != after.MarketplaceSourceURL {
		return fmt.Errorf("marketplaceSourceUrl changed: before=%q after=%q", before.MarketplaceSourceURL, after.MarketplaceSourceURL)
	}
	return nil
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isDigit := c >= '0' && c <= '9'
		isLowerHex := c >= 'a' && c <= 'f'
		if !isDigit && !isLowerHex {
			return false
		}
	}
	return true
}

func assertMarketplacePackagesContainsPlugin(body []byte, pluginID string) error {
	target := strings.TrimSpace(pluginID)
	var doc struct {
		Entries []struct {
			ID      string `json:"id"`
			Package string `json:"package"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return fmt.Errorf("decode marketplace packages payload: %w", err)
	}
	var seen []string
	for _, e := range doc.Entries {
		id := strings.TrimSpace(e.ID)
		pkg := strings.TrimSpace(e.Package)
		if id == target || pkg == target {
			return nil
		}
		if id != "" {
			seen = append(seen, id)
		} else if pkg != "" {
			seen = append(seen, pkg)
		}
	}
	sort.Strings(seen)
	return fmt.Errorf("plugin %q not found in marketplace packages entries=%v", target, seen)
}

func resolveProjectIDFromList(body []byte, projectDir string) (string, error) {
	type projectRow struct {
		ID   string `json:"id"`
		Path string `json:"path"`
		Root string `json:"root"`
	}
	var rows []projectRow
	if err := json.Unmarshal(body, &rows); err != nil {
		var wrapped struct {
			Data     []projectRow `json:"data"`
			Projects []projectRow `json:"projects"`
		}
		if wrapErr := json.Unmarshal(body, &wrapped); wrapErr != nil {
			return "", fmt.Errorf("decode projects response: %w", err)
		}
		if len(wrapped.Data) > 0 {
			rows = wrapped.Data
		} else {
			rows = wrapped.Projects
		}
	}
	if len(rows) == 0 {
		return "", errors.New("projects response contained no registered projects")
	}

	wantPath := normalizePathBestEffort(projectDir)
	for _, row := range rows {
		if row.ID == "" {
			continue
		}
		for _, candidate := range []string{row.Root, row.Path} {
			if strings.TrimSpace(candidate) == "" {
				continue
			}
			if normalizePathBestEffort(candidate) == wantPath {
				return row.ID, nil
			}
		}
	}
	if len(rows) == 1 && strings.TrimSpace(rows[0].ID) != "" {
		return strings.TrimSpace(rows[0].ID), nil
	}
	return "", fmt.Errorf("no project matched path %q among %d registered projects", projectDir, len(rows))
}

func normalizePathBestEffort(p string) string {
	clean := filepath.Clean(strings.TrimSpace(p))
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return filepath.Clean(resolved)
	}
	return clean
}

func assertStudioRegistryContainsPlugin(body []byte, pluginID string) error {
	target := strings.TrimSpace(pluginID)
	type pluginEntry struct {
		PluginID string `json:"pluginId"`
	}
	var doc struct {
		Data *struct {
			Plugins []pluginEntry `json:"plugins"`
		} `json:"data"`
		Plugins []pluginEntry `json:"plugins"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return fmt.Errorf("decode studio registry payload: %w", err)
	}
	plugins := doc.Plugins
	if doc.Data != nil {
		plugins = doc.Data.Plugins
	}
	seen := make([]string, 0, len(plugins))
	for _, p := range plugins {
		id := strings.TrimSpace(p.PluginID)
		if id == target {
			return nil
		}
		if id != "" {
			seen = append(seen, id)
		}
	}
	sort.Strings(seen)
	return fmt.Errorf("plugin %q missing from studio/registry data.plugins (present=%v)", target, seen)
}

func assertPluginRouteAvailable(statusCode int, body []byte) error {
	if statusCode == http.StatusNotFound {
		return fmt.Errorf("returned HTTP 404 Not Found")
	}
	if bytes.Contains(body, []byte("Plugin route unavailable")) {
		return fmt.Errorf("returned \"Plugin route unavailable\" (HTTP %d)", statusCode)
	}
	return nil
}

func scanHostLogFileIntegrityMismatches(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return scanHostLogIntegrityMismatches(f)
}

func scanHostLogIntegrityMismatches(r io.Reader) ([]string, error) {
	reader := bufio.NewReader(r)
	var findings []string
	lineNum := 0
	for {
		line, err := reader.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return findings, err
		}
		if line == "" && errors.Is(err, io.EOF) {
			break
		}
		lineNum++
		trimmed := strings.TrimSpace(line)
		if trimmed != "" && strings.Contains(trimmed, "INTEGRITY_MISMATCH") {
			preview := trimmed
			if len(preview) > maxHostLogPreviewChars {
				preview = preview[:maxHostLogPreviewChars] + "..."
			}
			findings = append(findings, fmt.Sprintf("line %d: %s", lineNum, preview))
		}
		if errors.Is(err, io.EOF) {
			break
		}
	}
	return findings, nil
}
