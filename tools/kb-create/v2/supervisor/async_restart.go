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
	drainToken    string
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
	reqUpdateOpID := strings.TrimSpace(req.UpdateOperationID)
	s.mu.Lock()
	if s.async.operation != nil && isActiveRestartStatus(s.async.operation.Status) {
		existing := *s.async.operation
		s.mu.Unlock()
		if existing.UpdateOperationID != reqUpdateOpID {
			return control.PrepareRestartResponse{}, contracts.NewDiag(
				"KB_UPDATE_CONFLICT",
				fmt.Sprintf("Another restart operation (%s) is already active.", existing.OperationID),
				"Refresh Administration → Updates and wait for the active restart to finish.",
				nil,
			)
		}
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
		existing := *s.async.operation
		release()
		if existing.UpdateOperationID != reqUpdateOpID {
			return control.PrepareRestartResponse{}, contracts.NewDiag(
				"KB_UPDATE_CONFLICT",
				fmt.Sprintf("Another restart operation (%s) is already active.", existing.OperationID),
				"Refresh Administration → Updates and wait for the active restart to finish.",
				nil,
			)
		}
		return control.PrepareRestartResponse{
			OK:           true,
			Protocol:     control.ProtocolVersion,
			Deduplicated: true,
			Operation:    existing,
		}, nil
	}

	var drainToken string
	if !req.Interrupt {
		if s.QueryActiveWork != nil {
			items, queryErr := s.QueryActiveWork(ctx)
			if queryErr != nil {
				release()
				return control.PrepareRestartResponse{}, queryErr
			}
			if len(items) > 0 {
				release()
				interruptCommand := contracts.ShellCommand("kb-create", "restart", "--platform-root", s.PlatformRoot, "--interrupt")
				failure, buildErr := host.HostActiveWork(items, interruptCommand)
				if buildErr != nil {
					return control.PrepareRestartResponse{}, buildErr
				}
				return control.PrepareRestartResponse{}, failure
			}
		} else if process, ok := s.Runner.(*host.ProcessRunner); ok && !childExited(process) {
			token, tokenErr := host.NewDrainToken()
			if tokenErr != nil {
				release()
				return control.PrepareRestartResponse{}, tokenErr
			}
			if drainErr := process.Drain(ctx, token); drainErr != nil {
				release()
				return control.PrepareRestartResponse{}, drainErr
			}
			drainToken = token
			items, queryErr := process.QueryActiveWork(ctx)
			if queryErr != nil {
				undrainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = process.Undrain(undrainCtx, drainToken)
				cancel()
				release()
				return control.PrepareRestartResponse{}, queryErr
			}
			if len(items) > 0 {
				undrainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = process.Undrain(undrainCtx, drainToken)
				cancel()
				release()
				interruptCommand := contracts.ShellCommand("kb-create", "restart", "--platform-root", s.PlatformRoot, "--interrupt")
				failure, buildErr := host.HostActiveWork(items, interruptCommand)
				if buildErr != nil {
					return control.PrepareRestartResponse{}, buildErr
				}
				return control.PrepareRestartResponse{}, failure
			}
		}
	}

	releaseWithUndrain := func() {
		if drainToken != "" {
			if process, ok := s.Runner.(*host.ProcessRunner); ok {
				undrainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				_ = process.Undrain(undrainCtx, drainToken)
				cancel()
			}
			drainToken = ""
		}
		release()
	}

	_ = s.reconcileUpdateOpLocked()
	_ = s.reconcileAbandonedStagingLocked(true)
	if s.updateOp != nil && s.updateOp.Phase == "staging" && s.updateInFlight {
		releaseWithUndrain()
		return control.PrepareRestartResponse{}, contracts.NewDiag(
			"KB_UPDATE_CONFLICT",
			fmt.Sprintf("Cannot restart while platform update %s is staging.", s.updateOp.OperationID),
			"Wait for staging to finish before restarting.",
			nil,
		)
	}
	boundUpdateOpID := ""
	targetVersion := strings.TrimSpace(req.TargetVersion)
	if reqUpdateOpID != "" {
		if s.updateOp == nil || s.updateOp.OperationID != reqUpdateOpID || s.updateOp.Phase != "pendingRestart" {
			releaseWithUndrain()
			return control.PrepareRestartResponse{}, contracts.NewDiag(
				"KB_UPDATE_CONFLICT",
				fmt.Sprintf("Update operation %s is no longer pending restart.", reqUpdateOpID),
				"Refresh Administration → Updates to view the current update state.",
				nil,
			)
		}
		boundUpdateOpID = s.updateOp.OperationID
		if targetVersion == "" {
			if strings.TrimSpace(s.updateOp.InstalledVersion) != "" {
				targetVersion = strings.TrimSpace(s.updateOp.InstalledVersion)
			} else {
				targetVersion = strings.TrimSpace(s.updateOp.TargetVersion)
			}
		}
	} else if s.updateOp != nil && s.updateOp.Phase == "pendingRestart" {
		releaseWithUndrain()
		return control.PrepareRestartResponse{}, contracts.NewDiag(
			"KB_UPDATE_CONFLICT",
			fmt.Sprintf("Platform update %s is pending restart and must be bound by updateOperationId.", s.updateOp.OperationID),
			"Refresh Administration → Updates and restart the pending update operation.",
			nil,
		)
	}

	opID, err := newOperationID()
	if err != nil {
		releaseWithUndrain()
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
		TargetVersion:        targetVersion,
		UpdateOperationID:    boundUpdateOpID,
		RequestedBy:          strings.TrimSpace(req.RequestedBy),
		StartedAt:            now,
		UpdatedAt:            now,
	}
	if err := s.persistRestartOperation(op); err != nil {
		releaseWithUndrain()
		return control.PrepareRestartResponse{}, err
	}
	s.async.releaseLock = release
	s.async.drainToken = drainToken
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
	if s.async.drainToken != "" {
		if process, ok := s.Runner.(*host.ProcessRunner); ok {
			undrainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = process.Undrain(undrainCtx, s.async.drainToken)
			cancel()
		}
		s.async.drainToken = ""
	}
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
	drainToken := s.async.drainToken
	s.async.releaseLock = nil
	s.async.drainToken = ""
	lifecycleCtx := s.async.lifecycleCtx
	if lifecycleCtx == nil {
		lifecycleCtx = context.Background()
	}
	go s.runAsyncRestart(lifecycleCtx, op, drainToken, release)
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
	s.syncUpdateOperationFromRestartLocked(op.UpdateOperationID, status, failureReason, op.RunningVersion)
	_ = s.persistRestartOperation(op)
	s.async.inFlightPhase = false
	s.mu.Unlock()
}

