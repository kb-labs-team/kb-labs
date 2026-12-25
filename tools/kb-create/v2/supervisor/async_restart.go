package supervisor

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
)

const prepareExpiryWindow = 15 * time.Second

type asyncRestartState struct {
	operation     *control.RestartOperation
	releaseLock   func()
	prepareTimer  *time.Timer
	lifecycleCtx  context.Context
	inFlightPhase bool
}

func newOperationID() (string, error) {
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return "rst_" + hex.EncodeToString(raw), nil
}

func isActiveRestartStatus(status string) bool {
	return status == "prepared" || status == "restarting" || status == "verifying"
}

func (s *Supervisor) persistRestartOperation(op control.RestartOperation) error {
	opCopy := op
	s.async.operation = &opCopy
	data, err := json.MarshalIndent(opCopy, "", "  ")
	if err != nil {
		return err
	}
	if err := s.State.Ensure(); err != nil {
		return err
	}
	return host.WriteRecordFile(s.State.RestartOperation(), append(data, '\n'))
}

func (s *Supervisor) lastRestartOperation() *control.RestartOperation {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.async.operation != nil {
		opCopy := *s.async.operation
		return &opCopy
	}
	data, err := os.ReadFile(s.State.RestartOperation())
	if err != nil {
		return nil
	}
	var op control.RestartOperation
	if err := json.Unmarshal(data, &op); err != nil || op.OperationID == "" {
		return nil
	}
	opCopy := op
	s.async.operation = &opCopy
	return &opCopy
}

func (s *Supervisor) getRestartOperation(_ context.Context, id string) (control.RestartOperation, bool, error) {
	last := s.lastRestartOperation()
	if last == nil || last.OperationID != id {
		return control.RestartOperation{}, false, nil
	}
	return *last, true, nil
}

func (s *Supervisor) queryActiveWork(ctx context.Context) ([]host.ActiveWorkItem, error) {
	if s.QueryActiveWork != nil {
		return s.QueryActiveWork(ctx)
	}
	if process, ok := s.Runner.(*host.ProcessRunner); ok && !childExited(process) {
		return process.QueryActiveWork(ctx)
	}
	return nil, nil
}

