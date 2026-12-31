package v2cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/lifecycle"
	"github.com/kb-labs/create/v2/logs"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/runtime"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/supervisor"
	"github.com/kb-labs/create/v2/swap"
	"github.com/kb-labs/create/v2/verify"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/spf13/cobra"
)

type recoveryCommandResult struct {
	OK                        bool           `json:"ok"`
	Operation                 string         `json:"operation"`
	Snapshot                  map[string]any `json:"snapshot"`
	HostRestarted             bool           `json:"hostRestarted"`
	LogPath                   string         `json:"logPath"`
	ProjectRegistrationNotice string         `json:"projectRegistrationNotice,omitempty"`
	PreservedEntries          []string       `json:"preservedEntries,omitempty"`
	ShimAction                string         `json:"shimAction,omitempty"`
	ShimOwner                 string         `json:"shimOwner,omitempty"`
}

type uninstallCommandInput struct {
	PlatformRoot, Registry, Executable string
	Yes, JSON                          bool
	Command                            *cobra.Command
	Artifacts                          runtime.ArtifactInstaller
	ArtifactRunner                     artifacts.Runner
}
type rollbackCommandInput struct {
	PlatformRoot, Registry, Executable, Snapshot string
	Yes, JSON                                    bool
	Command                                      *cobra.Command
	Artifacts                                    runtime.ArtifactInstaller
	ArtifactRunner                               artifacts.Runner
}
type recoveryRuntimeInput struct {
	Registry, Executable string
	Artifacts            runtime.ArtifactInstaller
	ArtifactRunner       artifacts.Runner
}

func executeUninstall(ctx context.Context, input uninstallCommandInput) (recoveryCommandResult, *diag.Diag) {
	root, resolveDiag := resolvePlatformRoot(input.PlatformRoot, input.Executable)
	if resolveDiag != nil {
		return recoveryCommandResult{}, resolveDiag
	}
	if root == "" {
		return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "--platform-root is required", "pass the V2 platform root that owns the active receipt", nil)
	}
	commandArgs := []string{"kb-create", "uninstall", "--platform-root", root}
	if input.Registry != "" {
		commandArgs = append(commandArgs, "--registry", input.Registry)
	}
	if input.JSON {
		commandArgs = append(commandArgs, "--json")
	}
	commandArgs = append(commandArgs, "--yes")
	hint := "rerun `" + contracts.ShellCommand(commandArgs...) + "`"
	if failure := confirmDestructive(input.Yes, "This will remove platform root "+root+", its installed services, active receipt, and saved snapshots. Project files are kept. Continue? [y/N] ",
		hint, input.Command); failure != nil {
		return recoveryCommandResult{}, failure
	}
	layout, layoutErr := versionroot.ForPlatformPath(root)
	if layoutErr == nil {
		layoutErr = layout.ValidateStructure()
	}
	if layoutErr != nil {
		if layout != (versionroot.Layout{}) && layout.HasOwnershipMarker() {
			preserved, preserveErr := layout.PreservedEntries()
			if preserveErr != nil {
				return recoveryCommandResult{}, unsupportedPlatformLayout(root, preserveErr)
			}
			if removeErr := layout.RemoveOwned(); removeErr != nil {
				return recoveryCommandResult{}, unsupportedPlatformLayout(root, removeErr)
			}
			return recoveryCommandResult{OK: true, Operation: "uninstall", HostRestarted: false, PreservedEntries: preserved}, nil
		}
		return recoveryCommandResult{}, unsupportedPlatformLayout(root, layoutErr)
	}
	platformRoot := layout.PlatformRoot()
	shimClassification := shim.Classification{Kind: shim.ClassificationAbsent}
	if input.Executable != "" {
		var classifyErr error
		shimClassification, classifyErr = shim.Classify(input.Executable, platformRoot)
		if classifyErr != nil {
			return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the kb command ownership could not be checked before uninstall", "inspect the launcher directory, then retry `"+contracts.ShellCommand("kb-create", "uninstall", "--platform-root", root, "--yes")+"`", classifyErr)
		}
	}
	shimOwner := shimClassification.Owner
	shimRemoval, removeShim := shimClassification.PrepareRemoval()
	active, err := receipt.Read(platformRoot)
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "active V2 receipt could not be read", "run apply first or restore a named V2 snapshot", err)
		return recoveryCommandResult{}, failure
	}
	if active.InstallationID == "" {
		return recoveryCommandResult{}, unsupportedPlatformLayout(root, fmt.Errorf("active receipt has no installation identity"))
	}
	if layoutErr := layout.Validate(); layoutErr != nil {
		return recoveryCommandResult{}, unsupportedPlatformLayout(root, layoutErr)
	}
	registry := gateway.Registry{OperationRoot: root}
	if _, err := registry.Read(); err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	state, err := host.StateForRoot(root)
	if err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	release, err := state.AcquireOperation("uninstall")
	if err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	defer release()
	preservedEntries, err := layout.PreservedEntries()
	if err != nil {
		return recoveryCommandResult{}, unsupportedPlatformLayout(root, err)
	}
	result, failure := runRecoveryMutation(ctx, recoveryRuntimeInput{Registry: input.Registry, Executable: input.Executable, Artifacts: input.Artifacts, ArtifactRunner: input.ArtifactRunner}, root, state, "uninstall", "", true, func(ctx context.Context, deps runtime.Dependencies) (contracts.Snapshot, error) {
		return runtime.Uninstall(root, deps)
	})
	if failure != nil {
		return recoveryCommandResult{}, failure
	}
	shimAction := "absent"
	if removeShim {
		if err := shimRemoval.Remove(input.Executable); err != nil {
			return recoveryCommandResult{}, contracts.NewDiag("KB_INSTALL_APPLY_FAILED", "installation was removed but the kb command shim could not be removed", "remove the stale kb link from the launcher directory after checking its target", err)
		}
		shimAction = "removed"
	} else if shimClassification.Kind == shim.ClassificationOtherInstallation {
		shimAction = "left"
	} else if shimClassification.Kind == shim.ClassificationForeign {
		shimAction = "left-foreign"
	}
	if err := registry.Writer(gateway.Uninstall).RemoveInstallation(active.InstallationID); err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	return recoveryCommandResult{OK: true, Operation: "uninstall", Snapshot: snapshotSummary(result.Snapshot), HostRestarted: false, LogPath: result.LogPath,
		ShimAction: shimAction, ShimOwner: shimOwner, PreservedEntries: preservedEntries}, nil
}

