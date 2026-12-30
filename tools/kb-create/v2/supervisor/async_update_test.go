package supervisor

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
)

func waitForUpdateTerminalOrPending(t *testing.T, s *Supervisor, opID string) control.UpdateOperation {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		op, ok, err := s.getUpdateOperation(context.Background(), opID)
		if err != nil {
			t.Fatal(err)
		}
		if ok && op.Phase != "staging" {
			return op
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for update %s; last=%+v", opID, op)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

// case: S-474.4
// case: S-474.5
// case: S-474.6
func TestAsyncUpdateLifecycleRollbackHonestyAndLockConflict(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		Version:      "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) {
			return req.TargetVersion, nil
		},
	}

	resp, err := s.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion:  "3.0.0",
		Channel:        "stable",
		CatalogDigest:  "sha256:v3",
		IdempotencyKey: "idem-v3",
		CoordinatedPlugins: []control.CoordinatedPlugin{
			{ID: "@kb-labs/agents", Version: "2.0.0"},
		},
		PauseIncompatiblePlugins: []string{"@kb-labs/clickup"},
	})
	if err != nil {
		t.Fatalf("applyUpdate failed: %v", err)
	}
	pending := waitForUpdateTerminalOrPending(t, s, resp.Operation.OperationID)
	if pending.Phase != "pendingRestart" || pending.InstalledVersion != "3.0.0" {
		t.Fatalf("got %+v, want pendingRestart at 3.0.0", pending)
	}

	// Durable record exists under operations/<id>.json with 0600 mode.
	opPath := filepath.Join(state.OperationsDir(), resp.Operation.OperationID+".json")
	info, statErr := os.Stat(opPath)
	if statErr != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 durable record at %s, err=%v info=%v", opPath, statErr, info)
	}

	// Simulated supervisor restart: fresh instance reconciles durable pendingRestart state from disk.
	restarted := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		Version:      "2.124.0",
	}
	dedup, err := restarted.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion:  "3.0.0",
		Channel:        "stable",
		CatalogDigest:  "sha256:v3",
		IdempotencyKey: "idem-v3",
	})
	if err != nil || !dedup.Deduplicated || dedup.Operation.OperationID != resp.Operation.OperationID {
		t.Fatalf("expected durable idempotent dedup, got dedup=%+v err=%v", dedup, err)
	}

	// Conflicting update while pendingRestart MUST return KB_UPDATE_CONFLICT.
	_, conflictPending := restarted.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion:  "3.1.0",
		Channel:        "stable",
		CatalogDigest:  "sha256:v31",
		IdempotencyKey: "idem-other",
	})
	var typedPending *diag.Diag
	if !errors.As(conflictPending, &typedPending) || typedPending.Code != "KB_UPDATE_CONFLICT" {
		t.Fatalf("expected KB_UPDATE_CONFLICT for pendingRestart, got %v", conflictPending)
	}

	// Real Prepare -> Commit -> VerifyHostFull version mismatch triggers RollbackPlatform -> rolledBack.
	rollbackCalled := false
	verifyCalls := 0
	restarted.RestartHost = func(context.Context) (host.Info, host.Runner, error) {
		return host.Info{PID: 42, HealthURL: "http://127.0.0.1:1/health"}, &stubRunner{}, nil
	}
	restarted.VerifyHostFull = func(_ context.Context, _ host.Info, _, _, _ string) (host.HealthDetails, error) {
		verifyCalls++
		if verifyCalls == 1 {
			return host.HealthDetails{BootID: "boot-2", RunningVersion: "2.124.0"}, nil
		}
		return host.HealthDetails{BootID: "boot-3", RunningVersion: "2.124.0"}, nil
	}
	restarted.RollbackPlatform = func(_ context.Context, _ control.RestartOperation) (string, error) {
		rollbackCalled = true
		return "2.124.0", nil
	}
	prep, err := restarted.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		TargetVersion:     "3.0.0",
		UpdateOperationID: resp.Operation.OperationID,
	})
	if err != nil {
		t.Fatalf("prepareRestart failed: %v", err)
	}
	if _, err := restarted.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: prep.Operation.OperationID}); err != nil {
		t.Fatalf("commitRestart failed: %v", err)
	}
	rstOp := waitForOperationTerminal(t, restarted, prep.Operation.OperationID)
	if !rollbackCalled || rstOp.Status != "rolled-back" {
		t.Fatalf("expected rollbackCalled=true and rolled-back, got called=%v op=%+v", rollbackCalled, rstOp)
	}

	updAfter, ok, err := restarted.getUpdateOperation(context.Background(), resp.Operation.OperationID)
	if err != nil || !ok || updAfter.Phase != "rolledBack" || updAfter.RunningVersion != "2.124.0" {
		t.Fatalf("expected update phase rolledBack at 2.124.0, got ok=%v err=%v op=%+v", ok, err, updAfter)
	}

	// Missing runningVersion evidence must NEVER manufacture succeeded.
	s2 := &Supervisor{Runner: &stubRunner{}, State: host.State{Dir: t.TempDir()}, PlatformRoot: root, Version: "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) { return req.TargetVersion, nil }}
	r2, err := s2.applyUpdate(context.Background(), control.ApplyUpdateRequest{TargetVersion: "3.0.0", Channel: "stable", CatalogDigest: "sha256:x"})
	if err != nil {
		t.Fatal(err)
	}
	_ = waitForUpdateTerminalOrPending(t, s2, r2.Operation.OperationID)
	s2.syncUpdateOperationFromRestart("succeeded", "", "")
	verFailed, _, _ := s2.getUpdateOperation(context.Background(), r2.Operation.OperationID)
	if verFailed.Phase != "failed" || verFailed.FailureCode != "KB_UPDATE_VERIFY_FAILED" {
		t.Fatalf("missing runningVersion must fail closed, got %+v", verFailed)
	}
}