func (s *Supervisor) prepareRestart(ctx context.Context, req control.PrepareRestartRequest) (control.PrepareRestartResponse, error) {
	s.mu.Lock()
	if s.async.operation != nil && isActiveRestartStatus(s.async.operation.Status) {
		existing := *s.async.operation
		s.mu.Unlock()
		return control.PrepareRestartResponse{
			OK:           true,
			Protocol:     control.ProtocolVersion,
			Deduplicated: true,
			Operation:    existing,
		}, nil
	}
	s.mu.Unlock()

	release, err := s.State.AcquireOperation("restart")
	if err != nil {
		return control.PrepareRestartResponse{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	// Re-check after acquiring lock in case a concurrent prepare just succeeded.
	if s.async.operation != nil && isActiveRestartStatus(s.async.operation.Status) {
		release()
		return control.PrepareRestartResponse{
			OK:           true,
			Protocol:     control.ProtocolVersion,
			Deduplicated: true,
			Operation:    *s.async.operation,
		}, nil
	}

	if !req.Interrupt {
		items, queryErr := s.queryActiveWork(ctx)
		if queryErr != nil {
			release()
			return control.PrepareRestartResponse{}, queryErr
		}
		if len(items) > 0 {
			release()
			interruptCommand := contracts.ShellCommand("kb-create", "restart", "--platform-root", s.PlatformRoot, "--interrupt")
			failure, buildErr := host.RestartWorkInFlight(items, interruptCommand)
			if buildErr != nil {
				return control.PrepareRestartResponse{}, buildErr
			}
			return control.PrepareRestartResponse{}, failure
		}
	}

	opID, err := newOperationID()
	if err != nil {
		release()
		return control.PrepareRestartResponse{}, err
	}
	now := time.Now().UTC()
	targetRev := strings.TrimSpace(req.TargetConfigRevision)
	if targetRev == "" {
		if has, meta, metaErr := host.HasStagedConfig(s.PlatformRoot); metaErr == nil && has {
			targetRev = meta.StagedRevision
		}
	}
	op := control.RestartOperation{
		OperationID:          opID,
		Status:               "prepared",
		Interrupt:            req.Interrupt,
		PriorBootID:          strings.TrimSpace(req.PriorBootID),
		TargetConfigRevision: targetRev,
		RequestedBy:          strings.TrimSpace(req.RequestedBy),
		StartedAt:            now,
		UpdatedAt:            now,
	}
	if err := s.persistRestartOperation(op); err != nil {
		release()
		return control.PrepareRestartResponse{}, err
	}
	s.async.releaseLock = release
	s.async.inFlightPhase = true
	s.async.prepareTimer = time.AfterFunc(prepareExpiryWindow, func() {
		s.expirePreparedRestart(opID)
	})
	return control.PrepareRestartResponse{
		OK:           true,
		Protocol:     control.ProtocolVersion,
		Deduplicated: false,
		Operation:    op,
	}, nil
}

func (s *Supervisor) expirePreparedRestart(operationID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.async.operation == nil || s.async.operation.OperationID != operationID || s.async.operation.Status != "prepared" {
		return
	}
	now := time.Now().UTC()
	op := *s.async.operation
	op.Status = "failed"
	op.FailureReason = "Restart preparation expired before commit."
	op.UpdatedAt = now
	op.FinishedAt = &now
	_ = s.persistRestartOperation(op)
	if s.async.releaseLock != nil {
		s.async.releaseLock()
		s.async.releaseLock = nil
	}
	s.async.prepareTimer = nil
	s.async.inFlightPhase = false
}

func (s *Supervisor) commitRestart(_ context.Context, req control.CommitRestartRequest) (control.CommitRestartResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.async.operation == nil || s.async.operation.OperationID != req.OperationID {
		return control.CommitRestartResponse{}, contracts.NewDiag("KB_RUNTIME_RESOURCE_NOT_FOUND", "Prepared restart operation not found.", "Start a new restart via POST /v1/host/restart/prepare.", nil)
	}
	op := *s.async.operation
	if op.Status == "restarting" || op.Status == "verifying" || op.Status == "succeeded" || op.Status == "rolled-back" || op.Status == "failed" {
		// Idempotent commit for an already committed or finished operation.
		return control.CommitRestartResponse{OK: true, Protocol: control.ProtocolVersion, Operation: op}, nil
	}
	if s.async.prepareTimer != nil {
		s.async.prepareTimer.Stop()
		s.async.prepareTimer = nil
	}
	op.Status = "restarting"
	op.UpdatedAt = time.Now().UTC()
	if err := s.persistRestartOperation(op); err != nil {
		if s.async.releaseLock != nil {
			s.async.releaseLock()
			s.async.releaseLock = nil
		}
		s.async.inFlightPhase = false
		return control.CommitRestartResponse{}, err
	}
	release := s.async.releaseLock
	s.async.releaseLock = nil
	lifecycleCtx := s.async.lifecycleCtx
	if lifecycleCtx == nil {
		lifecycleCtx = context.Background()
	}
	go s.runAsyncRestart(lifecycleCtx, op, release)
	return control.CommitRestartResponse{OK: true, Protocol: control.ProtocolVersion, Operation: op}, nil
}

func (s *Supervisor) finishRestartOperation(op control.RestartOperation, status string, failureReason string, rolledBack bool) {
	now := time.Now().UTC()
	op.Status = status
	op.RolledBack = rolledBack
	op.FailureReason = failureReason
	if status == "failed" {
		op.NextCommand = contracts.ShellCommand("kb-create", "doctor", "--platform-root", s.PlatformRoot)
	}
	op.UpdatedAt = now
	op.FinishedAt = &now
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.persistRestartOperation(op)
	s.async.inFlightPhase = false
}

func (s *Supervisor) runAsyncRestart(ctx context.Context, op control.RestartOperation, release func()) {
	if release != nil {
		defer release()
	}

	// Re-check active work immediately before stopping the host (S-420.1).
	if !op.Interrupt {
		s.mu.Lock()
		items, queryErr := s.queryActiveWork(ctx)
		s.mu.Unlock()
		if queryErr != nil {
			s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(queryErr, nil), false)
			return
		}
		if len(items) > 0 {
			s.finishRestartOperation(op, "failed", "Active work started before restart stopped the host.", false)
			return
		}
	}

	activation, actErr := host.ActivateStagedConfig(s.PlatformRoot)
	if actErr != nil {
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(actErr, nil), false)
		return
	}
	if activation.Activated && op.TargetConfigRevision == "" {
		op.TargetConfigRevision = activation.TargetRevision
	}

	startTarget := func(targetCtx context.Context) (host.Info, host.Runner, error) {
		if s.RestartHost != nil {
			return s.RestartHost(targetCtx)
		}
		s.mu.Lock()
		previous := s.Runner
		s.mu.Unlock()
		process, ok := previous.(*host.ProcessRunner)
		if !ok {
			return host.Info{}, nil, fmt.Errorf("async restart requires the platform process runner")
		}
		if _, stopErr := process.Stop(targetCtx); stopErr != nil {
			return host.Info{}, nil, stopErr
		}
		nextRunner, runnerErr := host.NewRunner(s.PlatformRoot)
		if runnerErr != nil {
			return host.Info{}, nil, runnerErr
		}
		if prepErr := s.prepareHostStart(nextRunner); prepErr != nil {
			return host.Info{}, nil, prepErr
		}
		info, startErr := nextRunner.Start(targetCtx)
		if startErr != nil {
			return info, nextRunner, startErr
		}
		return info, nextRunner, nil
	}

	info, nextRunner, startErr := startTarget(ctx)
	if startErr == nil {
		op.Status = "verifying"
		op.UpdatedAt = time.Now().UTC()
		s.mu.Lock()
		_ = s.persistRestartOperation(op)
		s.mu.Unlock()
		startErr = s.verifyRestartedHost(ctx, info, &op, activation.Activated)
	}

	if startErr == nil {
		if activation.Activated {
			_ = host.ConfirmActiveConfig(s.PlatformRoot, activation)
		}
		s.mu.Lock()
		if nextRunner != nil {
			s.Runner = nextRunner
			s.exit.Restarts = nil
			s.recordStart(info.PID)
			select {
			case s.changed <- struct{}{}:
			default:
			}
		}
		s.mu.Unlock()
		if op.ActiveConfigRevision == "" && activation.Activated {
			op.ActiveConfigRevision = activation.TargetRevision
		}
		s.finishRestartOperation(op, "succeeded", "", false)
		return
	}

	sanitizedReason := host.SanitizeRestartFailure(startErr, nil)
	if !activation.Activated {
		s.finishRestartOperation(op, "failed", sanitizedReason, false)
		return
	}

	// Config-only rollback to confirmed last-known-good (S-421.2 / S-421.3).
	if nextRunner != nil {
		_, _ = nextRunner.Stop(context.Background())
	}
	if restoreErr := host.RestoreLastKnownGoodConfig(s.PlatformRoot, activation); restoreErr != nil {
		combined := errors.Join(startErr, fmt.Errorf("rollback restore failed: %w", restoreErr))
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
		return
	}

	restoredInfo, restoredRunner, restoredErr := startTarget(ctx)
	if restoredErr != nil {
		combined := errors.Join(startErr, fmt.Errorf("rollback restart failed: %w", restoredErr))
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
		return
	}

	s.mu.Lock()
	if restoredRunner != nil {
		s.Runner = restoredRunner
		s.exit.Restarts = nil
		s.recordStart(restoredInfo.PID)
		select {
		case s.changed <- struct{}{}:
		default:
		}
	}
	s.mu.Unlock()
	op.ActiveConfigRevision = activation.PreviousRevision
	s.finishRestartOperation(op, "rolled-back", sanitizedReason, true)
}

