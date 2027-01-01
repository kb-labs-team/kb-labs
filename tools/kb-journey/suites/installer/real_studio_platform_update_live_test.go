//go:build !windows

package installer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func runLiveUpdateCommandJSON(t *testing.T, parent context.Context, bin string, iso isolatedInstallerEnv, args ...string) (map[string]any, int, string) {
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

// TestRealStudioPlatformUpdateLiveLiveness drives the REAL kb-create binary
// (zero httptest fakes or stubs) through V1 install, V1 -> V2 update, restart,
// and full post-update platform liveness assertions (receipt, symlink, status,
// /health?fresh=1 bootId + platformVersion, /ready, /api/v1/admin/platform/updates,
// /api/v1/projects, /api/v1/marketplace/packages, live project runtime
// /rest/studio/registry, Studio HTML on /, zero INTEGRITY_MISMATCH logs, and
// clean teardown).
// case: S-474.4
// case: S-474.5
func TestRealStudioPlatformUpdateLiveLiveness(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	indexV1 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V1"))
	indexV2 := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V2"))
	if kbCreateBin == "" || indexV1 == "" || indexV2 == "" {
		t.Skip("set KB_CREATE_BIN, KB_RELEASE_INDEX_V1, and KB_RELEASE_INDEX_V2 to execute live binary-backed install/update/liveness suite")
	}

	ctx, cancel := context.WithTimeout(context.Background(), pluginPreservationTimeout)
	defer cancel()

	absBin, absV1 := requireExecutableAndFile(t, kbCreateBin, indexV1)
	absV2 := mustAbsExistingFile(t, "KB_RELEASE_INDEX_V2", indexV2)
	v1, _, err := readVersionAndChannelFromIndex(absV1)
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

	projectDir := filepath.Join(t.TempDir(), "project")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatalf("create disposable project dir %q: %v", projectDir, err)
	}

	ambientBefore := captureAmbientSnapshots(t)
	iso := newIsolatedInstallerEnv(t, absV1)
	t.Cleanup(func() { stopPlatformHostBestEffort(t, absBin, iso) })

	// 1. Install V1 with a real registered project and capture baseline liveness.
	applyPayload, code, rawApply := runLiveUpdateCommandJSON(t, ctx, absBin, iso,
		"apply", "--index", absV1, "--platform-root", iso.platformRoot,
		"--gateway-url", iso.gatewayURL, "--project-root", projectDir, "--json")
	if code != 0 || applyPayload["ok"] != true {
		t.Fatalf("live V1 apply (%s) failed (exit=%d): %s", v1, code, rawApply)
	}
	v1Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v1Receipt.Plan.ServiceGraph.PlatformVersion; got != v1 {
		t.Fatalf("V1 active receipt version=%q, want %q", got, v1)
	}
	v1LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	statusV1, code, rawStatusV1 := runLiveUpdateCommandJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V1 apply exited %d: %s", code, rawStatusV1)
	}
	assertStatusHealthy(t, statusV1, v1, rawStatusV1)

	httpClient := &http.Client{Timeout: httpRequestTimeout}
	baseURL := strings.TrimRight(iso.gatewayURL, "/")

	v1HealthStatus, v1HealthBody := httpGetBody(t, ctx, httpClient, baseURL+"/health?fresh=1")
	if v1HealthStatus != http.StatusOK {
		t.Fatalf("V1 GET /health?fresh=1 returned HTTP %d: %s", v1HealthStatus, string(v1HealthBody))
	}
	var v1Health struct {
		Status          string `json:"status"`
		PlatformVersion string `json:"platformVersion"`
		BootID          string `json:"bootId"`
	}
	if err := json.Unmarshal(v1HealthBody, &v1Health); err != nil {
		t.Fatalf("decode V1 /health JSON: %v (%s)", err, string(v1HealthBody))
	}
	if v1Health.BootID == "" || v1Health.PlatformVersion != v1 {
		t.Fatalf("V1 /health invalid: got=%+v wantVersion=%q", v1Health, v1)
	}

	v1ProjStatus, v1ProjBody := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/projects")
	if v1ProjStatus != http.StatusOK {
		t.Fatalf("V1 GET /api/v1/projects returned HTTP %d: %s", v1ProjStatus, string(v1ProjBody))
	}
	projectID, err := resolveProjectIDFromList(v1ProjBody, projectDir)
	if err != nil {
		t.Fatalf("resolve V1 projectId for %q: %v", projectDir, err)
	}
	regPath := "/api/v1/projects/" + url.PathEscape(projectID) + "/rest/studio/registry"
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+regPath); st != http.StatusOK {
		t.Fatalf("V1 GET %s returned HTTP %d: %s", regPath, st, string(body))
	}
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+"/"); st != http.StatusOK {
		t.Fatalf("V1 GET / did not return Studio HTML (HTTP %d)", st)
	} else {
		html := string(body)
		if !strings.Contains(html, `<div id="root"></div>`) || !strings.Contains(html, `<title>KB Labs Studio</title>`) || !strings.Contains(html, `<script`) {
			t.Fatalf("V1 GET / did not return real Studio app shell (missing root mount, title, or bundle script tag): %s", html[:min(len(html), 400)])
		}
	}

	// 2. Update V1 -> V2 and verify symlink & receipt advanced.
	updatePayload, code, rawUpdate := runLiveUpdateCommandJSON(t, ctx, absBin, iso,
		"update", "--index", absV2, "--platform-root", iso.platformRoot, "--json")
	if code != 0 || updatePayload["ok"] != true {
		t.Fatalf("live V1->V2 update (%s->%s) failed (exit=%d): %s", v1, v2, code, rawUpdate)
	}
	v2Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v2Receipt.Plan.ServiceGraph.PlatformVersion; got != v2 {
		t.Fatalf("V2 active receipt version=%q, want %q", got, v2)
	}
	if v2LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot); v2LinkTarget == v1LinkTarget {
		t.Fatalf("current symlink did not advance across V1->V2 update: %q", v2LinkTarget)
	}

	// 3. Restart host (plain first, retrying --interrupt only on KB_RESTART_WORK_IN_FLIGHT).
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

	// 4. Prove REAL post-update platform liveness (NOT just /health 200!).
	statusV2, code, rawStatusV2 := runLiveUpdateCommandJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V2 restart exited %d: %s", code, rawStatusV2)
	}
	assertStatusHealthy(t, statusV2, v2, rawStatusV2)
	if _, hasPending := statusV2["pendingRestart"]; hasPending {
		t.Fatalf("status still reports pendingRestart after healthy restart: %s", rawStatusV2)
	}

	v2HealthStatus, v2HealthBody := httpGetBody(t, ctx, httpClient, baseURL+"/health?fresh=1")
	if v2HealthStatus != http.StatusOK {
		t.Fatalf("V2 GET /health?fresh=1 returned HTTP %d: %s", v2HealthStatus, string(v2HealthBody))
	}
	var v2Health struct {
		Status          string `json:"status"`
		PlatformVersion string `json:"platformVersion"`
		BootID          string `json:"bootId"`
	}
	if err := json.Unmarshal(v2HealthBody, &v2Health); err != nil {
		t.Fatalf("decode V2 /health JSON: %v (%s)", err, string(v2HealthBody))
	}
	if v2Health.Status != "healthy" || v2Health.PlatformVersion != v2 || v2Health.BootID == "" || v2Health.BootID == v1Health.BootID {
		t.Fatalf("V2 /health liveness check failed: got=%+v (priorBootId=%q wantVersion=%q)", v2Health, v1Health.BootID, v2)
	}
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+"/ready"); st != http.StatusOK {
		t.Fatalf("V2 GET /ready returned HTTP %d: %s", st, string(body))
	}

	updStatus, updBody := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/admin/platform/updates")
	if updStatus != http.StatusOK {
		t.Fatalf("V2 GET /api/v1/admin/platform/updates returned HTTP %d: %s", updStatus, string(updBody))
	}
	var updPayload struct {
		OK   bool `json:"ok"`
		Data struct {
			CurrentVersion string `json:"currentVersion"`
			PendingRestart any    `json:"pendingRestart"`
		} `json:"data"`
	}
	if err := json.Unmarshal(updBody, &updPayload); err != nil || !updPayload.OK || updPayload.Data.CurrentVersion != v2 || updPayload.Data.PendingRestart != nil {
		t.Fatalf("V2 updates endpoint liveness/version mismatch: err=%v body=%s", err, string(updBody))
	}

	v2ProjStatus, v2ProjBody := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/projects")
	if v2ProjStatus != http.StatusOK {
		t.Fatalf("V2 GET /api/v1/projects returned HTTP %d: %s", v2ProjStatus, string(v2ProjBody))
	}
	if afterProjectID, err := resolveProjectIDFromList(v2ProjBody, projectDir); err != nil || afterProjectID != projectID {
		t.Fatalf("registered project lost or changed after update: before=%q after=%q err=%v", projectID, afterProjectID, err)
	}
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+"/api/v1/marketplace/packages?scope=platform"); st != http.StatusOK {
		t.Fatalf("V2 GET /api/v1/marketplace/packages returned HTTP %d: %s", st, string(body))
	}
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+regPath); st != http.StatusOK {
		t.Fatalf("V2 GET %s (project runtime liveness) returned HTTP %d: %s", regPath, st, string(body))
	}
	if st, body := httpGetBody(t, ctx, httpClient, baseURL+"/"); st != http.StatusOK {
		t.Fatalf("V2 GET / did not return Studio HTML (HTTP %d)", st)
	} else {
		html := string(body)
		if !strings.Contains(html, `<div id="root"></div>`) || !strings.Contains(html, `<title>KB Labs Studio</title>`) || !strings.Contains(html, `<script`) {
			t.Fatalf("V2 GET / did not return real Studio app shell (missing root mount, title, or bundle script tag): %s", html[:min(len(html), 400)])
		}
	}

	hostLogPath := filepath.Join(iso.platformRoot, "installer", "host", "host.jsonl")
	mismatches, err := scanHostLogFileIntegrityMismatches(hostLogPath)
	if err != nil {
		t.Fatalf("scan host log %q: %v", hostLogPath, err)
	}
	if len(mismatches) > 0 {
		t.Fatalf("found %d INTEGRITY_MISMATCH diagnostic(s) in %s:\n%s", len(mismatches), hostLogPath, strings.Join(mismatches, "\n"))
	}

	// 5. Clean teardown.
	stopPlatformHostBestEffort(t, absBin, iso)
	assertNoLiveHostProcesses(t, iso.platformRoot)
	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}