// case: S-474.5
func TestHealthDetailsIgnoresLegacySchemaVersionAndPrefersPlatformVersion(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("mode") {
		case "legacy":
			_ = json.NewEncoder(w).Encode(map[string]any{"version": "1.0", "bootId": "b1"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"version": "1.0", "platformVersion": "2.125.0", "bootId": "b2"})
		}
	}))
	defer srv.Close()

	legacy, err := host.ProbeHealthDetails(context.Background(), srv.Client(), srv.URL+"?mode=legacy")
	if err != nil {
		t.Fatalf("legacy probe failed: %v", err)
	}
	if legacy.RunningVersion != "" || legacy.BootID != "b1" {
		t.Fatalf("legacy health must not treat schema version 1.0 as platformVersion, got %+v", legacy)
	}

	modern, err := host.ProbeHealthDetails(context.Background(), srv.Client(), srv.URL+"?mode=modern")
	if err != nil {
		t.Fatalf("modern probe failed: %v", err)
	}
	if modern.RunningVersion != "2.125.0" || modern.BootID != "b2" {
		t.Fatalf("expected platformVersion 2.125.0 and bootId b2, got %+v", modern)
	}
}

// case: S-474.4
func TestAbandonedStagingReconcilesWhenLockIsFree(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	now := time.Now().UTC()
	stale := &Supervisor{State: state, PlatformRoot: root, Version: "2.124.0"}
	if err := stale.persistUpdateOperation(control.UpdateOperation{
		OperationID:      "upd_orphaned",
		Phase:            "staging",
		TargetVersion:    "3.0.0",
		Channel:          "stable",
		CatalogDigest:    "sha256:stale",
		InstalledVersion: "2.124.0",
		StartedAt:        now,
		UpdatedAt:        now,
	}); err != nil {
		t.Fatal(err)
	}

	restarted := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		Version:      "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) {
			return req.TargetVersion, nil
		},
	}
	last := restarted.LastUpdateOperation()
	if last == nil || last.Phase != "failed" || last.OperationID != "upd_orphaned" {
		t.Fatalf("expected abandoned staging op reconciled to failed, got %+v", last)
	}

	// A new update MUST now proceed instead of being permanently blocked.
	next, err := restarted.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion: "3.0.1",
		Channel:       "stable",
		CatalogDigest: "sha256:fresh",
	})
	if err != nil {
		t.Fatalf("new update should succeed after reconciliation, got %v", err)
	}
	done := waitForUpdateTerminalOrPending(t, restarted, next.Operation.OperationID)
	if done.Phase != "pendingRestart" || done.InstalledVersion != "3.0.1" {
		t.Fatalf("expected pendingRestart at 3.0.1, got %+v", done)
	}
}

