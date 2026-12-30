package supervisor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
)

func revOf(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])[:16]
}

func seedStagedConfig(t *testing.T, root, liveContent, stagedContent string) (string, string) {
	t.Helper()
	kbDir := filepath.Join(root, ".kb")
	if err := os.MkdirAll(kbDir, 0o755); err != nil {
		t.Fatal(err)
	}
	livePath := filepath.Join(kbDir, "kb.config.jsonc")
	if err := os.WriteFile(livePath, []byte(liveContent), 0o644); err != nil {
		t.Fatal(err)
	}
	baseRev := revOf(liveContent)
	stagedRev := revOf(stagedContent)
	if err := os.WriteFile(filepath.Join(kbDir, host.StagedConfigFilename), []byte(stagedContent), 0o600); err != nil {
		t.Fatal(err)
	}
	meta := host.StagedConfigMeta{
		Schema:           "kb.config.staged/1",
		TargetConfigPath: ".kb/kb.config.jsonc",
		BaseRevision:     baseRev,
		StagedRevision:   stagedRev,
		ChangedPaths:     []string{"platform.adapterOptions.llm.model"},
		UpdatedAt:        time.Now().UTC().Format(time.RFC3339),
	}
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(kbDir, host.StagedMetaFilename), metaBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	return baseRev, stagedRev
}

func waitForOperationTerminal(t *testing.T, s *Supervisor, opID string) control.RestartOperation {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		op, ok, err := s.getRestartOperation(context.Background(), opID)
		if err != nil {
			t.Fatal(err)
		}
		if ok && (op.Status == "succeeded" || op.Status == "rolled-back" || op.Status == "failed") {
			return op
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for operation %s; last=%+v", opID, op)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestAsyncRestartActiveWorkConflictAndFailClosed(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		QueryActiveWork: func(context.Context) ([]host.ActiveWorkItem, error) {
			return []host.ActiveWorkItem{{Kind: host.ActiveWorkWorkflow, ID: "wf-1", OwningService: "workflow"}}, nil
		},
	}

	_, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{Interrupt: false})
	var typed *diag.Diag
	if !errors.As(err, &typed) || typed.Code != "KB_HOST_ACTIVE_WORK" {
		t.Fatalf("got err=%v, want KB_HOST_ACTIVE_WORK", err)
	}

	s.QueryActiveWork = func(context.Context) ([]host.ActiveWorkItem, error) {
		return nil, errors.New("active work probe unreachable")
	}
	_, err = s.prepareRestart(context.Background(), control.PrepareRestartRequest{Interrupt: false})
	if err == nil {
		t.Fatal("expected fail-closed error when active work probe fails")
	}
}

func TestAsyncRestartDeduplicatesAndSucceedsWithStagedConfig(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	_, stagedRev := seedStagedConfig(t, root, `{"v":1}`, `{"v":2}`)

	var restarts atomic.Int32
	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		changed:      make(chan struct{}, 1),
		RestartHost: func(context.Context) (host.Info, host.Runner, error) {
			restarts.Add(1)
			return host.Info{Runner: "stub", PID: 9001}, &stubRunner{}, nil
		},
		VerifyHost: func(context.Context, host.Info, string, string) (string, string, error) {
			return "boot-2", stagedRev, nil
		},
	}

	first, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:          "boot-1",
		TargetConfigRevision: stagedRev,
	})
	if err != nil || first.Deduplicated {
		t.Fatalf("first prepare: %+v err=%v", first, err)
	}
	dup, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{PriorBootID: "boot-1"})
	if err != nil || !dup.Deduplicated || dup.Operation.OperationID != first.Operation.OperationID {
		t.Fatalf("duplicate prepare: %+v err=%v", dup, err)
	}

	if _, err := s.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: first.Operation.OperationID}); err != nil {
		t.Fatalf("commit: %v", err)
	}
	done := waitForOperationTerminal(t, s, first.Operation.OperationID)
	if done.Status != "succeeded" || done.NewBootID != "boot-2" || done.ActiveConfigRevision != stagedRev {
		t.Fatalf("terminal op = %+v", done)
	}
	if restarts.Load() != 1 {
		t.Fatalf("restart count = %d, want 1", restarts.Load())
	}
	live, err := os.ReadFile(filepath.Join(root, ".kb", "kb.config.jsonc"))
	if err != nil || string(live) != `{"v":2}` {
		t.Fatalf("live config = %q err=%v", string(live), err)
	}
}