func (s *Supervisor) verifyRestartedHost(ctx context.Context, info host.Info, op *control.RestartOperation, configActivated bool) error {
	if s.VerifyHost != nil {
		bootID, activeRev, err := s.VerifyHost(ctx, info, op.PriorBootID, op.TargetConfigRevision)
		if err != nil {
			return err
		}
		op.NewBootID = bootID
		op.ActiveConfigRevision = activeRev
		if op.PriorBootID != "" && bootID == op.PriorBootID {
			return fmt.Errorf("host bootId did not change after restart")
		}
		if configActivated && op.TargetConfigRevision != "" && activeRev != op.TargetConfigRevision {
			return fmt.Errorf("active config revision %q did not match target %q", activeRev, op.TargetConfigRevision)
		}
		return nil
	}
	if info.HealthURL == "" {
		return nil
	}
	bootID, activeRev, err := host.ProbeHealthMeta(ctx, nil, info.HealthURL)
	if err != nil {
		return err
	}
	if err := host.ProbeReady(ctx, nil, info.HealthURL); err != nil {
		return err
	}
	op.NewBootID = bootID
	op.ActiveConfigRevision = activeRev
	if op.PriorBootID != "" && bootID != "" && bootID == op.PriorBootID {
		return fmt.Errorf("host bootId did not change after restart")
	}
	if configActivated && op.TargetConfigRevision != "" && activeRev != "" && activeRev != op.TargetConfigRevision {
		return fmt.Errorf("active config revision %q did not match target %q", activeRev, op.TargetConfigRevision)
	}
	return nil
}
