//go:build !windows

package installer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

const updateLifecycleTimeout = 10 * time.Minute

// TestRealUpdateRollbackLifecycle drives the real kb-create binary through:
//  1. clean install from KB_RELEASE_INDEX_V1
//  2. patch/minor update to KB_RELEASE_INDEX_V2
//  3. N+2 jump update to KB_RELEASE_INDEX_V3
//  4. rollback to the V2 snapshot recorded before the N+2 jump
//  5. failed-apply update against a sealed unreachable fixture index, verifying
//     byte-for-byte preservation of the active V2 receipt and current symlink
//
// It also executes the versioned kb-create binary through each active root,
// runs doctor --recover after the rollback, and asserts zero leaked
// host/supervisor processes and zero edits to ambient user state.
// Covers the live install, update, rollback, and failed-apply preservation lifecycle.
func TestRealUpdateRollbackLifecycle(t *testing.T) {
	kbCreateBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN"))
	indexV1Path := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V1"))
	indexV2Path := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V2"))
	indexV3Path := strings.TrimSpace(os.Getenv("KB_RELEASE_INDEX_V3"))
	if kbCreateBin == "" || indexV1Path == "" || indexV2Path == "" || indexV3Path == "" {
		t.Skip("set KB_CREATE_BIN, KB_RELEASE_INDEX_V1, KB_RELEASE_INDEX_V2, and KB_RELEASE_INDEX_V3 to run live update/rollback suite")
	}

	absBin, absV1 := requireExecutableAndFile(t, kbCreateBin, indexV1Path)
	absV2 := mustAbsExistingFile(t, "KB_RELEASE_INDEX_V2", indexV2Path)
	absV3 := mustAbsExistingFile(t, "KB_RELEASE_INDEX_V3", indexV3Path)

	v1 := readStableVersionFromIndex(t, absV1)
	v2 := readStableVersionFromIndex(t, absV2)
	v3 := readStableVersionFromIndex(t, absV3)
	if v1 == v2 || v2 == v3 || v1 == v3 {
		t.Fatalf("expected three distinct release index versions, got v1=%q v2=%q v3=%q", v1, v2, v3)
	}

	ambientBefore := captureAmbientSnapshots(t)
	iso := newIsolatedInstallerEnv(t, absV1)
	t.Cleanup(func() {
		stopPlatformHostBestEffort(t, absBin, iso)
	})

	ctx, cancel := context.WithTimeout(context.Background(), updateLifecycleTimeout)
	defer cancel()

	// 1. Clean install at V1.
	applyPayload, code, rawApply := runKBCreateJSON(t, ctx, absBin, iso,
		"apply",
		"--index", absV1,
		"--platform-root", iso.platformRoot,
		"--gateway-url", iso.gatewayURL,
		"--components", "",
		"--json",
	)
	if code != 0 || applyPayload["ok"] != true {
		t.Fatalf("clean apply V1 (%s) failed (exit=%d): %s", v1, code, rawApply)
	}
	v1Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v1Receipt.Plan.ServiceGraph.PlatformVersion; got != v1 {
		t.Fatalf("V1 active receipt version=%q, want %q", got, v1)
	}
	assertActiveKBCreateVersion(t, ctx, iso, v1)
	v1LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	statusV1, code, rawStatusV1 := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V1 apply exited %d: %s", code, rawStatusV1)
	}
	assertStatusHealthy(t, statusV1, v1, rawStatusV1)

	// 2. Patch/minor update V1 -> V2.
	updateV2, code, rawUpdateV2 := runKBCreateJSON(t, ctx, absBin, iso,
		"update",
		"--index", absV2,
		"--platform-root", iso.platformRoot,
		"--json",
	)
	if code != 0 || updateV2["ok"] != true {
		t.Fatalf("update V1->V2 (%s->%s) failed (exit=%d): %s", v1, v2, code, rawUpdateV2)
	}
	snapV1ID := extractSnapshotID(t, updateV2, "update V1->V2", rawUpdateV2)
	if snapV1ID == "" {
		t.Fatalf("update V1->V2 did not record a rollback snapshot ID: %s", rawUpdateV2)
	}
	v2Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v2Receipt.Plan.ServiceGraph.PlatformVersion; got != v2 {
		t.Fatalf("V2 active receipt version=%q, want %q", got, v2)
	}
	assertActiveKBCreateVersion(t, ctx, iso, v2)
	if v2Receipt.ID == v1Receipt.ID {
		t.Fatalf("active receipt ID did not change after V1->V2 update: %q", v2Receipt.ID)
	}
	v2LinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	if v2LinkTarget == v1LinkTarget {
		t.Fatalf("current symlink target did not advance on V1->V2 update: %q", v2LinkTarget)
	}
	statusV2, code, rawStatusV2 := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V2 update exited %d: %s", code, rawStatusV2)
	}
	assertStatusHealthy(t, statusV2, v2, rawStatusV2)

	// 3. N+2 jump update V2 -> V3.
	updateV3, code, rawUpdateV3 := runKBCreateJSON(t, ctx, absBin, iso,
		"update",
		"--index", absV3,
		"--platform-root", iso.platformRoot,
		"--json",
	)
	if code != 0 || updateV3["ok"] != true {
		t.Fatalf("update V2->V3 (%s->%s) failed (exit=%d): %s", v2, v3, code, rawUpdateV3)
	}
	snapV2ID := extractSnapshotID(t, updateV3, "update V2->V3", rawUpdateV3)
	if snapV2ID == "" {
		t.Fatalf("update V2->V3 did not record a rollback snapshot ID: %s", rawUpdateV3)
	}
	if snapV2ID == snapV1ID {
		t.Fatalf("update V2->V3 reused V1 snapshot ID %q", snapV1ID)
	}
	v3Receipt, _ := readActiveReceipt(t, iso.platformRoot)
	if got := v3Receipt.Plan.ServiceGraph.PlatformVersion; got != v3 {
		t.Fatalf("V3 active receipt version=%q, want %q", got, v3)
	}
	assertActiveKBCreateVersion(t, ctx, iso, v3)
	statusV3, code, rawStatusV3 := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after V3 update exited %d: %s", code, rawStatusV3)
	}
	assertStatusHealthy(t, statusV3, v3, rawStatusV3)

	// 4. Rollback V3 -> V2 using the snapshot captured before the N+2 jump.
	rollbackPayload, code, rawRollback := runKBCreateJSON(t, ctx, absBin, iso,
		"rollback",
		"--platform-root", iso.platformRoot,
		"--snapshot", snapV2ID,
		"--yes",
		"--json",
	)
	if code != 0 || rollbackPayload["ok"] != true {
		t.Fatalf("rollback V3->V2 (snapshot=%s) failed (exit=%d): %s", snapV2ID, code, rawRollback)
	}
	if op, _ := rollbackPayload["operation"].(string); op != "rollback" {
		t.Fatalf("rollback operation=%q, want %q: %s", op, "rollback", rawRollback)
	}
	restoredReceipt, restoredBytes := readActiveReceipt(t, iso.platformRoot)
	if got := restoredReceipt.Plan.ServiceGraph.PlatformVersion; got != v2 {
		t.Fatalf("post-rollback receipt version=%q, want %q", got, v2)
	}
	assertActiveKBCreateVersion(t, ctx, iso, v2)
	restoredLinkTarget := assertCurrentSymlinkValid(t, iso.platformRoot)
	statusRestored, code, rawStatusRestored := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after rollback exited %d: %s", code, rawStatusRestored)
	}
	assertStatusHealthy(t, statusRestored, v2, rawStatusRestored)

	// The rollback must switch the real launcher binary along with current.
	// Run account recovery through that installed binary and the platform's
	// declared recovery tool while the host is stopped.
	const recoveryEmail = "rollback-admin@example.test"
	recoveryPayload, code, _ := runKBCreateJSON(t, ctx,
		filepath.Join(iso.platformRoot, "current", ".kb", "v2", "bin", "kb-create"), iso,
		"doctor", "--platform-root", iso.platformRoot, "--recover", "--email", recoveryEmail, "--generate", "--yes", "--json",
	)
	if code != 0 || recoveryPayload["ok"] != true || recoveryPayload["operation"] != "recover" || recoveryPayload["recovered"] != true {
		t.Fatalf("doctor --recover through rolled-back V2 binary failed (exit=%d)", code)
	}
	output, _ := recoveryPayload["output"].(string)
	var recovery struct {
		OK      bool
		Email   string
		UserID  string
		Outcome string
	}
	if err := json.Unmarshal([]byte(output), &recovery); err != nil || !recovery.OK || recovery.Email != recoveryEmail ||
		recovery.UserID == "" || (recovery.Outcome != "created" && recovery.Outcome != "reset") {
		t.Fatal("rolled-back recovery tool did not create or restore the requested administrator")
	}

	// 5. Failed-apply update must preserve the active V2 receipt byte-for-byte.
	badIndexPath := writeUnreachableFixtureIndex(t, v3, iso.gatewayURL)
	failedPayload, code, rawFailed := runKBCreateJSON(t, ctx, absBin, iso,
		"update",
		"--index", badIndexPath,
		"--platform-root", iso.platformRoot,
		"--json",
	)
	if code == 0 || failedPayload["ok"] != false {
		t.Fatalf("expected unreachable update to fail cleanly, got exit=%d: %s", code, rawFailed)
	}
	errObj, ok := failedPayload["error"].(map[string]any)
	if !ok || strings.TrimSpace(fmt.Sprint(errObj["code"])) == "" {
		t.Fatalf("failed update missing structured error.code: %s", rawFailed)
	}

	_, afterFailBytes := readActiveReceipt(t, iso.platformRoot)
	if !bytes.Equal(restoredBytes, afterFailBytes) {
		t.Fatalf("failed update mutated active receipt:\nbefore:\n%s\nafter:\n%s", string(restoredBytes), string(afterFailBytes))
	}
	if gotLink := assertCurrentSymlinkValid(t, iso.platformRoot); gotLink != restoredLinkTarget {
		t.Fatalf("failed update changed current symlink: before=%q after=%q", restoredLinkTarget, gotLink)
	}
	if stages, err := filepath.Glob(filepath.Join(iso.platformRoot, "versions", ".stage-*")); err != nil || len(stages) != 0 {
		t.Fatalf("failed update left staged version directories: stages=%v err=%v", stages, err)
	}

	statusAfterFail, code, rawStatusAfterFail := runKBCreateJSON(t, ctx, absBin, iso, "status", "--platform-root", iso.platformRoot, "--json")
	if code != 0 {
		t.Fatalf("status after failed update exited %d: %s", code, rawStatusAfterFail)
	}
	assertStatusHealthy(t, statusAfterFail, v2, rawStatusAfterFail)
	assertActiveKBCreateVersion(t, ctx, iso, v2)

	// 6. Clean teardown: zero leaked processes and zero ambient dir edits.
	stopPlatformHostBestEffort(t, absBin, iso)
	assertNoLiveHostProcesses(t, iso.platformRoot)
	assertAmbientSnapshotsUnchanged(t, ambientBefore)
}