func executeRollback(ctx context.Context, input rollbackCommandInput) (recoveryCommandResult, *diag.Diag) {
	root, resolveDiag := resolvePlatformRoot(input.PlatformRoot, input.Executable)
	if resolveDiag != nil {
		return recoveryCommandResult{}, resolveDiag
	}
	if root == "" {
		return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "--platform-root is required", "pass the V2 platform root that owns the active receipt", nil)
	}
	layout, layoutErr := versionroot.ForPlatformPath(root)
	if layoutErr == nil {
		layoutErr = layout.ValidateFast()
	}
	if layoutErr != nil {
		return recoveryCommandResult{}, unsupportedPlatformLayout(root, layoutErr)
	}
	state, err := host.StateForRoot(root)
	if err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	platformRoot := layout.PlatformRoot()
	if _, err := (secrets.Store{PlatformRoot: platformRoot}).BootstrapCompleted(); err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	if running := refuseForeignHost(root); running != nil {
		return recoveryCommandResult{}, running
	}
	commandArgs := []string{"kb-create", "rollback", "--platform-root", root}
	if input.Snapshot != "" {
		commandArgs = append(commandArgs, "--snapshot", input.Snapshot)
	}
	if input.JSON {
		commandArgs = append(commandArgs, "--json")
	}
	commandArgs = append(commandArgs, "--yes")
	commandLine := "rerun `" + contracts.ShellCommand(commandArgs...) + "`"
	if failure := confirmDestructive(input.Yes, "This will replace platform root "+root+" and its active receipt with a saved snapshot. Continue? [y/N] ", commandLine, input.Command); failure != nil {
		return recoveryCommandResult{}, failure
	}
	release, err := state.AcquireOperation("rollback")
	if err != nil {
		return recoveryCommandResult{}, asDiag(err)
	}
	defer release()
	if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
		return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"the previous interrupted operation could not be recovered before rollback",
			"inspect state/installer-tx.json and rerun `kb-create rollback`", recoverErr)
	}
	active, err := receipt.Read(platformRoot)
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "active V2 receipt could not be read", "run apply first or restore a named V2 snapshot", err)
		return recoveryCommandResult{}, failure
	}
	target := input.Snapshot
	if target == "" {
		target = active.SnapshotID
		if target == "" {
			return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeUpdateNoSnapshot, "There is no snapshot to roll back to.", "Reinstall the previous version with \"kb-create apply\", or name a snapshot with --snapshot.", nil)
		}
	}
	result, failure := runVersionRollback(ctx, input, layout, state, active, target)
	if failure != nil {
		return recoveryCommandResult{}, failure
	}
	registrationNotice := ""
	if restored, readErr := receipt.Read(platformRoot); readErr == nil {
		registrationNotice, err = completedBootstrapProjectNotice(restored, restored.Plan.Request.ProjectRoot, false)
		if err != nil {
			return recoveryCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
				"the project registration state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "rollback", "--platform-root", root)+"`", err)
		}
	}
	return recoveryCommandResult{OK: true, Operation: "rollback", Snapshot: snapshotSummary(result.Snapshot), HostRestarted: result.WasRunning, LogPath: result.LogPath,
		ProjectRegistrationNotice: registrationNotice}, nil
}

func runVersionRollback(ctx context.Context, input rollbackCommandInput, layout versionroot.Layout, state host.State,
	outgoing contracts.InstallReceipt, target string) (recoveryMutationResult, *diag.Diag) {
	root, platformRoot := layout.InstallRoot(), layout.PlatformRoot()
	outgoingRoot, err := layout.Active()
	if err != nil {
		return recoveryMutationResult{}, unsupportedPlatformLayout(root, err)
	}
	correlationID := fmt.Sprintf("rollback-%d", time.Now().UTC().UnixNano())
	transcript, err := logs.New(layout.OperationLogsDir(), correlationID, nil)
	if err != nil {
		return recoveryMutationResult{}, contracts.NewDiag("KB_INSTALL_LOG_UNAVAILABLE", "could not create local operation log", "check that the platform root is writable", err)
	}
	defer transcript.Close()
	logRelative, err := filepath.Rel(root, transcript.Path())
	if err != nil {
		return recoveryMutationResult{}, asDiag(err)
	}
	snapshot, err := receipt.ReadSnapshot(layout.SnapshotsDir(), target)
	var targetReceipt contracts.InstallReceipt
	if err == nil {
		targetReceipt, err = receipt.SnapshotReceipt(snapshot)
		if err == nil && targetReceipt.InstallationID != outgoing.InstallationID {
			err = fmt.Errorf("snapshot %s belongs to a different installation", target)
		}
	}
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeUpdateApplyFailed,
			"The rollback snapshot could not be used. The current version is still installed.",
			"Run `kb-create doctor` to check the installation and retry with an available snapshot.", err)
		failure.Meta = map[string]any{"version": outgoing.Plan.ServiceGraph.PlatformVersion}
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), failure, nil)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer cancel()
	leaseCtx, cancelLease := context.WithTimeout(ctx, 30*time.Second)
	marketplaceLease, err := marketplace.AcquireMutationLease(leaseCtx, root)
	cancelLease()
	if err != nil {
		var busy *marketplace.MutationBusyError
		if errors.As(err, &busy) {
			failure := marketplace.MutationBusyDiagnostic(err)
			return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), failure, nil)
		}
		failure := contracts.MarketplaceInstallDiagnostic("the target Marketplace installation", "exclusive rollback mutation guard", err)
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), failure, nil)
	}
	defer marketplaceLease.Release()
	command := hostCommand{PlatformRoot: root, Executable: input.Executable, Version: buildVersion}
	lifecycle := lifecycleHost{command: command, state: state}
	resumePrevious := lifecycle.Resume
	lifecycle.beforeHalt = func(ctx context.Context, runner *host.ProcessRunner) error {
		truth, err := supervisor.Observe(ctx, runner, state)
		if err != nil {
			return err
		}
		treeRoot, receiptID := truth.Status.TreeRoot, truth.Status.ReceiptID
		if truth.Kind == supervisor.KindHostExited {
			if truth.LastChild == nil {
				return contracts.NewDiag(contracts.CodeReceiptUnavailable,
					"The last supervised host version could not be verified.", "Run `kb-create doctor` to check the installation before retrying rollback.", nil)
			}
			treeRoot, receiptID = truth.LastChild.TreeRoot, truth.LastChild.ReceiptID
		} else if truth.Kind == supervisor.KindStopped {
			return nil
		}
		previous, err := host.NewVersionRunner(root, treeRoot, receiptID)
		if err != nil {
			return err
		}
		resumePrevious = func(ctx context.Context) error {
			resume := command
			resume.ResumeVersionRoot = previous.TreeRoot
			resume.ResumeReceipt = previous.Identity.ReceiptID
			_, err := resume.spawnSupervisor(ctx, previous, previous.State)
			return err
		}
		return nil
	}
	gatewayWriter := (gateway.Registry{OperationRoot: root}).Writer(gateway.Rollback)
	switchVersion := func(installed contracts.InstallReceipt, activate func() error) error {
		if installed.Plan.Host == nil {
			return activate()
		}
		origin, err := gateway.OriginFromHealthURL(installed.Verification.HostHealthURL)
		if err != nil {
			return fmt.Errorf("resolve the rollback Gateway origin: %w", err)
		}
		return gatewayWriter.RegisterForTransaction(platformRoot, origin, activate)
	}
	var recovery contracts.Snapshot
	var activation versionroot.RollbackActivation
	operation := swap.Operation{Name: "rollback", PreviousVersion: outgoing.Plan.ServiceGraph.PlatformVersion,
		Change: func(ctx context.Context, _ bool) (_ string, changeErr error) {
			if input.Artifacts == nil {
				if intactRoot, ok := findIntactRollbackRoot(layout, snapshot, targetReceipt, outgoingRoot); ok {
					fmt.Fprintf(transcript, "Fast offline rollback: reusing intact version root %s\n", intactRoot)
					if err := shim.EnsureVersionTarget(platformRoot, intactRoot); err != nil {
						return "", err
					}
					if err := ctx.Err(); err != nil {
						return "", err
					}
					recovery, err = receipt.CreateSnapshot(outgoingRoot, layout.SnapshotsDir(), time.Now().UTC())
					if err != nil {
						return "", err
					}
					err = switchVersion(targetReceipt, func() error {
						txBackups, backupErr := captureRollbackTxBackups(layout, correlationID)
						if backupErr != nil {
							return backupErr
						}
						if txErr := layout.BeginInstallerTx(versionroot.InstallerTxRecord{
							OperationID:         correlationID,
							State:               versionroot.InstallerTxStateRollingBack,
							PreviousVersionRoot: outgoingRoot,
							TargetVersionRoot:   intactRoot,
							ReusedTarget:        true,
							Files:               txBackups,
						}); txErr != nil {
							return txErr
						}
						activation, err = layout.ActivateExistingRollback(intactRoot, outgoingRoot, versionroot.UpdateMetadata{SnapshotID: recovery.ID, LogPath: logRelative})
						return err
					})
					return recovery.ID, err
				}
			}
			stage, err := layout.Stage()
			if err != nil {
				return "", err
			}
			defer func() {
				if changeErr != nil {
					changeErr = errors.Join(changeErr, os.RemoveAll(stage))
				}
			}()
			release, err := catalog.DecodeVerified(targetReceipt.Plan.ReleaseCatalog)
			if err != nil {
				return "", err
			}
			targetCatalog, err := release.Catalog()
			if err != nil {
				return "", err
			}
			installer := input.Artifacts
			if installer == nil {
				previousRelease, err := catalog.DecodeVerified(outgoing.Plan.ReleaseCatalog)
				if err != nil {
					return "", err
				}
				registry := input.Registry
				if registry == "" {
					registry = targetReceipt.Plan.Registry
				}
				installer, err = newArtifactExecutor(layout, stage, registry, true, transcript, input.ArtifactRunner,
					release, &previousRelease, outgoingRoot, nil)
				if err != nil {
					return "", err
				}
			}
			deps := runtime.Dependencies{Context: ctx, Artifacts: installer, CorrelationID: correlationID, MarketplaceLockSourceRoot: outgoingRoot, MarketplaceBootstrap: marketplace.MachineBootstrapper{Offline: true, MutationLock: marketplaceLease.Token(), MarketplaceSources: targetReceipt.Plan.Request.MarketplaceSources}, MarketplaceOwnershipPins: targetCatalog.MarketplaceDefaults}
			if _, err := runtime.Rollback(stage, target, deps); err != nil {
				return "", err
			}
			restored, err := receipt.Read(stage)
			if err != nil {
				return "", err
			}
			if err := shim.EnsureVersionTarget(platformRoot, stage); err != nil {
				return "", err
			}
			if err := ctx.Err(); err != nil {
				return "", err
			}
			recovery, err = receipt.CreateSnapshot(outgoingRoot, layout.SnapshotsDir(), time.Now().UTC())
			if err != nil {
				return "", err
			}
			err = switchVersion(restored, func() error {
				txBackups, backupErr := captureRollbackTxBackups(layout, correlationID)
				if backupErr != nil {
					return backupErr
				}
				if txErr := layout.BeginInstallerTx(versionroot.InstallerTxRecord{
					OperationID:         correlationID,
					State:               versionroot.InstallerTxStateRollingBack,
					StageRoot:           stage,
					PreviousVersionRoot: outgoingRoot,
					Files:               txBackups,
				}); txErr != nil {
					return txErr
				}
				activation, err = layout.ActivateRollback(stage, outgoingRoot, versionroot.UpdateMetadata{SnapshotID: recovery.ID, LogPath: logRelative})
				return err
			})
			return recovery.ID, err
		},
		Restore: func(_ context.Context, _ string) error {
			return switchVersion(outgoing, activation.Restore)
		},
		ResumePrevious: func(ctx context.Context) error { return resumePrevious(ctx) },
	}
	result, err := swap.Run(ctx, lifecycle, operation)
	if err != nil {
		if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
			fmt.Fprintf(transcript, "Recover interrupted rollback transaction journal: %v\n", recoverErr)
		}
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), asDiag(err), nil)
	}
	if err := activation.Commit(); err != nil {
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), asDiag(err), nil)
	}
	if _, txErr := layout.TransitionInstallerTx(versionroot.InstallerTxStateCommitted); txErr != nil {
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(),
			contracts.NewDiag(contracts.CodeApplyFailed, "the rollback activated but failed to durably commit its recovery journal", "run `kb-create doctor` before retrying", txErr), nil)
	}
	if clearErr := layout.ClearInstallerTx(); clearErr != nil {
		fmt.Fprintf(transcript, "Clear committed rollback transaction journal: %v\n", clearErr)
	}
	if err := layout.Retain(""); err != nil {
		fmt.Fprintf(transcript, "Prune obsolete version roots: %v\n", err)
	}
	return recoveryMutationResult{Snapshot: recovery, WasRunning: result.WasRunning, LogPath: transcript.Path()}, nil
}

func captureRollbackTxBackups(layout versionroot.Layout, operationID string) ([]versionroot.InstallerTxFileBackup, error) {
	backups := make([]versionroot.InstallerTxFileBackup, 0, 2)
	for _, metaPath := range []string{
		filepath.Join(layout.InstallerStateDir(), "layout.json"),
		filepath.Join(layout.InstallerStateDir(), "update-operation.json"),
	} {
		backup, err := layout.BackupTxFile(operationID, metaPath)
		if err != nil {
			return nil, fmt.Errorf("back up rollback metadata %s: %w", filepath.Base(metaPath), err)
		}
		backups = append(backups, backup)
	}
	return backups, nil
}

func findIntactRollbackRoot(layout versionroot.Layout, snapshot contracts.Snapshot, targetReceipt contracts.InstallReceipt, outgoingRoot string) (string, bool) {
	if targetReceipt.ID == "" || targetReceipt.InstallationID == "" || targetReceipt.Plan.PlanHash == "" {
		return "", false
	}
	outgoingClean := filepath.Clean(outgoingRoot)
	checkCandidate := func(candidate string) (string, bool) {
		clean := filepath.Clean(candidate)
		if clean == outgoingClean {
			return "", false
		}
		if !candidateMatchesSnapshotAndArtifacts(layout.InstallRoot(), clean, snapshot, targetReceipt) {
			return "", false
		}
		return clean, true
	}
	// Lazy bounded evaluation: check recorded metadata roots first without any
	// recursive ValidateStructure walk, returning as soon as one verifies cleanly.
	seen := make(map[string]struct{})
	if metadataRoots, err := layout.CandidateRecoveryRoots(); err == nil {
		for _, candidate := range metadataRoots {
			clean := filepath.Clean(candidate)
			if _, already := seen[clean]; already {
				continue
			}
			seen[clean] = struct{}{}
			if resolved, ok := checkCandidate(clean); ok {
				return resolved, true
			}
		}
	}
	entries, err := os.ReadDir(layout.VersionsDir())
	if err == nil {
		for _, entry := range entries {
			if !entry.IsDir() || (len(entry.Name()) > 0 && entry.Name()[0] == '.') {
				continue
			}
			clean := filepath.Clean(filepath.Join(layout.VersionsDir(), entry.Name()))
			if _, already := seen[clean]; already {
				continue
			}
			seen[clean] = struct{}{}
			if resolved, ok := checkCandidate(clean); ok {
				return resolved, true
			}
		}
	}
	return "", false
}

func noSymlinkSegmentsWithin(baseDir, path string) bool {
	baseClean := filepath.Clean(baseDir)
	rel, err := filepath.Rel(baseClean, filepath.Clean(path))
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || rel == ".." {
		return false
	}
	cur := baseClean
	for _, segment := range strings.Split(rel, string(filepath.Separator)) {
		if segment == "" || segment == "." {
			continue
		}
		cur = filepath.Join(cur, segment)
		info, err := os.Lstat(cur)
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return true
}

func resolveContainedRegularFile(authorizedRoot, baseDir, path string, allowSymlinkParents, requireExec bool) (string, bool) {
	if !allowSymlinkParents && !noSymlinkSegmentsWithin(baseDir, path) {
		return "", false
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", false
	}
	resolvedRoot, err := filepath.EvalSymlinks(authorizedRoot)
	if err != nil {
		return "", false
	}
	inside, err := contracts.PathWithin(resolvedRoot, resolved)
	if err != nil || !inside {
		return "", false
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	if requireExec && !canExecuteFile(resolved, info) {
		return "", false
	}
	return resolved, true
}

func candidateMatchesSnapshotAndArtifacts(installRoot, dir string, snapshot contracts.Snapshot, targetReceipt contracts.InstallReceipt) bool {
	contractPath, ok := resolveContainedRegularFile(dir, dir, filepath.Join(dir, ".kb", "v2", "platform-layout.json"), false, false)
	if !ok {
		return false
	}
	contractData, err := os.ReadFile(contractPath)
	if err != nil || !bytes.Equal(contractData, contracts.PlatformLayoutDocument()) {
		return false
	}
	if _, ok := resolveContainedRegularFile(dir, dir, receipt.Path(dir), false, false); !ok {
		return false
	}
	installed, err := receipt.Read(dir)
	if err != nil {
		return false
	}
	if installed.InstallationID != targetReceipt.InstallationID ||
		installed.ID != targetReceipt.ID ||
		installed.Plan.PlanHash != targetReceipt.Plan.PlanHash {
		return false
	}
	// Every managed file captured in the snapshot must sit under non-symlink
	// parent segments inside dir, resolve to a regular file, and match byte-for-byte.
	for relative, want := range snapshot.Files {
		path := filepath.Join(dir, filepath.FromSlash(relative))
		resolvedPath, ok := resolveContainedRegularFile(dir, dir, path, false, false)
		if !ok {
			return false
		}
		got, err := os.ReadFile(resolvedPath)
		if err != nil || !bytes.Equal(got, want) {
			return false
		}
	}
	check, err := verify.RunWithConfigRoot(installed.Plan, time.Now().UTC(), dir)
	if err != nil {
		return false
	}
	if targetReceipt.Verification.ConfigSHA256 != "" && check.ConfigSHA256 != targetReceipt.Verification.ConfigSHA256 {
		return false
	}
	// Verify every declared installed artifact projection stays strictly inside
	// its authorized root (O(N), no WalkDir).
	for _, artifact := range installed.Plan.Artifacts {
		if artifact.IsBinary() {
			binPath := filepath.Join(dir, ".kb", "v2", "bin", filepath.Base(artifact.Target))
			if _, ok := resolveContainedRegularFile(dir, dir, binPath, false, true); !ok {
				return false
			}
			continue
		}
		if artifact.Package != "" {
			pkgJSON := filepath.Join(dir, "node_modules", filepath.FromSlash(artifact.Package), "package.json")
			if _, ok := resolveContainedRegularFile(installRoot, dir, pkgJSON, true, false); !ok {
				return false
			}
		}
	}
	if installed.Plan.Host != nil && installed.Plan.Host.Command != "" && !filepath.IsAbs(installed.Plan.Host.Command) {
		hostCmd := filepath.Join(dir, filepath.FromSlash(installed.Plan.Host.Command))
		if _, ok := resolveContainedRegularFile(installRoot, dir, hostCmd, true, true); !ok {
			return false
		}
	}
	return true
}

type recoveryMutationResult struct {
	Snapshot   contracts.Snapshot
	WasRunning bool
	LogPath    string
}

func restoreReceiptArtifacts(installer interface {
	Restore(contracts.ResolvedInstallPlan, contracts.ResolvedInstallPlan) error
}) lifecycle.PackageRestore {
	return installer.Restore
}

func runRecoveryMutation(ctx context.Context, input recoveryRuntimeInput, root string, state host.State, operation string, target string, keepStopped bool,
	change func(context.Context, runtime.Dependencies) (contracts.Snapshot, error)) (recoveryMutationResult, *diag.Diag) {
	layout, err := versionroot.ForPlatformPath(root)
	if err != nil {
		return recoveryMutationResult{}, unsupportedPlatformLayout(root, err)
	}
	platformRoot := layout.PlatformRoot()
	activeRoot, err := layout.Active()
	if err != nil {
		return recoveryMutationResult{}, unsupportedPlatformLayout(root, err)
	}
	correlationID := fmt.Sprintf("%s-%d", operation, time.Now().UTC().UnixNano())
	transcript, err := logs.New(layout.OperationLogsDir(), correlationID, nil)
	if err != nil {
		return recoveryMutationResult{}, contracts.NewDiag("KB_INSTALL_LOG_UNAVAILABLE", "could not create local operation log", "check that the platform root is writable", err)
	}
	defer transcript.Close()
	var installer runtime.ArtifactInstaller = input.Artifacts
	if installer == nil {
		activeReceipt, receiptErr := receipt.Read(platformRoot)
		if receiptErr != nil {
			return recoveryMutationResult{}, asDiag(receiptErr)
		}
		activeRelease, verifyErr := catalog.DecodeVerified(activeReceipt.Plan.ReleaseCatalog)
		if verifyErr != nil {
			return recoveryMutationResult{}, indexFailure(verifyErr, contracts.ShellCommand("kb-create", operation, "--platform-root", platformRoot))
		}
		registry := input.Registry
		if registry == "" {
			registry = activeReceipt.Plan.Registry
		}
		executor, executorErr := newArtifactExecutor(layout, activeRoot, registry, false, transcript, input.ArtifactRunner,
			activeRelease, nil, platformRoot, nil)
		if executorErr != nil {
			return recoveryMutationResult{}, asDiag(executorErr)
		}
		installer = executor
	}
	deps := runtime.Dependencies{Artifacts: installer, CorrelationID: correlationID}
	command := hostCommand{PlatformRoot: root, Executable: input.Executable, Version: buildVersion}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer cancel()
	var snapshot contracts.Snapshot
	operationSpec := swap.Operation{Name: operation, PreviousVersion: installedVersion(platformRoot), KeepStopped: keepStopped,
		Change: func(changeCtx context.Context, _ bool) (string, error) {
			var changeErr error
			snapshot, changeErr = change(changeCtx, deps)
			return snapshot.ID, changeErr
		},
		Restore: func(_ context.Context, id string) error {
			_, restoreErr := lifecycle.Rollback(platformRoot, layout.SnapshotsDir(), id, restoreReceiptArtifacts(installer))
			return restoreErr
		},
	}
	result, err := swap.Run(ctx, lifecycleHost{command: command, state: state}, operationSpec)
	if err != nil {
		return recoveryMutationResult{}, operationDiagnostic(root, correlationID, transcript.Path(), asDiag(err), nil)
	}
	return recoveryMutationResult{Snapshot: snapshot, WasRunning: result.WasRunning, LogPath: transcript.Path()}, nil
}

func confirmDestructive(yes bool, prompt, hint string, command *cobra.Command) *diag.Diag {
	if yes {
		return nil
	}
	_, failure := clikitcommand.FromCommand(command).Confirm(prompt, hint)
	if failure != nil {
		return failure
	}
	return nil
}
