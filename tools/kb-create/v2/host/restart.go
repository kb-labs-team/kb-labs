package host

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
)

type RestartStart func(context.Context, *ProcessRunner) (Info, error)
type RestartStop func(context.Context, *ProcessRunner) (StopResult, error)

type RestartOutcome struct {
	Stopped StopResult
	Info    Info
	Runner  *ProcessRunner
}

func RestartWithRecovery(ctx context.Context, root string, previous *ProcessRunner, start RestartStart) (RestartOutcome, error) {
	return RestartWithRecoveryUsingStop(ctx, root, previous, func(stopCtx context.Context, runner *ProcessRunner) (StopResult, error) {
		return runner.Stop(stopCtx)
	}, start)
}

func RestartWithRecoveryUsingStop(ctx context.Context, root string, previous *ProcessRunner, stop RestartStop, start RestartStart) (RestartOutcome, error) {
	stopped, err := stop(ctx, previous)
	if err != nil {
		return RestartOutcome{}, err
	}
	active, err := NewRunner(root)
	if err != nil {
		return RestartOutcome{}, recoveryFailure(root, root, "load target host", "", "", err, nil, "", false)
	}
	info, err := start(ctx, active)
	if err == nil {
		layout, layoutErr := versionroot.ForPlatformPath(root)
		if layoutErr != nil {
			return RestartOutcome{Stopped: stopped, Info: info, Runner: active}, layoutErr
		}
		installed, readErr := receipt.Read(layout.PlatformRoot())
		if readErr != nil {
			// Fail safe: never prune snapshots when the active receipt cannot be read.
			return RestartOutcome{Stopped: stopped, Info: info, Runner: active}, nil
		}
		var protected []string
		if installed.SnapshotID != "" {
			protected = append(protected, installed.SnapshotID)
		}
		updateMeta, metaErr := layout.UpdateMetadata()
		if metaErr != nil && !errors.Is(metaErr, os.ErrNotExist) {
			// Fail safe: skip destructive pruning when update recovery metadata is unreadable.
			return RestartOutcome{Stopped: stopped, Info: info, Runner: active}, nil
		}
		if metaErr == nil && updateMeta.SnapshotID != "" {
			protected = append(protected, updateMeta.SnapshotID)
		}
		if pruneErr := receipt.PruneSnapshotsProtecting(layout.SnapshotsDir(), contracts.SnapshotRetention(), protected...); pruneErr != nil {
			return RestartOutcome{Stopped: stopped, Info: info, Runner: active}, contracts.NewDiag(contracts.CodeOperationFailed,
				"the new version is healthy but recovery snapshot retention could not be completed.",
				"Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", root)+"` to inspect disk permissions, then retry restart.", pruneErr)
		}
		return RestartOutcome{Stopped: stopped, Info: info, Runner: active}, nil
	}
	attemptedVersion := active.Identity.PlatformVersion
	layout, layoutErr := versionroot.ForPlatformPath(root)
	if layoutErr != nil {
		return RestartOutcome{}, recoveryFailure(root, active.TreeRoot, "resolve version layout", "", "", layoutErr, err, attemptedVersion, false)
	}
	metadata, metadataErr := layout.UpdateMetadata()
	failedRoot, restoreErr := layout.RestorePrevious()
	if restoreErr != nil {
		return RestartOutcome{}, recoveryFailure(root, active.TreeRoot, "restore last healthy root", "", metadata.SnapshotID, restoreErr, err, attemptedVersion, false)
	}
	restored, runnerErr := NewRunner(root)
	if runnerErr != nil {
		return RestartOutcome{}, recoveryFailure(root, active.TreeRoot, "load restored host", failedRoot, metadata.SnapshotID, runnerErr, err, attemptedVersion, false)
	}
	restoredInfo, startErr := start(ctx, restored)
	if startErr != nil {
		return RestartOutcome{}, recoveryFailure(root, active.TreeRoot, "start restored host", failedRoot, metadata.SnapshotID, startErr, err, attemptedVersion, false)
	}
	if metadataErr != nil {
		return RestartOutcome{Stopped: stopped, Info: restoredInfo, Runner: restored}, recoveryFailure(root, active.TreeRoot, "read update recovery metadata", failedRoot, "", metadataErr, err, attemptedVersion, true)
	}
	message := fmt.Sprintf("The installed version %s failed to start (%s); the last healthy version %s was restored and started.", attemptedVersion, err.Error(), restored.Identity.PlatformVersion)
	if metadata.SnapshotID != "" {
		message = fmt.Sprintf("The installed version %s failed its restart health check (%s); snapshot %s was restored and the last healthy version %s was started.", attemptedVersion, err.Error(), metadata.SnapshotID, restored.Identity.PlatformVersion)
	}
	failure := contracts.NewDiag(contracts.CodeUpdateHostNotHealthy,
		message,
		"Run `"+contracts.ShellCommand("kb-create", "status", "--platform-root", root)+"` to confirm the restored version is healthy.", err)
	meta := map[string]any{
		"attemptedRoot":    filepath.Clean(active.TreeRoot),
		"attemptedVersion": attemptedVersion,
		"attemptedError":   err.Error(),
		"recoveryRoot":     filepath.Clean(failedRoot),
		"recoveryStage":    "restored-last-healthy",
		"version":          restored.Identity.PlatformVersion,
		"runningVersion":   restored.Identity.PlatformVersion,
		"snapshotId":       metadata.SnapshotID,
		"restoredHealthy":  true,
		"nextCommand":      contracts.ShellCommand("kb-create", "status", "--platform-root", root),
		"failureReason":    fmt.Sprintf("version %s failed to start: %s", attemptedVersion, err.Error()),
	}
	if metadata.LogPath != "" {
		meta["logPath"] = filepath.Join(layout.InstallRoot(), metadata.LogPath)
	}
	failure.Meta = meta
	return RestartOutcome{Stopped: stopped, Info: restoredInfo, Runner: restored}, failure
}

