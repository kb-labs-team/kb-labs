package supervisor

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/control"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
)

func newUpdateOperationID() (string, error) {
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return "upd_" + hex.EncodeToString(raw), nil
}

func isActiveUpdatePhase(phase string) bool {
	return phase == "staging" || phase == "restarting" || phase == "verifying"
}

func (s *Supervisor) persistUpdateOperation(op control.UpdateOperation) error {
	opCopy := op
	opsDir := s.State.OperationsDir()
	if err := os.MkdirAll(opsDir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(opCopy, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := host.WriteRecordFile(filepath.Join(opsDir, opCopy.OperationID+".json"), data); err != nil {
		return err
	}
	if err := host.WriteRecordFile(filepath.Join(opsDir, "latest.json"), data); err != nil {
		return err
	}
	s.updateOp = &opCopy
	return nil
}

func (s *Supervisor) readUpdateOperationFromDisk(id string) (control.UpdateOperation, bool, error) {
	target := filepath.Join(s.State.OperationsDir(), id+".json")
	if id == "" {
		target = filepath.Join(s.State.OperationsDir(), "latest.json")
	}
	data, err := os.ReadFile(target)
	if errors.Is(err, os.ErrNotExist) {
		return control.UpdateOperation{}, false, nil
	}
	if err != nil {
		return control.UpdateOperation{}, false, err
	}
	var op control.UpdateOperation
	if err := json.Unmarshal(data, &op); err != nil || op.OperationID == "" {
		return control.UpdateOperation{}, false, nil
	}
	return op, true, nil
}

func (s *Supervisor) reconcileUpdateOpLocked() error {
	if s.updateOp != nil {
		return nil
	}
	latest, ok, err := s.readUpdateOperationFromDisk("")
	if err != nil {
		return err
	}
	if ok {
		s.updateOp = &latest
	}
	return nil
}

// reconcileAbandonedStagingLocked marks a persisted "staging" operation as failed
// when no in-process staging goroutine is running and the OS operation lock is free.
// Pass lockHeld=true when the caller already holds the exclusive operation lock.
func (s *Supervisor) reconcileAbandonedStagingLocked(lockHeld bool) error {
	if s.updateOp == nil || s.updateOp.Phase != "staging" || s.updateInFlight {
		return nil
	}
	if !lockHeld {
		release, err := s.State.AcquireOperation("reconcile-staging")
		if err != nil {
			// Another live process currently owns the operation lock.
			return nil
		}
		release()
	}
	now := time.Now().UTC()
	op := *s.updateOp
	op.Phase = "failed"
	op.FailureCode = "KB_UPDATE_APPLY_FAILED"
	op.FailureReason = "Previous update staging was interrupted before completion."
	op.NextCommand = contracts.ShellCommand("kb-create", "status", "--platform-root", s.PlatformRoot)
	op.UpdatedAt = now
	op.FinishedAt = &now
	return s.persistUpdateOperation(op)
}

func (s *Supervisor) getUpdateOperation(_ context.Context, id string) (control.UpdateOperation, bool, error) {
	clean := strings.TrimSpace(id)
	if clean == "" || strings.ContainsAny(clean, `/\`) {
		return control.UpdateOperation{}, false, nil
	}
	s.mu.Lock()
	_ = s.reconcileUpdateOpLocked()
	if s.updateOp != nil && s.updateOp.OperationID == clean {
		_ = s.reconcileAbandonedStagingLocked(false)
		opCopy := *s.updateOp
		s.mu.Unlock()
		return opCopy, true, nil
	}
	s.mu.Unlock()
	return s.readUpdateOperationFromDisk(clean)
}

func (s *Supervisor) LastUpdateOperation() *control.UpdateOperation {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.reconcileUpdateOpLocked()
	_ = s.reconcileAbandonedStagingLocked(false)
	if s.updateOp == nil {
		return nil
	}
	cp := *s.updateOp
	return &cp
}

func (s *Supervisor) checkDurableConflictLocked(req control.ApplyUpdateRequest) (*control.UpdateOperation, error) {
	if s.updateOp == nil {
		return nil, nil
	}
	existing := *s.updateOp
	if !isActiveUpdatePhase(existing.Phase) && existing.Phase != "pendingRestart" {
		return nil, nil
	}
	sameIdempotency := req.IdempotencyKey != "" && existing.IdempotencyKey == req.IdempotencyKey
	if sameIdempotency {
		return &existing, nil
	}
	if existing.Phase == "pendingRestart" {
		return nil, contracts.NewDiag(
			"KB_UPDATE_CONFLICT",
			fmt.Sprintf("Update to %s is already staged and pending restart (%s).", existing.TargetVersion, existing.OperationID),
			"Restart the host to complete the pending update before starting another.",
			nil,
		)
	}
	return nil, contracts.NewDiag(
		"KB_UPDATE_CONFLICT",
		fmt.Sprintf("Another platform update (%s) is already in progress.", existing.OperationID),
		"Wait for the active update to complete.",
		nil,
	)
}

// applyUpdate queues a durable async update execution on the supervisor's
// detached lifecycleCtx (ADR-0073). The real installer executor acquires the
// shared OS operation lock inside its own process so CLI and Studio operations
// serialize cleanly without deadlocking against each other.
func (s *Supervisor) applyUpdate(_ context.Context, req control.ApplyUpdateRequest) (control.ApplyUpdateResponse, error) {
	targetVersion := strings.TrimSpace(req.TargetVersion)
	channel := strings.TrimSpace(req.Channel)
	catalogDigest := strings.TrimSpace(req.CatalogDigest)
	if targetVersion == "" || channel == "" || catalogDigest == "" {
		return control.ApplyUpdateResponse{}, contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "targetVersion, channel, and catalogDigest are required.", "Preview the update before applying.", nil)
	}

	probeRelease, lockErr := s.State.AcquireOperation("update-preflight")
	if lockErr != nil {
		var typed *diag.Diag
		if errors.As(lockErr, &typed) {
			return control.ApplyUpdateResponse{}, contracts.NewDiag("KB_UPDATE_CONFLICT", typed.Message, typed.Hint, lockErr)
		}
		return control.ApplyUpdateResponse{}, contracts.NewDiag("KB_UPDATE_CONFLICT", "Another platform lifecycle operation is already in progress.", "Wait for the active operation to complete.", lockErr)
	}

	s.mu.Lock()
	if err := s.reconcileUpdateOpLocked(); err != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{}, err
	}
	if err := s.reconcileAbandonedStagingLocked(true); err != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{}, err
	}
	if dedup, conflict := s.checkDurableConflictLocked(req); conflict != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{}, conflict
	} else if dedup != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{
			OK:           true,
			Protocol:     control.ProtocolVersion,
			Deduplicated: true,
			Operation:    *dedup,
		}, nil
	}

	opID, idErr := newUpdateOperationID()
	if idErr != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{}, idErr
	}
	currentPlatformVersion := ""
	if activeReceipt, rErr := receipt.Read(s.PlatformRoot); rErr == nil {
		currentPlatformVersion = strings.TrimSpace(activeReceipt.Plan.ServiceGraph.PlatformVersion)
	}
	now := time.Now().UTC()
	op := control.UpdateOperation{
		OperationID:        opID,
		Phase:              "staging",
		TargetVersion:      targetVersion,
		Channel:            channel,
		CatalogDigest:      catalogDigest,
		InstalledVersion:   currentPlatformVersion,
		RunningVersion:     currentPlatformVersion,
		IdempotencyKey:     strings.TrimSpace(req.IdempotencyKey),
		CoordinatedPlugins: append([]control.CoordinatedPlugin(nil), req.CoordinatedPlugins...),
		PausedPlugins:      append([]string(nil), req.PauseIncompatiblePlugins...),
		RequestedBy:        strings.TrimSpace(req.RequestedBy),
		StartedAt:          now,
		UpdatedAt:          now,
	}
	if err := s.persistUpdateOperation(op); err != nil {
		s.mu.Unlock()
		probeRelease()
		return control.ApplyUpdateResponse{}, err
	}
	lifecycleCtx := s.async.lifecycleCtx
	if lifecycleCtx == nil {
		lifecycleCtx = context.Background()
	}
	s.updateInFlight = true
	s.mu.Unlock()

	probeRelease()
	go s.runAsyncUpdate(lifecycleCtx, req, op)

	return control.ApplyUpdateResponse{
		OK:           true,
		Protocol:     control.ProtocolVersion,
		Deduplicated: false,
		Operation:    op,
	}, nil
}

func (s *Supervisor) persistUpdatePhase(op control.UpdateOperation) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.persistUpdateOperation(op)
}

func (s *Supervisor) runAsyncUpdate(ctx context.Context, req control.ApplyUpdateRequest, op control.UpdateOperation) {
	defer func() {
		s.mu.Lock()
		s.updateInFlight = false
		s.mu.Unlock()
	}()
	if s.RunUpdate == nil {
		now := time.Now().UTC()
		op.Phase = "blocked"
		op.FailureCode = "KB_UPDATE_APPLY_FAILED"
		op.FailureReason = "Supervisor update executor is not configured for this launcher build."
		op.NextCommand = contracts.ShellCommand("kb-create", "update", "--platform-version", req.TargetVersion)
		op.UpdatedAt = now
		op.FinishedAt = &now
		if pErr := s.persistUpdatePhase(op); pErr != nil && s.Log != nil {
			fmt.Fprintf(s.Log, "supervisor: failed to persist blocked state for %s: %v\n", op.OperationID, pErr)
		}
		return
	}

	installedVersion, err := s.RunUpdate(ctx, req)
	now := time.Now().UTC()
	if err != nil {
		op.Phase = "failed"
		var typed *diag.Diag
		if errors.As(err, &typed) {
			op.FailureCode = typed.Code
			op.FailureReason = typed.Message
			op.NextCommand = typed.Hint
		} else {
			op.FailureCode = "KB_UPDATE_APPLY_FAILED"
			op.FailureReason = host.SanitizeRestartFailure(err, nil)
			op.NextCommand = contracts.ShellCommand("kb-create", "update", "--platform-version", req.TargetVersion)
		}
		op.UpdatedAt = now
		op.FinishedAt = &now
		if pErr := s.persistUpdatePhase(op); pErr != nil && s.Log != nil {
			fmt.Fprintf(s.Log, "supervisor: failed to persist failed state for %s: %v\n", op.OperationID, pErr)
		}
		return
	}

	if strings.TrimSpace(installedVersion) == "" {
		op.Phase = "failed"
		op.FailureCode = "KB_UPDATE_VERIFY_FAILED"
		op.FailureReason = "Update completed without reporting an installed version."
		op.NextCommand = contracts.ShellCommand("kb-create", "status", "--platform-root", s.PlatformRoot)
		op.UpdatedAt = now
		op.FinishedAt = &now
		if pErr := s.persistUpdatePhase(op); pErr != nil && s.Log != nil {
			fmt.Fprintf(s.Log, "supervisor: failed to persist verify failure for %s: %v\n", op.OperationID, pErr)
		}
		return
	}

	op.Phase = "pendingRestart"
	op.InstalledVersion = strings.TrimSpace(installedVersion)
	op.UpdatedAt = now
	if pErr := s.persistUpdatePhase(op); pErr != nil && s.Log != nil {
		fmt.Fprintf(s.Log, "supervisor: failed to persist pendingRestart state for %s: %v\n", op.OperationID, pErr)
	}
}

// syncUpdateOperationFromRestart mirrors restart outcome (succeeded / rolledBack / failed)
// onto the latest pending update operation. Missing runningVersion evidence NEVER
// manufactures success (ADR-0073 §2).
func (s *Supervisor) syncUpdateOperationFromRestart(status, failureReason, runningVersion string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.syncUpdateOperationFromRestartLocked("", status, failureReason, runningVersion)
}

func (s *Supervisor) syncUpdateOperationFromRestartLocked(expectedUpdateOpID, status, failureReason, runningVersion string) error {
	if err := s.reconcileUpdateOpLocked(); err != nil || s.updateOp == nil {
		return err
	}
	if expectedUpdateOpID != "" && s.updateOp.OperationID != expectedUpdateOpID {
		return nil
	}
	if s.updateOp.Phase != "pendingRestart" && s.updateOp.Phase != "restarting" && s.updateOp.Phase != "verifying" {
		return nil
	}
	now := time.Now().UTC()
	op := *s.updateOp
	switch status {
	case "succeeded":
		if op.TargetVersion != "" && (runningVersion == "" || runningVersion != op.TargetVersion) {
			op.Phase = "failed"
			op.FailureCode = "KB_UPDATE_VERIFY_FAILED"
			if runningVersion == "" {
				op.FailureReason = fmt.Sprintf("Restart finished without reporting running version (expected %s).", op.TargetVersion)
			} else {
				op.FailureReason = fmt.Sprintf("Expected running version %s after restart, observed %s.", op.TargetVersion, runningVersion)
			}
		} else {
			op.Phase = "succeeded"
			op.RunningVersion = runningVersion
		}
	case "rolled-back":
		if strings.TrimSpace(runningVersion) == "" {
			op.Phase = "failed"
			op.FailureCode = "KB_UPDATE_VERIFY_FAILED"
			op.FailureReason = "Rollback completed without verifying restored running version."
		} else {
			op.Phase = "rolledBack"
			op.FailureReason = failureReason
			op.RunningVersion = runningVersion
		}
	case "failed":
		op.Phase = "failed"
		op.FailureReason = failureReason
		if runningVersion != "" {
			op.RunningVersion = runningVersion
		}
	default:
		return nil
	}
	op.UpdatedAt = now
	op.FinishedAt = &now
	if err := s.persistUpdateOperation(op); err != nil {
		if s.Log != nil {
			fmt.Fprintf(s.Log, "supervisor: failed to persist update outcome for %s: %v\n", op.OperationID, err)
		}
		return err
	}
	return nil
}
