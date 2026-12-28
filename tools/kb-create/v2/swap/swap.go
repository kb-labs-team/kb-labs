// Package swap runs an operation that replaces the installed platform (update,
// rollback, repair, uninstall) around the host process: it stops the host, lets
// the operation swap the installation, restarts the host from the new state and,
// when the host does not come back, restores the previous state and restarts
// that. It is the launcher half of "update without manual steps" (ADR-0045):
// the operator never stops or starts anything by hand, and a broken release
// leaves the previous one running.
package swap

import (
	"context"
	"errors"
	"fmt"
	"github.com/kb-labs/clikit/diag"

	"github.com/kb-labs/create/v2/contracts"
)

// Host is the supervised host as this package needs it. Both calls act on the
// installation as it is at the time of the call: Resume reads the receipt
// afresh, so after a swap it starts the new version and after a restore the
// old one.
type Host interface {
	// Halt stops the supervised host and reports whether it was running.
	Halt(ctx context.Context) (wasRunning bool, err error)
	// Resume starts the host under the supervisor and returns once it is healthy.
	Resume(ctx context.Context) error
}

// Operation is one swap of the installation.
type Operation struct {
	// Name appears in messages: "update", "rollback", "repair" or "uninstall".
	Name string
	// PreviousVersion is the platform version being replaced, for messages.
	PreviousVersion string
	// Change performs the swap while the host is stopped. It returns the
	// recovery point (the snapshot taken before the change), also when it
	// fails. A failing Change must already have restored the installation to
	// what it was (lifecycle.Mutate does).
	Change func(ctx context.Context, wasRunning bool) (recoveryPoint string, err error)
	// Restore puts the installation back to the recovery point. It is used
	// only when Change succeeded but the resulting host does not start.
	Restore func(ctx context.Context, recoveryPoint string) error
	// ResumePrevious restarts the version that was running before the swap.
	// When omitted, recovery starts the restored active version.
	ResumePrevious func(context.Context) error
	// KeepStopped leaves the host stopped after a successful Change
	// (uninstall: there is no host left to run).
	KeepStopped bool
	// KeepStoppedIf is evaluated after Change when its result determines whether
	// the host can safely resume (for example, a repair still needs user input).
	KeepStoppedIf func() bool
}

// Outcome describes a completed operation.
type Outcome struct {
	// WasRunning is true when the host ran before the operation.
	WasRunning bool
	// RecoveryPoint is the snapshot that can undo the operation.
	RecoveryPoint string
}

// Run executes op around the host. Every error is a *diag.Diag.
func Run(ctx context.Context, host Host, op Operation) (Outcome, error) {
	wasRunning, err := host.Halt(ctx)
	if err != nil {
		return Outcome{}, asDiag(err)
	}
	outcome := Outcome{WasRunning: wasRunning}
	// Undoing a half-done swap must not be cancelled by the interrupt that
	// stopped the operation: leaving the host down is the worse outcome.
	recovery := context.WithoutCancel(ctx)
	resumePrevious := op.ResumePrevious
	if resumePrevious == nil {
		resumePrevious = host.Resume
	}
	recoveryPoint, changeErr := op.Change(ctx, wasRunning)
	outcome.RecoveryPoint = recoveryPoint
	if changeErr != nil {
		cause := changeErr
		previousRestored := true
		if wasRunning {
			if resumeErr := resumePrevious(recovery); resumeErr != nil {
				previousRestored = false
				cause = errors.Join(changeErr, fmt.Errorf("restart the previous host: %w", resumeErr))
			}
		}
		message := fmt.Sprintf("The %s could not be applied; the previous version %s was restored.", op.Name, op.PreviousVersion)
		hint := "Inspect the local log and the diagnostic dossier, fix the reported cause and run the command again."
		if !previousRestored {
			message = fmt.Sprintf("The %s could not be applied and restarting the previous version %s also failed.", op.Name, op.PreviousVersion)
			hint = "Inspect the local log, diagnostic dossier, and run `kb-create doctor` to recover the installation."
		}
		failure := contracts.NewDiag(contracts.CodeUpdateApplyFailed, message, hint, cause)
		failure.Meta = map[string]any{"version": op.PreviousVersion}
		var marketplaceFailure *diag.Diag
		if previousRestored && errors.As(changeErr, &marketplaceFailure) && marketplaceFailure.Code == contracts.CodeMarketplaceInstallFailed {
			failure.Hint = marketplaceFailure.Hint
			failure.Reason = marketplaceFailure.Code + ": " + marketplaceFailure.Message
			if marketplaceFailure.Reason != "" {
				failure.Reason += ": " + marketplaceFailure.Reason
			}
			failure.Cause = failure.Reason
		}
		return outcome, failure
	}
	if op.KeepStopped || op.KeepStoppedIf != nil && op.KeepStoppedIf() || !wasRunning {
		return outcome, nil
	}
	resumeErr := host.Resume(ctx)
	if resumeErr == nil {
		return outcome, nil
	}
	// The new installation does not run. Undo the swap and bring the previous
	// version back, so the user is left with a working platform.
	if restoreErr := op.Restore(recovery, recoveryPoint); restoreErr != nil {
		return outcome, rollbackFailed(op, recoveryPoint, resumeErr, restoreErr)
	}
	if again := resumePrevious(recovery); again != nil {
		return outcome, rollbackFailed(op, recoveryPoint, resumeErr, fmt.Errorf("the restored version does not start either: %w", again))
	}
	failure := contracts.NewDiag(contracts.CodeUpdateHostNotHealthy,
		fmt.Sprintf("The host did not become healthy after the %s; the previous version %s was restored.", op.Name, op.PreviousVersion),
		"Read the host log in the install-root host-state directory reported by `kb-create doctor` and report the correlationId.", resumeErr)
	failure.Meta = map[string]any{"snapshot": recoveryPoint, "version": op.PreviousVersion}
	return outcome, failure
}

func rollbackFailed(op Operation, recoveryPoint string, cause, restoreErr error) *diag.Diag {
	failure := contracts.NewDiag(contracts.CodeRollbackFailed,
		fmt.Sprintf("The %s left the host down and the rollback did not succeed; the snapshot is at %s.", op.Name, recoveryPoint),
		"Restore the snapshot manually and report the correlationId.", errors.Join(cause, restoreErr))
	failure.Meta = map[string]any{"snapshot": recoveryPoint}
	return failure
}

func asDiag(err error) *diag.Diag {
	var typed *diag.Diag
	if errors.As(err, &typed) {
		return typed
	}
	return contracts.NewDiag("KB_RUNTIME_UNEXPECTED", "The launcher failed to process the request.", "Read the launcher log in the state directory.", err)
}
