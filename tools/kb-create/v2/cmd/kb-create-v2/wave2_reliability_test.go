package v2cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/swap"
	"github.com/kb-labs/create/v2/versionroot"
)

// case: S-024.12
func TestInstallAUpdateBTwoFailedCRestartThenRollbackToA(t *testing.T) {
	inst := newInstallation(t)
	platformRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(platformRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.ID = "receipt-a"
	active.Plan.ServiceGraph.PlatformVersion = "1.0.0"
	active.Plan.ServiceGraph.Services = []contracts.Service{{ID: "gateway"}}
	if active.Plan.Host != nil {
		active.Verification.HostHealthURL = active.Plan.Host.HealthURL
	}
	if err := receipt.Write(platformRoot, active); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.New(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	// Snapshot A right before updating to B.
	snapA, err := receipt.CreateSnapshot(platformRoot, layout.SnapshotsDir(), time.Unix(100, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	if err := layout.RecordHealthy(); err != nil {
		t.Fatal(err)
	}
	// Activate B referencing snapA in active receipt.json.
	planB := updatePlan(t, inst.root, inst.port)
	planB.ServiceGraph.PlatformVersion = "1.1.0"
	planB.ServiceGraph.Services = []contracts.Service{{ID: "gateway"}}
	planB.PlanHash = "plan-b-hash"
	stageB, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}
	receiptB := active
	receiptB.ID = "receipt-b"
	receiptB.SnapshotID = snapA.ID
	receiptB.Plan = planB
	receiptB.Verification.HostHealthURL = planB.Host.HealthURL
	if err := receipt.Write(stageB, receiptB); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateUpdate(stageB, "1.1.0", planB.PlanHash, "", versionroot.UpdateMetadata{SnapshotID: snapA.ID}); err != nil {
		t.Fatal(err)
	}
	// Start B healthy first? No, simulate two failed updates to C creating newer snapshots S_B1 and S_B2.
	bActive, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	snapB1, err := receipt.CreateSnapshot(bActive, layout.SnapshotsDir(), time.Unix(200, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	snapB2, err := receipt.CreateSnapshot(bActive, layout.SnapshotsDir(), time.Unix(300, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	if snapB1.ID == snapA.ID || snapB2.ID == snapA.ID {
		t.Fatal("expected distinct snapshot IDs")
	}

	// Healthy restart triggers retention pruning (keep=2). snapA MUST survive!
	previous, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	outcome, restartErr := host.RestartWithRecovery(context.Background(), inst.root, previous,
		func(ctx context.Context, current *host.ProcessRunner) (host.Info, error) {
			return current.Start(ctx)
		})
	if outcome.Runner != nil {
		t.Cleanup(func() { _, _ = outcome.Runner.Stop(context.Background()) })
	}
	if restartErr != nil {
		t.Fatalf("healthy restart B failed: %v", restartErr)
	}
	if _, err := receipt.ReadSnapshot(layout.SnapshotsDir(), snapA.ID); err != nil {
		t.Fatalf("rollback snapshot A (%s) referenced by active receipt was pruned: %v", snapA.ID, err)
	}

	// Rollback using default active.SnapshotID (snapA) must succeed cleanly!
	res, failure := executeRollback(context.Background(), rollbackCommandInput{
		PlatformRoot: inst.root,
		Executable:   inst.launcher,
		Yes:          true,
		JSON:         true,
		Artifacts:    noopRollbackArtifacts{},
	})
	if failure != nil {
		t.Fatalf("rollback to A failed: %s (cause: %s, hint: %s)", failure.Message, failure.Cause, failure.Hint)
	}
	if !res.OK || res.Operation != "rollback" {
		t.Fatalf("unexpected rollback result: %#v", res)
	}
	restored, err := receipt.Read(platformRoot)
	if err != nil || restored.ID != "receipt-a" {
		t.Fatalf("restored receipt = %#v, err=%v; want receipt-a", restored, err)
	}
}

type noopRollbackArtifacts struct{}

func (noopRollbackArtifacts) Prepare([]contracts.Artifact) (contracts.PreparedArtifacts, error) {
	return nil, nil
}
func (noopRollbackArtifacts) Install([]contracts.Artifact) error { return nil }
func (noopRollbackArtifacts) Restore(contracts.ResolvedInstallPlan, contracts.ResolvedInstallPlan) error {
	return nil
}

// case: S-024.13
func TestRestartRecoveryAndSwapReportTruthfulOutcomes(t *testing.T) {
	fakeHost := fakeSwapHost{
		halt:   func(context.Context) (bool, error) { return true, nil },
		resume: func(context.Context) error { return errors.New("resume failed") },
	}
	_, err := swap.Run(context.Background(), fakeHost, swap.Operation{
		Name:            "update",
		PreviousVersion: "1.0.0",
		Change:          func(context.Context, bool) (string, error) { return "snap-1", errors.New("boom") },
		ResumePrevious:  func(context.Context) error { return errors.New("prev dead") },
	})
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeUpdateApplyFailed {
		t.Fatalf("expected KB_UPDATE_APPLY_FAILED, got %#v", err)
	}
	if failure.Message == "" || !strings.Contains(failure.Message, "also failed") {
		t.Fatalf("swap did not report failed recovery honestly: %q", failure.Message)
	}
	if strings.Contains(failure.Message, "was restored") {
		t.Fatalf("swap falsely claimed previous version was restored: %q", failure.Message)
	}

	// Verify RestartWithRecovery reports attemptedVersion, attemptedError, restoredHealthy=true on recovery success.
	inst := newInstallation(t)
	platformRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(platformRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.ID = "receipt-v1"
	active.Plan.ServiceGraph.PlatformVersion = "1.0.0"
	active.Plan.ServiceGraph.Services = []contracts.Service{{ID: "gateway"}}
	if err := receipt.Write(platformRoot, active); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.New(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := layout.RecordHealthy(); err != nil {
		t.Fatal(err)
	}
	badPlan := updatePlan(t, inst.root, inst.port, "-exit", "5")
	badPlan.ServiceGraph.PlatformVersion, badPlan.PlanHash = "2.0.0", "unhealthy-truth-v2"
	stage, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}
	badReceipt := active
	badReceipt.ID, badReceipt.Plan, badReceipt.Verification.HostHealthURL = "receipt-v2", badPlan, badPlan.Host.HealthURL
	if err := receipt.Write(stage, badReceipt); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateUpdate(stage, "2.0.0", badPlan.PlanHash, "", versionroot.UpdateMetadata{SnapshotID: ""}); err != nil {
		t.Fatal(err)
	}
	previous, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	outcome, restartErr := host.RestartWithRecovery(context.Background(), inst.root, previous,
		func(ctx context.Context, current *host.ProcessRunner) (host.Info, error) {
			if current.Identity.PlatformVersion == "2.0.0" {
				return host.Info{}, fmt.Errorf("target v2 crashed immediately")
			}
			return current.Start(ctx)
		})
	if outcome.Runner != nil {
		t.Cleanup(func() { _, _ = outcome.Runner.Stop(context.Background()) })
	}
	var diagErr *diag.Diag
	if !errors.As(restartErr, &diagErr) || diagErr.Code != contracts.CodeUpdateHostNotHealthy {
		t.Fatalf("expected KB_UPDATE_HOST_NOT_HEALTHY, got %#v", restartErr)
	}
	if diagErr.Meta["restoredHealthy"] != true || !strings.Contains(fmt.Sprint(diagErr.Meta["failureReason"]), "2.0.0") || !strings.Contains(fmt.Sprint(diagErr.Meta["failureReason"]), "target v2 crashed immediately") {
		t.Fatalf("recovery meta missing truthful fields: %#v", diagErr.Meta)
	}
	if strings.Contains(diagErr.Message, "snapshot  was restored") {
		t.Fatalf("empty snapshot produced malformed message: %q", diagErr.Message)
	}
	if _, hasLogPath := diagErr.Meta["logPath"]; hasLogPath {
		t.Fatalf("expected logPath omitted when metadata.LogPath is empty, got %#v", diagErr.Meta["logPath"])
	}
}

type fakeSwapHost struct {
	halt   func(context.Context) (bool, error)
	resume func(context.Context) error
}

func (f fakeSwapHost) Halt(ctx context.Context) (bool, error) { return f.halt(ctx) }
func (f fakeSwapHost) Resume(ctx context.Context) error       { return f.resume(ctx) }

// case: S-024.13
func TestLegacyReceiptWithoutNewOptionalFieldsDecodesCleanly(t *testing.T) {
	raw := map[string]any{
		"schema":         contracts.ReceiptSchema,
		"id":             "legacy-v2123",
		"installationId": "0123456789abcdef0123456789abcdef",
		"createdAt":      "2026-01-01T00:00:00Z",
		"correlationId":  "corr-legacy",
		"plan": map[string]any{
			"schema":          contracts.ResolvedPlanSchema,
			"platformChannel": "stable",
			"request":         map[string]any{"platformRoot": "/tmp/legacy"},
			"artifacts": []map[string]any{{
				"id":           "platform",
				"kind":         "platform",
				"package":      "@kb-labs/platform",
				"version":      "2.123.0",
				"sha256":       strings.Repeat("a", 64),
				"resolvedFrom": "registry",
				"provenance": map[string]any{
					"sourceRevision": "abc123",
					"integrity":      "sha512-test",
					"distSha256":     strings.Repeat("b", 64),
					"contentScope":   "dist",
				},
			}},
			"releaseCatalog": map[string]any{},
			"serviceGraph":   map[string]any{"platformVersion": "2.123.0", "profile": "default", "services": []any{}},
			"planHash":       "hash-legacy",
		},
		"verification": map[string]any{
			"configSha256":       strings.Repeat("c", 64),
			"hostHealthUrl":      "http://127.0.0.1:4000/health",
			"readinessCheckedAt": "2026-01-01T00:00:01Z",
		},
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	path := receipt.Path(root)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := receipt.Read(root)
	if err != nil {
		t.Fatalf("legacy receipt failed to decode: %v", err)
	}
	if loaded.ID != "legacy-v2123" || loaded.Plan.ServiceGraph.PlatformVersion != "2.123.0" || loaded.SnapshotID != "" {
		t.Fatalf("unexpected legacy receipt fields: %#v", loaded)
	}
}

// case: S-024.13
func TestRollbackFastOfflineReusesIntactVersionRoot(t *testing.T) {
	inst := newInstallation(t)
	platformRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(platformRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.ID = "receipt-a"
	active.Plan.ServiceGraph.PlatformVersion = "1.0.0"
	active.Plan.PlanHash = "plan-a-fast"
	active.Plan.Host = updatePlan(t, inst.root, inst.port).Host
	active.Verification.HostHealthURL = active.Plan.Host.HealthURL
	configPath := filepath.Join(platformRoot, contracts.GeneratedRuntimeConfigPath())
	if err := os.MkdirAll(filepath.Dir(configPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configPath, []byte(`{"version":"1.0.0"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := receipt.Write(platformRoot, active); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.New(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	dirA, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	snapA, err := receipt.CreateSnapshot(dirA, layout.SnapshotsDir(), time.Unix(10, 0).UTC())
	if err != nil {
		t.Fatal(err)
	}
	if err := layout.RecordHealthy(); err != nil {
		t.Fatal(err)
	}
	stageB, err := layout.Stage()
	if err != nil {
		t.Fatal(err)
	}
	receiptB := active
	receiptB.ID = "receipt-b"
	receiptB.SnapshotID = snapA.ID
	receiptB.Plan.ServiceGraph.PlatformVersion = "1.1.0"
	receiptB.Plan.PlanHash = "plan-b-fast"
	if err := receipt.Write(stageB, receiptB); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateUpdate(stageB, "1.1.0", receiptB.Plan.PlanHash, dirA, versionroot.UpdateMetadata{SnapshotID: snapA.ID}); err != nil {
		t.Fatal(err)
	}
	outgoing, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	found, ok := findIntactRollbackRoot(layout, active, outgoing)
	if !ok || filepath.Clean(found) != filepath.Clean(dirA) {
		t.Fatalf("findIntactRollbackRoot = (%q, %v), want (%q, true)", found, ok, dirA)
	}
	activation, err := layout.ActivateExistingRollback(found, outgoing, versionroot.UpdateMetadata{SnapshotID: "rb-snap"})
	if err != nil {
		t.Fatalf("ActivateExistingRollback failed: %v", err)
	}
	if err := activation.Commit(); err != nil {
		t.Fatal(err)
	}
	after, err := layout.Active()
	if err != nil || filepath.Clean(after) != filepath.Clean(dirA) {
		t.Fatalf("active after fast rollback = %q err=%v, want %q", after, err, dirA)
	}
}
