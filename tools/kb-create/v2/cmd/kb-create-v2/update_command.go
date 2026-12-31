package v2cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/kb-labs/clikit/diag"
	sharedtoolchain "github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/logs"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/preflight"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/resolve"
	kbruntime "github.com/kb-labs/create/v2/runtime"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/supervisor"
	"github.com/kb-labs/create/v2/telemetry"
	"github.com/kb-labs/create/v2/transport"
	"github.com/kb-labs/create/v2/versionroot"
)

type updateCommandResult struct {
	OK                        bool                      `json:"ok"`
	Operation                 string                    `json:"operation"`
	Receipt                   contracts.InstallReceipt  `json:"receipt"`
	Snapshot                  map[string]any            `json:"snapshot"`
	HostRestarted             bool                      `json:"hostRestarted"`
	AlreadyUpToDate           bool                      `json:"alreadyUpToDate,omitempty"`
	UpdateSummary             *contracts.UpdateSummary  `json:"updateSummary,omitempty"`
	PendingRestart            *contracts.PendingRestart `json:"pendingRestart,omitempty"`
	LogPath                   string                    `json:"logPath"`
	ProjectRegistrationNotice string                           `json:"projectRegistrationNotice,omitempty"`
	LauncherUpdate            *launcherUpdateResult            `json:"launcherUpdate,omitempty"`
	Warnings                  []preflight.DiskPreflightWarning `json:"warnings,omitempty"`
	reexecExitCode            *int
}

type updateCommandInput struct {
	Index, RequestFile, ConfigFile, ScenarioID, Answers string
	Direct                                              directRequest
	RetryCommand                                        string
	Resume                                              bool
	Executable, SecretEnv                               string
	ArtifactRunner                                      artifacts.Runner
	TelemetryEndpoint                                   string
	TelemetryConsent                                    bool
	Arguments                                           []string
}

func updateActivationRetryHint(input updateCommandInput) string {
	return "the installed version is unchanged; inspect permissions and rerun `" + input.RetryCommand + "`"
}