func TestAsyncRestartRollsBackToLastKnownGoodOnHealthFailure(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	baseRev, stagedRev := seedStagedConfig(t, root, `{"v":1}`, `{"v":3}`)

	var attempt atomic.Int32
	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		changed:      make(chan struct{}, 1),
		RestartHost: func(context.Context) (host.Info, host.Runner, error) {
			if attempt.Add(1) == 1 {
				return host.Info{}, &stubRunner{}, errors.New("boom apiKey=sk-secret-value-1234567890")
			}
			return host.Info{Runner: "stub", PID: 9002}, &stubRunner{}, nil
		},
	}

	prep, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{
		PriorBootID:          "boot-1",
		TargetConfigRevision: stagedRev,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: prep.Operation.OperationID}); err != nil {
		t.Fatal(err)
	}
	done := waitForOperationTerminal(t, s, prep.Operation.OperationID)
	if done.Status != "rolled-back" || !done.RolledBack || done.ActiveConfigRevision != baseRev {
		t.Fatalf("terminal op = %+v, want rolled-back to %s", done, baseRev)
	}
	if got := string(mustRead(t, filepath.Join(root, ".kb", "kb.config.jsonc"))); got != `{"v":1}` {
		t.Fatalf("live config after rollback = %q, want {\"v\":1}", got)
	}
}

func TestAsyncRestartRecordsFailedWhenRollbackAlsoFails(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	root := t.TempDir()
	_, stagedRev := seedStagedConfig(t, root, `{"v":1}`, `{"v":3}`)

	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: root,
		changed:      make(chan struct{}, 1),
		RestartHost: func(context.Context) (host.Info, host.Runner, error) {
			return host.Info{}, &stubRunner{}, errors.New("cannot start host")
		},
	}

	prep, err := s.prepareRestart(context.Background(), control.PrepareRestartRequest{TargetConfigRevision: stagedRev})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.commitRestart(context.Background(), control.CommitRestartRequest{OperationID: prep.Operation.OperationID}); err != nil {
		t.Fatal(err)
	}
	done := waitForOperationTerminal(t, s, prep.Operation.OperationID)
	if done.Status != "failed" || done.RolledBack || done.NextCommand == "" {
		t.Fatalf("terminal op = %+v, want failed with doctor guidance", done)
	}
}

func TestAsyncRestartRespectsSharedOperationLock(t *testing.T) {
	state := host.State{Dir: t.TempDir()}
	release, err := state.AcquireOperation("update")
	if err != nil {
		t.Fatal(err)
	}
	defer release()

	s := &Supervisor{
		Runner:       &stubRunner{},
		State:        state,
		PlatformRoot: t.TempDir(),
	}
	_, err = s.prepareRestart(context.Background(), control.PrepareRestartRequest{})
	var typed *diag.Diag
	if !errors.As(err, &typed) || typed.Code != contracts.CodeOperationInProgress {
		t.Fatalf("got err=%v, want %s", err, contracts.CodeOperationInProgress)
	}
}

func mustRead(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// case: S-468.7
func TestAsyncRestartDrainsAndUndrainsOnActiveWork(t *testing.T) {
	sup, previous := activeWorkSupervisor(t, `[{"kind":"project-runtime-draining","id":"proj-d","owningService":"host"}]`)
	initial, err := previous.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_, err = sup.prepareRestart(context.Background(), control.PrepareRestartRequest{Interrupt: false})
	var typed *diag.Diag
	if !errors.As(err, &typed) || typed.Code != "KB_HOST_ACTIVE_WORK" {
		t.Fatalf("got err=%v, want KB_HOST_ACTIVE_WORK", err)
	}
	// Lease must have been released on active-work refusal.
	if err := previous.Drain(context.Background(), "second-owner"); err != nil {
		t.Fatalf("expected drain lease to be released: %v", err)
	}
	_ = previous.Undrain(context.Background(), "second-owner")
	status, err := previous.Status(context.Background())
	if err != nil || status.State != host.StateRunning || status.PID != initial.PID {
		t.Fatalf("host after refusal = %+v, %v; want PID %d still running", status, err, initial.PID)
	}
}