func recoveryFailure(root, attemptedRoot, stage, recoveryRoot, snapshotID string, cause, attemptedErr error, attemptedVersion string, restoredHealthy bool) *diag.Diag {
	next := contracts.ShellCommand("kb-create", "doctor", "--platform-root", root)
	message := "The installed version failed to start and automatic recovery could not restore and start the last healthy version."
	if restoredHealthy {
		message = "The last healthy version was restored and started, but restart recovery metadata could not be read."
		next = contracts.ShellCommand("kb-create", "status", "--platform-root", root)
	}
	reason := cause.Error()
	if attemptedVersion != "" && attemptedErr != nil {
		message = fmt.Sprintf("The installed version %s failed to start and automatic recovery could not restore and start the last healthy version.", attemptedVersion)
		if restoredHealthy {
			message = fmt.Sprintf("The installed version %s failed to start; the last healthy version was restored and started, but restart recovery metadata could not be read.", attemptedVersion)
		}
		reason = fmt.Sprintf("version %s failed to start (%s); recovery stage %s failed: %s", attemptedVersion, attemptedErr.Error(), stage, cause.Error())
	}
	failure := contracts.NewDiag(contracts.CodeUpdateHostNotHealthy, message,
		"Run `"+next+"` to inspect the installed and running versions.", cause)
	meta := map[string]any{
		"recoveryStage":   stage,
		"attemptedRoot":   attemptedRoot,
		"recoveryRoot":    recoveryRoot,
		"snapshotId":      snapshotID,
		"nextCommand":     next,
		"failureReason":   reason,
		"restoredHealthy": restoredHealthy,
	}
	if attemptedVersion != "" {
		meta["attemptedVersion"] = attemptedVersion
	}
	if attemptedErr != nil {
		meta["attemptedError"] = attemptedErr.Error()
	}
	failure.Meta = meta
	return failure
}