func executeUpdate(ctx context.Context, input updateCommandInput, commandDeps commandDependencies) (updateCommandResult, *diag.Diag) {
	if err := commandDeps.NodeCheck(); err != nil {
		return updateCommandResult{}, sharedtoolchain.NodeCheckDiagnostic(err)
	}
	resolved, failure := resolvePlan(planInput{Operation: "update", Index: input.Index, RequestFile: input.RequestFile, ConfigFile: input.ConfigFile, Direct: input.Direct,
		ScenarioID: input.ScenarioID, Answers: input.Answers, Resume: input.Resume, Executable: input.Executable, Arguments: input.Arguments})
	if failure != nil {
		if failure.Code == contracts.CodeLauncherTooOld {
			if isSelfUpdateReexec() {
				if failure.Meta == nil {
					failure.Meta = map[string]any{}
				}
				failure.Meta["reexecRefused"] = true
				failure.Message = "Launcher is still too old after self-update re-exec; refusing to loop."
				failure.Hint = "Replace the kb-create binary manually and rerun `" + input.RetryCommand + "`."
				return updateCommandResult{}, failure
			}
			if resolved.Offline || isOfflineUpdateInput(input) {
				if failure.Hint == "" {
					failure.Hint = "This update is offline, so kb-create could not self-update. Run online or replace the kb-create binary manually, then retry."
				} else {
					failure.Hint = "Offline update cannot self-update the launcher. " + failure.Hint
				}
				return updateCommandResult{}, failure
			}
			selectedPlatform, _ := failure.Meta["platform"].(string)
			updatedLauncher, selfErr := maybeSelfUpdateLauncherFromResolved(ctx, input, commandDeps, resolved, selectedPlatform)
			if selfErr != nil {
				return updateCommandResult{}, selfErr
			}
			if updatedLauncher != nil && updatedLauncher.Updated {
				failure.Message = fmt.Sprintf("Launcher was updated from %s to %s; rerun `kb-create update` to finish updating the platform.", updatedLauncher.FromVersion, updatedLauncher.ToVersion)
				failure.Hint = "Rerun `" + input.RetryCommand + "` with the updated launcher."
				if failure.Meta == nil {
					failure.Meta = map[string]any{}
				}
				failure.Meta["launcherUpdated"] = true
				failure.Meta["launcherFromVersion"] = updatedLauncher.FromVersion
				failure.Meta["launcherToVersion"] = updatedLauncher.ToVersion
				failure.Meta["launcherPath"] = updatedLauncher.Path
				if isSelfUpdateReexec() {
					failure.Meta["reexecRefused"] = true
					return updateCommandResult{}, failure
				}
				if commandDeps.SelfUpdate == nil && updatedLauncher.Path != "" {
					exitCode, reexecErr := selfUpdateReexecFunc(updatedLauncher.Path, os.Args, os.Environ())
					if reexecErr != nil {
						failure.Meta["reexecError"] = reexecErr.Error()
						return updateCommandResult{}, failure
					}
					return updateCommandResult{reexecExitCode: &exitCode}, nil
				}
			}
		}
		return updateCommandResult{}, failure
	}
	if input.ConfigFile != "" {
		cfg, cfgErr := readInstallConfig(input.ConfigFile)
		if cfgErr != nil {
			return updateCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "install config could not be read", "supply a valid JSON or YAML config containing declared install fields and Marketplace source settings", cfgErr)
		}
		input.SecretEnv = mergeSecretEnv(cfg.SecretEnv, input.SecretEnv)
	}
	plan := resolved.Plan
	secretIDs := make([]string, 0)
	for _, mapping := range splitSecretMappings(input.SecretEnv) {
		secretIDs = append(secretIDs, mapping[0])
	}
	if failure := resolve.ValidatePlanSecretInputIDs(plan, secretIDs); failure != nil {
		return updateCommandResult{}, asDiag(failure)
	}
	layout, layoutErr := versionroot.ForPlatformPath(plan.Request.PlatformRoot)
	if layoutErr == nil {
		if _, txErr := os.Stat(layout.InstallerTxPath()); txErr == nil {
			txState, stateErr := host.StateForRoot(layout.InstallRoot())
			if stateErr != nil {
				return updateCommandResult{}, asDiag(stateErr)
			}
			releaseTx, lockErr := txState.AcquireOperation("update")
			if lockErr != nil {
				return updateCommandResult{}, asDiag(lockErr)
			}
			_, recoverErr := layout.RecoverInstallerTx()
			releaseTx()
			if recoverErr != nil {
				return updateCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
					"the previous interrupted update could not be recovered",
					"inspect state/installer-tx.json and rerun `kb-create update`", recoverErr)
			}
		}
		layoutErr = layout.ValidateFast()
	}
	if layoutErr != nil {
		return updateCommandResult{}, unsupportedPlatformLayout(plan.Request.PlatformRoot, layoutErr)
	}
	platformRoot := layout.PlatformRoot()
	active, err := receipt.Read(platformRoot)
	if err != nil {
		if failure := receiptArtifactIdentityFailure(err, input.Index, plan.Request.PlatformRoot); failure != nil {
			return updateCommandResult{}, failure
		}
		failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "active V2 receipt could not be read", "run apply first or restore a named V2 snapshot", err)
		return updateCommandResult{}, failure
	}
	activeRoot, err := layout.Active()
	if err != nil {
		return updateCommandResult{}, unsupportedPlatformLayout(plan.Request.PlatformRoot, err)
	}
	if _, err := (secrets.Store{PlatformRoot: activeRoot, ReadOnly: true}).BootstrapCompleted(); err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	secretStore := secrets.Store{PlatformRoot: activeRoot, ReadOnly: true}
	if failure := refuseUpdateSecretChanges(input, layout.InstallRoot(), secretStore); failure != nil {
		return updateCommandResult{}, failure
	}
	disposition, err := resolve.ValidateUpdate(active, plan, resolved.Catalog)
	if err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	if disposition == resolve.UpdateAlreadyUpToDate {
		registrationNotice, noticeErr := completedBootstrapProjectNotice(active, active.Plan.Request.ProjectRoot, false)
		if noticeErr != nil {
			return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
				"the project registration state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "update", "--platform-root", platformRoot)+"`", noticeErr)
		}
		res := updateCommandResult{OK: true, Operation: "update", Receipt: active, HostRestarted: false, AlreadyUpToDate: true,
			ProjectRegistrationNotice: registrationNotice}
		if !resolved.Offline && plan.Request.Source != contracts.SourceOffline {
			updatedLauncher, selfErr := maybeSelfUpdateLauncherFromResolved(ctx, input, commandDeps, resolved, plan.ServiceGraph.PlatformVersion)
			if selfErr != nil {
				res.LauncherUpdate = &launcherUpdateResult{
					Updated:     false,
					FromVersion: buildVersion,
					Reason:      "failed",
					Error:       selfErr.Message,
				}
				if selfErr.Code == contracts.CodeRollbackFailed {
					res.LauncherUpdate.Reason = "rollback-failed"
					selfErr.Data = res
					return res, selfErr
				}
			} else if updatedLauncher != nil {
				res.LauncherUpdate = updatedLauncher
			}
		}
		return res, nil
	}
	plan, failure = planUpdateWithMarketplaceLock(activeRoot, plan, resolved.Catalog, input.RetryCommand)
	if failure != nil {
		return updateCommandResult{}, failure
	}
	resolved.Plan = plan
	request, changed, err := requestWithGeneratedSecrets(plan.Request, plan.Artifacts)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "the install request could not include generated secrets.", "rerun `kb-create install` with the selected platform manifest", err)
	}
	if changed {
		encoded, marshalErr := json.Marshal(request)
		if marshalErr != nil {
			return updateCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "the update request could not be encoded", "rerun `kb-create update` with the same request", marshalErr)
		}
		response := transport.PlanWith(encoded, resolved.Catalog, resolve.Options{LauncherVersion: buildVersion, Operation: resolve.OperationUpdate, BinarySource: plan.BinarySource, Registry: plan.Registry, ResolvedRegistry: plan.ResolvedRegistry, RegistryOverride: plan.RegistryOverride, RegistryIsExplicit: plan.RegistryIsExplicit, ResolvedMarketplaceNpmURL: &plan.MarketplaceNpmURL})
		if !response.OK {
			return updateCommandResult{}, response.Error
		}
		plan = *response.Plan
	}
	if failure := requireUpdateSecrets(active, plan, secretStore, input, layout.InstallRoot()); failure != nil {
		return updateCommandResult{}, failure
	}
	updateSummary, err := resolve.SummarizeUpdate(active, plan, resolved.Catalog)
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeOperationFailed, "the installed platform could not be compared with the resolved update", "verify the active receipt and sealed release index, then rerun `kb-create update`", err)
		return updateCommandResult{}, failure
	}
	if running := refuseForeignHost(plan.Request.PlatformRoot); running != nil {
		return updateCommandResult{}, running
	}
	installRoot := plan.Request.PlatformRoot
	lifecycleState, err := host.StateForRoot(installRoot)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "The installation lifecycle state path could not be resolved.", "Pass the install root used by this installation, then rerun `kb-create update`.", err)
	}
	result, failure := runUpdateCommand(ctx, input, installRoot, plan, lifecycleState, resolved.State, commandDeps.Runtime)
	if failure != nil {
		return updateCommandResult{}, failure
	}
	result.UpdateSummary = &updateSummary
	if !resolved.Offline && plan.Request.Source != contracts.SourceOffline {
		updatedLauncher, selfErr := maybeSelfUpdateLauncherFromResolved(ctx, input, commandDeps, resolved, plan.ServiceGraph.PlatformVersion)
		if selfErr != nil {
			// The platform update is already committed and activated; never
			// discard the committed result or imply that it rolled back.
			result.LauncherUpdate = &launcherUpdateResult{
				Updated:     false,
				FromVersion: buildVersion,
				Reason:      "failed",
				Error:       selfErr.Message,
			}
			if selfErr.Code == contracts.CodeRollbackFailed {
				result.LauncherUpdate.Reason = "rollback-failed"
				selfErr.Data = result
				return result, selfErr
			}
		} else if updatedLauncher != nil {
			result.LauncherUpdate = updatedLauncher
		}
	}
	return result, nil
}

func isOfflineUpdateInput(input updateCommandInput) bool {
	if input.Direct.Offline {
		return true
	}
	if input.ConfigFile != "" {
		if cfg, err := readInstallConfig(input.ConfigFile); err == nil && cfg.Source == contracts.SourceOffline {
			return true
		}
	}
	if input.RequestFile != "" {
		if data, err := readRequest(input.RequestFile); err == nil {
			if req, err := transport.DecodeRequestRaw(data); err == nil && req.Source == contracts.SourceOffline {
				return true
			}
		}
	}
	return false
}

func maybeSelfUpdateLauncherFromResolved(ctx context.Context, input updateCommandInput, deps commandDependencies, resolved resolvedPlan, platformVersion string) (*launcherUpdateResult, *diag.Diag) {
	asset, needsUpdate := resolveLauncherBinaryUpdate(resolved.Catalog, platformVersion, buildVersion, runtime.GOOS, runtime.GOARCH)
	if !needsUpdate {
		return nil, nil
	}
	indexData, indexSig := resolved.IndexData, resolved.IndexSignature
	if len(indexData) == 0 && resolved.IndexPath != "" {
		indexData, _ = os.ReadFile(resolved.IndexPath)
		indexSig, _ = os.ReadFile(resolved.IndexPath + ".sig")
	}
	binarySource := resolved.BinarySource
	if binarySource == "" {
		binarySource, _ = selectBinarySource(input.Direct.BinarySource)
	}
	opts := launcherSelfUpdateOptions{
		Executable:      input.Executable,
		CurrentVersion:  buildVersion,
		Asset:           asset,
		Offline:         false,
		BinarySource:    binarySource,
		FallbackBaseURL: releaseIndexFallbackBaseURL,
		IndexData:       indexData,
		IndexSignature:  indexSig,
		Client:          releaseIndexHTTPClient,
	}
	if resolved.VerifiedV3 != nil && resolved.VerifiedV3.Binary != nil {
		want := resolved.VerifiedV3.Binary
		if asset.Version != want.Version ||
			!strings.EqualFold(asset.SHA256, want.SHA256) ||
			(want.SizeBytes > 0 && asset.SizeBytes != want.SizeBytes) {
			return nil, contracts.NewDiag(contracts.CodeReleaseIndexInvalid,
				"Launcher self-update metadata does not match the signed v3 launcher-bootstrap.json entry.",
				"Refusing to self-update from mismatched metadata; retry `"+input.RetryCommand+"`.",
				fmt.Errorf("bootstrap binary mismatch: asset=(%s,%s,%d) bootstrap=(%s,%s,%d)",
					asset.Version, asset.SHA256, asset.SizeBytes, want.Version, want.SHA256, want.SizeBytes))
		}
	}
	updater := selfUpdateLauncher
	if deps.SelfUpdate != nil {
		updater = deps.SelfUpdate
	}
	updated, failure := updater(ctx, opts)
	if failure != nil {
		return nil, failure
	}
	// Commit acceptedLaunchers ONLY after actual launcher binary bytes have
	// passed sizeBytes, SHA-256, and post-swap verification.
	if updated.Updated && resolved.VerifiedV3 != nil {
		if strings.TrimSpace(resolved.LedgerInstallRoot) == "" {
			if catalog.IsPinnedReleaseIndexKey() {
				return nil, contracts.NewDiag(contracts.CodeOperationFailed,
					"Updated launcher could not be recorded because the installation root for state/channel-sequences.json is unknown.",
					"Run `"+input.RetryCommand+"` with --platform-root pointing at the installation container.", nil)
			}
		} else {
			if _, err := catalog.RecordAcceptedLauncher(resolved.LedgerInstallRoot, updated.ToVersion, resolved.VerifiedV3.OSArch, updated.SHA256); err != nil {
				return nil, contracts.NewDiag(contracts.CodeOperationFailed,
					"Updated launcher passed verification but failed to commit its digest to state/channel-sequences.json.",
					"Inspect state/channel-sequences.json permissions and rerun `"+input.RetryCommand+"`.", err)
			}
		}
	}
	return &updated, nil
}

func planUpdateWithMarketplaceLock(activeRoot string, plan contracts.ResolvedInstallPlan,
	source catalog.Catalog, retryCommand string) (contracts.ResolvedInstallPlan, *diag.Diag) {
	request := plan.Request
	changed, err := marketplace.PreserveInstalledComponents(activeRoot, &request)
	if err != nil {
		doctor := contracts.ShellCommand("kb-create", "doctor", "--platform-root", activeRoot, "--json")
		failure := contracts.NewDiag(contracts.CodeOperationFailed,
			"the active marketplace installation could not be read for update staging",
			"inspect the installation with `"+doctor+"`, then retry `"+retryCommand+"`", err)
		return contracts.ResolvedInstallPlan{}, failure
	}
	if !changed {
		return plan, nil
	}
	encoded, err := json.Marshal(request)
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeOperationFailed,
			"the update request with installed marketplace packages could not be encoded",
			"retry `"+retryCommand+"` with the same request", err)
		return contracts.ResolvedInstallPlan{}, failure
	}
	response := transport.PlanWith(encoded, source, resolve.Options{LauncherVersion: buildVersion, Operation: resolve.OperationUpdate, BinarySource: plan.BinarySource, Registry: plan.Registry, ResolvedRegistry: plan.ResolvedRegistry, RegistryOverride: plan.RegistryOverride, RegistryIsExplicit: plan.RegistryIsExplicit, ResolvedMarketplaceNpmURL: &plan.MarketplaceNpmURL})
	if !response.OK {
		return contracts.ResolvedInstallPlan{}, response.Error
	}
	return *response.Plan, nil
}

func updateSecretDiagnostic(root, secret, index, requestFile string) *diag.Diag {
	stopCommand := contracts.ShellCommand("kb-create", "stop", "--platform-root", root)
	applyArgs := []string{"kb-create", "apply", "--platform-root", root}
	if index != "" {
		applyArgs = append(applyArgs, "--index", index)
	}
	if requestFile != "" {
		applyArgs = append(applyArgs, "--input", requestFile)
	}
	applyArgs = append(applyArgs, "--secret-env", secret+"=ENV_VAR")
	command := stopCommand + " && " + contracts.ShellCommand(applyArgs...)
	failure := contracts.NewDiag(contracts.CodeUpdateSecretRefused,
		"Update cannot create or change installation secret "+secret+".",
		"Set the environment variable configured for this secret to the intended value, then run `"+command+"`.", nil)
	failure.Meta = map[string]any{"secret": secret}
	return failure
}

func refuseUpdateSecretChanges(input updateCommandInput, root string, store secrets.Store) *diag.Diag {
	for _, mapping := range splitSecretMappings(input.SecretEnv) {
		name, environment := mapping[0], mapping[1]
		if environment == "" {
			return contracts.NewDiag(contracts.CodeSecretInputInvalid, "secret mapping is invalid", "use --secret-env requirement=ENV_VAR", nil)
		}
		value, present := os.LookupEnv(environment)
		if !present || value == "" {
			return contracts.NewDiag(contracts.CodeSecretInputInvalid, "the mapped secret environment value is missing", "set the environment variable configured for this secret, then rerun `kb-create update`", nil)
		}
		stored, exists, err := store.Get(name)
		if err != nil {
			if errors.Is(err, secrets.ErrUnsupportedSecretStoreFormat) {
				return asDiag(err)
			}
			failure := contracts.NewDiag(contracts.CodeUpdateSecretRefused, "the stored installation secret could not be compared", "run `kb-create doctor` before changing installation secrets", err)
			failure.Meta = map[string]any{"secret": name}
			return failure
		}
		if !exists || stored != value {
			return updateSecretDiagnostic(root, name, input.Index, input.RequestFile)
		}
	}
	return nil
}

func requireUpdateSecrets(active contracts.InstallReceipt, plan contracts.ResolvedInstallPlan, store secrets.Store, input updateCommandInput, root string) *diag.Diag {
	previouslyRequired := make(map[string]struct{}, len(active.Plan.Request.SecretInputs))
	for _, secret := range active.Plan.Request.SecretInputs {
		previouslyRequired[secret] = struct{}{}
	}
	for _, secret := range plan.Request.SecretInputs {
		if _, alreadyOwned := previouslyRequired[secret]; alreadyOwned {
			continue
		}
		exists, err := store.Exists(secret)
		if err != nil {
			failure := contracts.NewDiag(contracts.CodeApplyFailed,
				"the installation secret store could not be read during update",
				"run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", root, "--json")+"` to inspect the installation, then retry `"+input.RetryCommand+"`.", err)
			failure.Meta = map[string]any{"secret": secret}
			return failure
		}
		if !exists {
			return updateSecretDiagnostic(root, secret, input.Index, input.RequestFile)
		}
	}
	return nil
}