func assertActiveKBCreateVersion(t *testing.T, ctx context.Context, iso isolatedInstallerEnv, wantVersion string) {
	t.Helper()
	bin := filepath.Join(iso.platformRoot, "current", ".kb", "v2", "bin", "kb-create")
	if info, err := os.Stat(bin); err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
		t.Fatalf("active kb-create binary %q is missing or not executable: info=%v err=%v", bin, info, err)
	}
	payload, code, raw := runKBCreateJSON(t, ctx, bin, iso, "version", "--json")
	data, _ := payload["data"].(map[string]any)
	if code != 0 || payload["ok"] != true || data["version"] != wantVersion {
		t.Fatalf("active kb-create binary version=%v, want %q (exit=%d): %s", data["version"], wantVersion, code, raw)
	}
}

func readStableVersionFromIndex(t *testing.T, indexPath string) string {
	t.Helper()
	source, err := catalog.LoadFile(indexPath)
	if err != nil {
		t.Fatalf("load release index %q: %v", indexPath, err)
	}
	if err := catalog.Verify(source); err != nil {
		t.Fatalf("verify release index %q: %v", indexPath, err)
	}
	ver := strings.TrimSpace(source.Channels[contracts.ChannelStable])
	if ver == "" {
		t.Fatalf("release index %q missing %q channel", indexPath, contracts.ChannelStable)
	}
	return ver
}