func (s *Supervisor) runAsyncRestart(ctx context.Context, op control.RestartOperation, drainToken string, release func()) {
	if release != nil {
		defer release()
	}

	undrainIfLeased := func() {
		if drainToken == "" {
			return
		}
		s.mu.Lock()
		runner := s.Runner
		s.mu.Unlock()
		if process, ok := runner.(*host.ProcessRunner); ok {
			undrainCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = process.Undrain(undrainCtx, drainToken)
			cancel()
		}
		drainToken = ""
	}

	// Re-check active work immediately before stopping the host (S-426.1 / S-468.7).
	if !op.Interrupt {
		s.mu.Lock()
		hasHook := s.QueryActiveWork != nil
		runner := s.Runner
		items, queryErr := s.queryActiveWork(ctx)
		s.mu.Unlock()
		if !hasHook {
			if process, ok := runner.(*host.ProcessRunner); ok && !childExited(process) && drainToken == "" {
				token, tokenErr := host.NewDrainToken()
				if tokenErr != nil {
					s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(tokenErr, nil), false)
					return
				}
				if drainErr := process.Drain(ctx, token); drainErr != nil {
					s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(drainErr, nil), false)
					return
				}
				drainToken = token
				items, queryErr = process.QueryActiveWork(ctx)
			}
		}
		if queryErr != nil {
			undrainIfLeased()
			s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(queryErr, nil), false)
			return
		}
		if len(items) > 0 {
			undrainIfLeased()
			s.finishRestartOperation(op, "failed", "Active work started before restart stopped the host.", false)
			return
		}
	}

	activation, actErr := host.ActivateStagedConfig(s.PlatformRoot)
	if actErr != nil {
		undrainIfLeased()
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(actErr, nil), false)
		return
	}
	if activation.Activated && op.TargetConfigRevision == "" {
		op.TargetConfigRevision = activation.TargetRevision
	}

	firstStop := true
	shutdownRefusedWithoutSignal := false
	startTarget := func(targetCtx context.Context) (host.Info, host.Runner, error) {
		if s.RestartHost != nil {
			firstStop = false
			return s.RestartHost(targetCtx)
		}
		s.mu.Lock()
		previous := s.Runner
		s.mu.Unlock()
		process, ok := previous.(*host.ProcessRunner)
		if !ok {
			return host.Info{}, nil, fmt.Errorf("async restart requires the platform process runner")
		}
		useLease := firstStop && !op.Interrupt && drainToken != ""
		firstStop = false
		if useLease {
			_, stopErr := process.GracefulShutdownWithLease(targetCtx, drainToken)
			drainToken = ""
			if stopErr != nil {
				shutdownRefusedWithoutSignal = true
				return host.Info{}, nil, stopErr
			}
		} else {
			if _, stopErr := process.Stop(targetCtx); stopErr != nil {
				return host.Info{}, nil, stopErr
			}
		}
		nextRunner, runnerErr := host.NewRunner(s.PlatformRoot)
		if runnerErr != nil {
			return host.Info{}, nil, runnerErr
		}
		if prepErr := s.prepareHostStart(nextRunner); prepErr != nil {
			return host.Info{}, nil, prepErr
		}
		if op.TargetVersion != "" {
			nextRunner.DeferHealthyRecord = true
		}
		info, startErr := nextRunner.Start(targetCtx)
		if startErr != nil {
			return info, nextRunner, startErr
		}
		return info, nextRunner, nil
	}

	info, nextRunner, startErr := startTarget(ctx)
	if shutdownRefusedWithoutSignal && startErr != nil {
		// The live host was never signaled because /v1/shutdown did not return 200 OK.
		if activation.Activated {
			_ = host.RestoreLastKnownGoodConfig(s.PlatformRoot, activation)
		}
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(startErr, nil), false)
		return
	}
	if startErr == nil {
		op.Status = "verifying"
		op.UpdatedAt = time.Now().UTC()
		s.mu.Lock()
		_ = s.persistRestartOperation(op)
		s.mu.Unlock()
		startErr = s.verifyRestartedHost(ctx, info, &op, activation.Activated)
	}

	if startErr == nil {
		if op.TargetVersion != "" {
			if pr, ok := nextRunner.(*host.ProcessRunner); ok {
				if confirmErr := pr.ConfirmHealthy(); confirmErr != nil && s.Log != nil {
					fmt.Fprintf(s.Log, "supervisor: failed to promote healthy version root: %v\n", confirmErr)
				}
			}
		}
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
	needPlatformRollback := op.TargetVersion != "" && s.RollbackPlatform != nil
	if !activation.Activated && !needPlatformRollback {
		s.finishRestartOperation(op, "failed", sanitizedReason, false)
		return
	}
	if op.TargetVersion != "" && !needPlatformRollback {
		// Staged config was activated alongside a platform update, but no platform
		// rollback executor is configured: refuse to claim recovery.
		s.finishRestartOperation(op, "failed", sanitizedReason, false)
		return
	}

	if nextRunner != nil {
		_, _ = nextRunner.Stop(context.Background())
	}

	// Roll back BOTH platform and staged config whenever both were part of this restart (P0-A).
	restoredVersion := ""
	if needPlatformRollback {
		var rbErr error
		restoredVersion, rbErr = s.RollbackPlatform(ctx, op)
		if rbErr != nil {
			combined := errors.Join(startErr, fmt.Errorf("platform rollback failed: %w", rbErr))
			s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
			return
		}
		restoredVersion = strings.TrimSpace(restoredVersion)
		if restoredVersion == "" {
			combined := errors.Join(startErr, errors.New("platform rollback did not report restored version"))
			s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
			return
		}
	}
	if activation.Activated {
		if restoreErr := host.RestoreLastKnownGoodConfig(s.PlatformRoot, activation); restoreErr != nil {
			combined := errors.Join(startErr, fmt.Errorf("rollback restore failed: %w", restoreErr))
			s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
			return
		}
	}

	restoredInfo, restoredRunner, restoredErr := startTarget(ctx)
	if restoredErr != nil {
		combined := errors.Join(startErr, fmt.Errorf("rollback restart failed: %w", restoredErr))
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
		return
	}

	rollbackPriorBoot := op.NewBootID
	if rollbackPriorBoot == "" {
		rollbackPriorBoot = op.PriorBootID
	}
	verifyOp := control.RestartOperation{
		OperationID:          op.OperationID,
		PriorBootID:          rollbackPriorBoot,
		TargetConfigRevision: activation.PreviousRevision,
		TargetVersion:        restoredVersion,
	}
	if verifyErr := s.verifyRestartedHost(ctx, restoredInfo, &verifyOp, activation.Activated); verifyErr != nil {
		if restoredRunner != nil {
			_, _ = restoredRunner.Stop(context.Background())
		}
		combined := errors.Join(startErr, fmt.Errorf("rollback verification failed: %w", verifyErr))
		op.RunningVersion = verifyOp.RunningVersion
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
		return
	}
	if op.PriorBootID != "" && verifyOp.NewBootID == op.PriorBootID {
		if restoredRunner != nil {
			_, _ = restoredRunner.Stop(context.Background())
		}
		combined := errors.Join(startErr, errors.New("rollback verification failed: restored bootId matched original bootId"))
		op.RunningVersion = verifyOp.RunningVersion
		s.finishRestartOperation(op, "failed", host.SanitizeRestartFailure(combined, nil), false)
		return
	}
	if needPlatformRollback {
		if pr, ok := restoredRunner.(*host.ProcessRunner); ok {
			if confirmErr := pr.ConfirmHealthy(); confirmErr != nil && s.Log != nil {
				fmt.Fprintf(s.Log, "supervisor: failed to promote restored healthy version root: %v\n", confirmErr)
			}
		}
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
	if verifyOp.NewBootID != "" {
		op.NewBootID = verifyOp.NewBootID
	}
	if verifyOp.ActiveConfigRevision != "" {
		op.ActiveConfigRevision = verifyOp.ActiveConfigRevision
	} else if activation.Activated && op.TargetVersion == "" {
		op.ActiveConfigRevision = activation.PreviousRevision
	}
	if needPlatformRollback {
		op.RunningVersion = verifyOp.RunningVersion
	}
	s.finishRestartOperation(op, "rolled-back", sanitizedReason, true)
}

func (s *Supervisor) verifyRestartedHost(ctx context.Context, info host.Info, op *control.RestartOperation, configActivated bool) error {
	if s.VerifyHostFull != nil {
		details, err := s.VerifyHostFull(ctx, info, op.PriorBootID, op.TargetConfigRevision, op.TargetVersion)
		if err != nil {
			return err
		}
		op.NewBootID = details.BootID
		op.ActiveConfigRevision = details.ActiveConfigRevision
		op.RunningVersion = details.RunningVersion
		if op.TargetVersion != "" && strings.TrimSpace(details.BootID) == "" {
			return fmt.Errorf("host verification did not observe bootId")
		}
		if op.PriorBootID != "" && (strings.TrimSpace(details.BootID) == "" || details.BootID == op.PriorBootID) {
			return fmt.Errorf("host bootId did not change after restart")
		}
		if configActivated && op.TargetConfigRevision != "" && details.ActiveConfigRevision != op.TargetConfigRevision {
			return fmt.Errorf("active config revision %q did not match target %q", details.ActiveConfigRevision, op.TargetConfigRevision)
		}
		if op.TargetVersion != "" && (details.RunningVersion == "" || details.RunningVersion != op.TargetVersion) {
			return fmt.Errorf("running version %q did not match target %q", details.RunningVersion, op.TargetVersion)
		}
		return nil
	}
	if s.VerifyHost != nil {
		bootID, activeRev, err := s.VerifyHost(ctx, info, op.PriorBootID, op.TargetConfigRevision)
		if err != nil {
			return err
		}
		op.NewBootID = bootID
		op.ActiveConfigRevision = activeRev
		if op.TargetVersion != "" && strings.TrimSpace(bootID) == "" {
			return fmt.Errorf("host verification did not observe bootId")
		}
		if op.PriorBootID != "" && (strings.TrimSpace(bootID) == "" || bootID == op.PriorBootID) {
			return fmt.Errorf("host bootId did not change after restart")
		}
		if configActivated && op.TargetConfigRevision != "" && activeRev != op.TargetConfigRevision {
			return fmt.Errorf("active config revision %q did not match target %q", activeRev, op.TargetConfigRevision)
		}
		if op.TargetVersion != "" && op.RunningVersion == "" {
			return fmt.Errorf("host verification did not observe running version for target %q", op.TargetVersion)
		}
		return nil
	}
	if info.HealthURL == "" {
		if op.TargetVersion != "" {
			return fmt.Errorf("cannot verify running version %q without a health endpoint", op.TargetVersion)
		}
		return nil
	}
	details, err := host.ProbeHealthDetails(ctx, nil, info.HealthURL)
	if err != nil {
		return err
	}
	if err := host.ProbeReady(ctx, nil, info.HealthURL); err != nil {
		return err
	}
	op.NewBootID = details.BootID
	op.ActiveConfigRevision = details.ActiveConfigRevision
	op.RunningVersion = details.RunningVersion
	if op.TargetVersion != "" && strings.TrimSpace(details.BootID) == "" {
		return fmt.Errorf("host verification did not observe bootId")
	}
	if op.PriorBootID != "" && (strings.TrimSpace(details.BootID) == "" || details.BootID == op.PriorBootID) {
		return fmt.Errorf("host bootId did not change after restart")
	}
	if configActivated && op.TargetConfigRevision != "" && details.ActiveConfigRevision != op.TargetConfigRevision {
		return fmt.Errorf("active config revision %q did not match target %q", details.ActiveConfigRevision, op.TargetConfigRevision)
	}
	if op.TargetVersion != "" && (details.RunningVersion == "" || details.RunningVersion != op.TargetVersion) {
		return fmt.Errorf("running version %q did not match target %q", details.RunningVersion, op.TargetVersion)
	}
	return nil
}