// runUpdateCommand stages and verifies a complete version root before the
// stable platform path is atomically switched to it.
func runUpdateCommand(ctx context.Context, input updateCommandInput, installRoot string, plan contracts.ResolvedInstallPlan, state, launcherState host.State, runtimeOverrides *kbruntime.Dependencies) (commandResult updateCommandResult, failure *diag.Diag) {
	requestRoot := plan.Request.PlatformRoot
	layout, err := versionroot.ForPlatformPath(installRoot)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeInstallLayoutUnsupported, "The install root cannot use the required atomic layout.", "Run `"+contracts.ShellCommand("kb-create", "install", "--platform-root", "NEW_ROOT")+"` on Linux or macOS.", err)
	}
	// If there is no pending transaction journal and the receipt is missing,
	// fail read-only before acquiring the persistent lifecycle lock.
	_, txStatErr := os.Stat(layout.InstallerTxPath())
	hasPendingTx := txStatErr == nil
	if !hasPendingTx {
		if _, err := receipt.Read(layout.PlatformRoot()); err != nil {
			return updateCommandResult{}, contracts.NewDiag(contracts.CodeReceiptUnavailable, "active V2 receipt could not be read", "run apply first or restore a named V2 snapshot", err)
		}
	}
	release, err := state.AcquireOperation("update")
	if err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	defer release()
	// Recover any interrupted prior transaction BEFORE requiring a healthy current receipt.
	if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"the previous interrupted update could not be recovered",
			"inspect state/installer-tx.json and rerun `kb-create update`", recoverErr)
	}
	preflightWarnings, preflightErr := checkCommandDiskPreflight(installRoot)
	if preflightErr != nil {
		return updateCommandResult{}, preflightErr
	}
	root := layout.PlatformRoot()
	previousReceipt, err := receipt.Read(root)
	if err != nil {
		failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "active V2 receipt could not be read", "run apply first or restore a named V2 snapshot", err)
		return updateCommandResult{}, failure
	}
	activeRoot, err := layout.Active()
	if err != nil || strings.TrimSpace(activeRoot) == "" {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeInstallLayoutUnsupported, "The active version root could not be resolved for update transaction journaling.", "Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", installRoot)+"` before retrying the update.", err)
	}
	runner, err := host.NewRunner(installRoot)
	if err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	checkCtx, cancelCheck := context.WithTimeout(context.Background(), 5*time.Second)
	priorTruth, err := supervisor.Observe(checkCtx, runner, runner.State)
	cancelCheck()
	if err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	priorHost := priorTruth.Status
	started := time.Now()
	outcome, errorCode := "failure", "KB_INSTALL_OPERATION_FAILED"
	defer func() {
		telemetry.Send(input.TelemetryEndpoint, input.TelemetryConsent, telemetry.New("update", outcome, errorCode,
			string(plan.Request.Platform.Channel), string(plan.Request.Source), len(plan.Artifacts), time.Since(started)))
	}()
	correlationID := fmt.Sprintf("update-%d", time.Now().UTC().UnixNano())
	if runtimeOverrides != nil && runtimeOverrides.CorrelationID != "" {
		correlationID = runtimeOverrides.CorrelationID
	}
	stage, err := layout.Stage()
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed, "the update could not create an isolated version root", "free disk space or fix platform-root permissions, then rerun `kb-create update`", err)
	}
	txBackups := make([]versionroot.InstallerTxFileBackup, 0, 2)
	for _, metaPath := range []string{
		filepath.Join(layout.InstallerStateDir(), "layout.json"),
		filepath.Join(layout.InstallerStateDir(), "update-operation.json"),
	} {
		backup, backupErr := layout.BackupTxFile(correlationID, metaPath)
		if backupErr != nil {
			_ = os.RemoveAll(stage)
			return updateCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
				"the update could not back up installer metadata before staging",
				"check platform-root permissions and disk space, then rerun `kb-create update`", backupErr)
		}
		txBackups = append(txBackups, backup)
	}
	txActive := false
	if txErr := layout.BeginInstallerTx(versionroot.InstallerTxRecord{
		OperationID:         correlationID,
		State:               versionroot.InstallerTxStateStaging,
		StageRoot:           stage,
		PreviousVersionRoot: activeRoot,
		Files:               txBackups,
	}); txErr != nil {
		_ = os.RemoveAll(stage)
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeOperationFailed,
			"the update could not record its recovery transaction journal",
			"check platform-root permissions and disk space, then rerun `kb-create update`", txErr)
	}
	txActive = true
	activated := false
	defer func() {
		if !activated {
			if txActive {
				if rec, readErr := layout.ReadInstallerTx(); readErr == nil && rec != nil && rec.State != versionroot.InstallerTxStateStaging {
					if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
						failure = contracts.NewDiag(contracts.CodeOperationFailed,
							"the failed update could not recover its transaction journal",
							updateActivationRetryHint(input), errors.Join(failure, recoverErr))
						commandResult = updateCommandResult{}
					}
					return
				}
			}
			if cleanupErr := os.RemoveAll(stage); cleanupErr != nil {
				failure = contracts.NewDiag(contracts.CodeOperationFailed,
					"the failed update could not remove its staged version root",
					updateActivationRetryHint(input), errors.Join(failure, cleanupErr))
				commandResult = updateCommandResult{}
			} else if txActive {
				_ = layout.ClearInstallerTx()
			}
		}
	}()
	plan.Request.PlatformRoot = stage
	leaseCtx := ctx
	if leaseCtx == nil {
		leaseCtx = context.Background()
	}
	leaseWaitCtx, cancelLeaseWait := context.WithTimeout(leaseCtx, 30*time.Second)
	marketplaceLease, err := marketplace.AcquireMutationLease(leaseWaitCtx, installRoot)
	cancelLeaseWait()
	if err != nil {
		var busy *marketplace.MutationBusyError
		if errors.As(err, &busy) {
			return updateCommandResult{}, marketplace.MutationBusyDiagnostic(err)
		}
		return updateCommandResult{}, contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "exclusive update mutation guard", err)
	}
	defer func() {
		if releaseErr := marketplaceLease.Release(); releaseErr != nil && failure == nil {
			failure = contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "release update mutation guard", releaseErr)
		}
	}()
	store := secrets.Store{PlatformRoot: activeRoot, ReadOnly: true}
	redactions, err := secretRedactionValues(store, plan, input.SecretEnv)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the installation secret state could not be read for safe logging", "run `kb-create doctor` before retrying the update", err)
	}
	transcript, err := logs.New(layout.OperationLogsDir(), correlationID, redactions)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag("KB_INSTALL_LOG_UNAVAILABLE", "could not create local operation log", "check that the staged version root is writable", err)
	}
	defer transcript.Close()
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	offline := plan.Request.Source == contracts.SourceOffline
	verifiedRelease, err := catalog.DecodeVerified(plan.ReleaseCatalog)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the release index could not be verified", "rerun the installation with a valid release index", err)
	}
	verifiedCatalog, err := verifiedRelease.Catalog()
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the release index could not be read", "rerun the installation with a valid release index", err)
	}
	if err := marketplace.ValidateMarketplacePinSubset(plan.MarketplaceDefaults, verifiedCatalog.MarketplaceDefaults); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the update plan contains an unverified Marketplace pin", updateActivationRetryHint(input), err)
	}
	if err := catalog.ValidateMarketplaceRuntimeDependencyPins(plan.MarketplaceDefaults, verifiedCatalog.Adapters); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the update plan contains unverified Marketplace runtime dependency pins", updateActivationRetryHint(input), err)
	}
	previousRelease, err := catalog.DecodeVerified(previousReceipt.Plan.ReleaseCatalog)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the previous release index could not be verified", updateActivationRetryHint(input), err)
	}
	previousCatalog, err := previousRelease.Catalog()
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "the previous release index could not be read", updateActivationRetryHint(input), err)
	}
	installer, err := newArtifactExecutor(layout, stage, plan.Registry, offline, transcript, input.ArtifactRunner,
		verifiedRelease, &previousRelease, activeRoot, redactions)
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeInstallLayoutUnsupported, "the shared artifact cache path could not be resolved", "run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", installRoot)+"` before retrying the update", err)
	}
	deps := kbruntime.Dependencies{Context: ctx, Artifacts: installer, CorrelationID: correlationID, Secrets: &store, MarketplaceBootstrap: marketplace.MachineBootstrapper{Offline: offline, MutationLock: marketplaceLease.Token(), MarketplaceSources: plan.Request.MarketplaceSources, ProgressWriter: os.Stderr}}
	deps.SnapshotSourceRoot = activeRoot
	deps.MarketplaceLockSourceRoot = activeRoot
	preservedEntries, err := marketplace.SnapshotPreservedEntries(activeRoot)
	if err != nil {
		return updateCommandResult{}, contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "verified active lock and receipt", err)
	}
	if err := marketplace.ValidateReleaseDefaultOwnership(preservedEntries, kbruntime.LocalizeMarketplaceNpmPins(previousCatalog.MarketplaceDefaults, previousReceipt.Plan.MarketplaceNpmURL)); err != nil {
		return updateCommandResult{}, contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "active sealed release-default ownership", err)
	}
	deps.MarketplacePreservedEntries = preservedEntries
	deps.MarketplaceOwnershipPins = previousCatalog.MarketplaceDefaults
	if runtimeOverrides != nil {
		if runtimeOverrides.Artifacts != nil {
			deps.Artifacts = runtimeOverrides.Artifacts
		}
		if runtimeOverrides.Clock != nil {
			deps.Clock = runtimeOverrides.Clock
		}
		if runtimeOverrides.Secrets != nil {
			readOnly := *runtimeOverrides.Secrets
			readOnly.ReadOnly = true
			deps.Secrets = &readOnly
		}
		if runtimeOverrides.MarketplaceBootstrap != nil {
			deps.MarketplaceBootstrap = runtimeOverrides.MarketplaceBootstrap
		}
		deps.Progress = runtimeOverrides.Progress
	}
	deps.Host = nil
	// Staging verification is deliberately offline. A second host would bind
	// the same service ports and open the live project state.
	var updated contracts.InstallReceipt
	var snapshot contracts.Snapshot
	if ctx == nil {
		ctx = context.Background()
	}
	updated, snapshot, err = kbruntime.Update(ctx, plan, deps)
	if err != nil {
		diagErr := applyDossier(stage, correlationID, transcript.Path(), plan, redactions, err)
		if diagErr != nil && diagErr.Code == "KB_RUNTIME_INPUT_INVALID" {
			delete(diagErr.Meta, "logPath")
			delete(diagErr.Meta, "diagnosticPath")
		}
		return updateCommandResult{}, diagErr
	}
	updated.Plan.Request.PlatformRoot = requestRoot
	if err := receipt.Write(stage, updated); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the verified update receipt could not be finalized", "inspect the staged operation log, then rerun `kb-create update`", err)
	}
	if err := shim.EnsureVersionTarget(root, stage); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			"the verified update could not prepare the kb command for the new version",
			updateActivationRetryHint(input), err)
	}
	if _, err := receipt.Read(stage); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			"the verified update receipt could not be read back before activation",
			"inspect the staged operation log, then rerun `kb-create update`", err)
	}
	logRelative, err := filepath.Rel(installRoot, transcript.Path())
	if err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the update operation log is outside the installation container", "inspect the staged update and rerun `kb-create update`", err)
	}
	transcriptPath := transcript.Path()
	registrationNotice, noticeErr := completedBootstrapProjectNotice(previousReceipt, previousReceipt.Plan.Request.ProjectRoot, false)
	if noticeErr != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			"the project registration state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "update", "--platform-root", installRoot)+"`", noticeErr)
	}
	runningRoot := ""
	if priorHost.PID > 0 {
		runningRoot = priorHost.TreeRoot
	}
	statusCtx, cancelStatus := context.WithTimeout(context.Background(), 5*time.Second)
	runningTruth, err := supervisor.Observe(statusCtx, runner, runner.State)
	cancelStatus()
	if err != nil {
		return updateCommandResult{}, asDiag(err)
	}
	running := runningTruth.Status
	if err := func() error {
		var activateErr error
		activate := func() error {
			currentEntries, snapshotErr := marketplace.SnapshotPreservedEntries(activeRoot)
			if snapshotErr != nil {
				return contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "unchanged active lock and receipt", snapshotErr)
			}
			if !reflect.DeepEqual(preservedEntries, currentEntries) {
				return contracts.MarketplaceInstallDiagnostic("the active Marketplace installation", "unchanged active lock and receipt", fmt.Errorf("active Marketplace entries changed while the update was staged"))
			}
			if _, txErr := layout.TransitionInstallerTx(versionroot.InstallerTxStateActivating); txErr != nil {
				return contracts.NewDiag(contracts.CodeApplyFailed, "the update could not transition its recovery journal to activating", updateActivationRetryHint(input), txErr)
			}
			_, err := layout.ActivateUpdate(stage, updated.Plan.ServiceGraph.PlatformVersion, updated.Plan.PlanHash, runningRoot,
				versionroot.UpdateMetadata{SnapshotID: snapshot.ID, LogPath: logRelative})
			if err != nil {
				return err
			}
			// ActivateUpdate returns the previous/recovery root; resolve the new
			// active target root via layout.Active() so TargetVersionRoot is exact.
			newActiveRoot, activeErr := layout.Active()
			if activeErr != nil {
				return activeErr
			}
			if rec, readErr := layout.ReadInstallerTx(); readErr == nil && rec != nil {
				rec.TargetVersionRoot = newActiveRoot
				rec.State = versionroot.InstallerTxStateActivating
				if writeErr := layout.WriteInstallerTx(*rec); writeErr != nil {
					return writeErr
				}
			}
			return nil
		}
		if updated.Plan.Host != nil {
			origin, originErr := gateway.OriginFromHealthURL(updated.Verification.HostHealthURL)
			if originErr != nil {
				return contracts.HostSpecDiagnostic("the updated Gateway address could not be recorded", "rerun `"+contracts.ShellCommand("kb-create", "update", "--platform-root", installRoot)+"` after checking the receipt", originErr.Error(), originErr)
			}
			registry := gateway.Registry{OperationRoot: installRoot}
			activateErr = registry.Writer(gateway.Update).RegisterForTransaction(root, origin, activate)
		} else {
			activateErr = activate()
		}
		return activateErr
	}(); err != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the verified update could not be atomically activated", updateActivationRetryHint(input), err)
	}
	activated = true
	if _, txErr := layout.TransitionInstallerTx(versionroot.InstallerTxStateCommitted); txErr != nil {
		return updateCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed,
			"the update activated but failed to durably commit its recovery journal; recovery is required",
			"run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", installRoot)+"` and rerun `kb-create update` to complete recovery",
			txErr)
	}
	if clearErr := layout.ClearInstallerTx(); clearErr != nil {
		fmt.Fprintf(transcript, "Clear committed installer transaction journal: %v\n", clearErr)
	}
	txActive = false
	if err := layout.Retain(runningRoot); err != nil {
		fmt.Fprintf(transcript, "Prune obsolete version roots: %v\n", err)
	}
	outcome, errorCode = "success", ""
	return updateCommandResult{OK: true, Operation: "update", Receipt: updated, Snapshot: snapshotSummary(snapshot), HostRestarted: false,
		PendingRestart: pendingRestart(updated, running, installRoot), LogPath: transcriptPath,
		ProjectRegistrationNotice: registrationNotice, Warnings: preflightWarnings}, nil
}