func extractSnapshotID(t *testing.T, payload map[string]any, label, raw string) string {
	t.Helper()
	snap, ok := payload["snapshot"].(map[string]any)
	if !ok {
		t.Fatalf("%s missing snapshot object: %s", label, raw)
	}
	id, _ := snap["id"].(string)
	return strings.TrimSpace(id)
}

func writeUnreachableFixtureIndex(t *testing.T, baseVersion, gatewayURL string) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
	c, err := fixtures.LoadContracts(repoRoot)
	if err != nil {
		t.Fatalf("load repo contracts from %q: %v", repoRoot, err)
	}
	nextVersion := bumpMajorSemver(t, baseVersion)
	fixtureContracts := *c
	fixtureContracts.PlatformVersion = nextVersion

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve closed loopback port: %v", err)
	}
	closedAddr := ln.Addr().String()
	_ = ln.Close()

	indexPath, err := fixtures.WriteReleaseIndexFixture(t.TempDir(), &fixtureContracts, fixtures.ReleaseIndexOpts{
		Filename:  "unreachable-release-index.json",
		Channel:   contracts.ChannelStable,
		Tarball:   fmt.Sprintf("http://%s/platform-%s.tgz", closedAddr, nextVersion),
		HealthURL: strings.TrimRight(gatewayURL, "/") + "/health",
		Profile:   "default",
	})
	if err != nil {
		t.Fatalf("write unreachable sealed release index fixture: %v", err)
	}
	return indexPath
}

func bumpMajorSemver(t *testing.T, ver string) string {
	t.Helper()
	core, _, _ := strings.Cut(strings.TrimPrefix(strings.TrimSpace(ver), "v"), "-")
	parts := strings.Split(core, ".")
	if len(parts) < 1 {
		t.Fatalf("invalid semver %q", ver)
	}
	major, err := strconv.Atoi(parts[0])
	if err != nil {
		t.Fatalf("parse major version from %q: %v", ver, err)
	}
	return fmt.Sprintf("%d.0.0", major+1)
}