// case: S-474.5
// case: S-474.6
func TestPrepareRestartValidatesUpdateOperationIDAndRollbackVerifiesRestoredVersion(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		Version:      "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) {
			return req.TargetVersion, nil
		},
	}
	resp, err := s.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion: "3.0.0",
		Channel:       "stable",
		CatalogDigest: "sha256:v3",
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = waitForUpdateTerminalOrPending(t, s, resp.Operation.OperationID)

	// Unbound prepareRestart without UpdateOperationID MUST fail closed with KB_UPDATE_CONFLICT.
	_, err = s.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID: "boot-1",
	})
	var typedUnbound *diag.Diag
	if !errors.As(err, &typedUnbound) || typedUnbound.Code != "KB_UPDATE_CONFLICT" {
		t.Fatalf("expected KB_UPDATE_CONFLICT for unbound restart, got %v", err)
	}

	// Mismatched UpdateOperationID MUST fail closed with KB_UPDATE_CONFLICT.
	_, err = s.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		UpdateOperationID: "upd_wrong",
	})
	var typed *diag.Diag
	if !errors.As(err, &typed) || typed.Code != "KB_UPDATE_CONFLICT" {
		t.Fatalf("expected KB_UPDATE_CONFLICT for mismatched updateOperationId, got %v", err)
	}

	// Valid restart binds UpdateOperationID and fails closed if rollback reports wrong restored version.
	s.RestartHost = func(context.Context) (host.Info, host.Runner, error) {
		return host.Info{PID: 42, HealthURL: "http://127.0.0.1:1/health"}, &stubRunner{}, nil
	}
	s.VerifyHostFull = func(_ context.Context, _ host.Info, _, _, targetVersion string) (host.HealthDetails, error) {
		// Always returns 3.0.0-broken so both target (3.0.0) and rollback (2.124.0) fail verification.
		return host.HealthDetails{BootID: "boot-2", RunningVersion: "3.0.0-broken"}, nil
	}
	s.RollbackPlatform = func(_ context.Context, _ control.RestartOperation) (string, error) {
		return "2.124.0", nil
	}
	prep, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		UpdateOperationID: resp.Operation.OperationID,
	})
	if err != nil {
		t.Fatalf("prepareRestart failed: %v", err)
	}
	if prep.Operation.UpdateOperationID != resp.Operation.OperationID || prep.Operation.TargetVersion != "3.0.0" {
		t.Fatalf("expected restart op bound to %s/3.0.0, got %+v", resp.Operation.OperationID, prep.Operation)
	}
	if _, err := s.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: prep.Operation.OperationID}); err != nil {
		t.Fatalf("commitRestart failed: %v", err)
	}
	rst := waitForOperationTerminal(t, s, prep.Operation.OperationID)
	if rst.Status != "failed" || rst.RolledBack {
		t.Fatalf("unverified rollback must report failed (rolledBack=false), got %+v", rst)
	}
	upd, _, _ := s.getUpdateOperation(context.Background(), resp.Operation.OperationID)
	if upd.Phase != "failed" {
		t.Fatalf("expected update phase failed after unverified rollback, got %+v", upd)
	}

	// Rollback with empty restored bootId MUST fail closed (never report rolled-back).
	s3 := &Supervisor{
		Runner:       &stubRunner{},
		State:        host.State{Dir: t.TempDir()},
		PlatformRoot: root,
		Version:      "2.124.0",
		RunUpdate: func(_ context.Context, req control.ApplyUpdateRequest) (string, error) {
			return req.TargetVersion, nil
		},
	}
	r3, err := s3.applyUpdate(context.Background(), control.ApplyUpdateRequest{
		TargetVersion: "3.0.0",
		Channel:       "stable",
		CatalogDigest: "sha256:v3-empty-boot",
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = waitForUpdateTerminalOrPending(t, s3, r3.Operation.OperationID)
	call := 0
	s3.RestartHost = func(context.Context) (host.Info, host.Runner, error) {
		return host.Info{PID: 42, HealthURL: "http://127.0.0.1:1/health"}, &stubRunner{}, nil
	}
	s3.VerifyHostFull = func(_ context.Context, _ host.Info, _, _, _ string) (host.HealthDetails, error) {
		call++
		if call == 1 {
			return host.HealthDetails{BootID: "", RunningVersion: "2.124.0"}, nil
		}
		return host.HealthDetails{BootID: "", RunningVersion: "2.124.0"}, nil
	}
	s3.RollbackPlatform = func(_ context.Context, _ control.RestartOperation) (string, error) {
		return "2.124.0", nil
	}
	prep3, err := s3.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		UpdateOperationID: r3.Operation.OperationID,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Active restart deduplication MUST reject mismatched UpdateOperationID.
	_, dedupMismatch := s3.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:       "boot-1",
		UpdateOperationID: "upd_other",
	})
	var typedDedup *diag.Diag
	if !errors.As(dedupMismatch, &typedDedup) || typedDedup.Code != "KB_UPDATE_CONFLICT" {
		t.Fatalf("expected KB_UPDATE_CONFLICT on mismatched active restart dedup, got %v", dedupMismatch)
	}
	if _, err := s3.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: prep3.Operation.OperationID}); err != nil {
		t.Fatal(err)
	}
	rst3 := waitForOperationTerminal(t, s3, prep3.Operation.OperationID)
	if rst3.Status != "failed" || rst3.RolledBack {
		t.Fatalf("rollback with empty bootId must fail closed, got %+v", rst3)
	}
}
