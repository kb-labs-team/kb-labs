package v2cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/charmbracelet/x/term"
	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	clikitresult "github.com/kb-labs/clikit/result"
	"github.com/kb-labs/clikit/stream"
	sharedtoolchain "github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/kb-labs/create/v2/wizard"
	"github.com/spf13/cobra"
)

type installCommandInput struct {
	Index, RequestFile, ConfigFile, ScenarioID, Answers, Preset, SecretEnv, Executable string
	TelemetryEndpoint                                                                  string
	Direct                                                                             directRequest
	Resume, JSON, TelemetryConsent, NoOpen, UseProductUI                               bool
	BootstrapRegistrationWindow                                                        bool
	Arguments                                                                          []string
}

func executeInstall(ctx context.Context, installInput installCommandInput, deps commandDependencies) (applyCommandResult, *diag.Diag) {
	installInput.JSON = false
	return install(ctx, installInput, deps)
}

func executeInstallStream(ctx context.Context, installInput installCommandInput, deps commandDependencies) (streamCompletion, *diag.Diag) {
	completion, failure := installJSON(ctx, installInput, deps)
	return completion, failure
}

func install(ctx context.Context, input installCommandInput, deps commandDependencies) (applyCommandResult, *diag.Diag) {
	out := deps.InstallOutput
	if out == nil {
		out = clikitcommand.FromCommand(deps.Command).ProgressWriter()
	}
	if err := deps.NodeCheck(); err != nil {
		return applyCommandResult{}, sharedtoolchain.NodeCheckDiagnostic(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return applyCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "The home directory could not be determined.", "Set HOME to a writable directory, then rerun `kb-create install`.", err)
	}
	index := input.Index
	if index == "" {
		index = savedReleaseIndex(home)
	}
	var resolved resolvedPlan
	var root string
	var bootstrapCompleted bool
	var pendingSecrets map[string]secrets.PendingSecret
	var started time.Time
	var reviewInput io.Reader
	var interactiveReview bool
	var hadRoot, hadOwnership, savedStateThisRun bool
	var savedScenarioID string
	var selectedPresetID string
	var selectedPresetTitle string
	var usedProductUI bool
	hadSavedStates := map[string]bool{}
	effectiveSecretEnv := input.SecretEnv
	if strings.TrimSpace(input.ScenarioID) != "" && strings.TrimSpace(input.Preset) != "" {
		return applyCommandResult{}, withErrorDocLink(contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "cannot specify both --preset and --scenario", "Pass either --preset <id> or --scenario <id>, not both, then retry.", nil))
	}
	if input.ConfigFile != "" || input.RequestFile != "" {
		if presetDef, ok := scenario.LookupPreset(input.Preset); ok {
			selectedPresetID = presetDef.ID
			selectedPresetTitle = presetDef.Title
		}
		started = time.Now()
		var failure *diag.Diag
		resolved, failure = resolvePlan(planInput{
			Operation: "install", Index: input.Index, RequestFile: input.RequestFile, ConfigFile: input.ConfigFile,
			Direct: input.Direct, ScenarioID: input.ScenarioID, Answers: input.Answers, Preset: input.Preset, Resume: input.Resume,
			Executable: input.Executable, KnownGateways: knownGatewayRoots(input.Executable), Arguments: input.Arguments,
		})
		if failure != nil {
			return applyCommandResult{}, failure
		}
		if input.ConfigFile != "" {
			cfg, cfgErr := readInstallConfig(input.ConfigFile)
			if cfgErr != nil {
				return applyCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "install config could not be read", "supply a valid JSON or YAML config containing declared install fields and Marketplace source settings", cfgErr)
			}
			effectiveSecretEnv = mergeSecretEnv(cfg.SecretEnv, input.SecretEnv)
		}
		root = resolved.Plan.Request.PlatformRoot
		if failure := validateInstallTarget(root); failure != nil {
			return applyCommandResult{}, failure
		}
		if pathExists(filepath.Join(root, "ownership.json")) {
			if layout, layoutErr := versionroot.ForPlatformPath(root); layoutErr == nil {
				if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
					return applyCommandResult{}, asDiag(recoverErr)
				}
			}
		}
		if _, preflightErr := checkCommandDiskPreflight(root); preflightErr != nil {
			return applyCommandResult{}, preflightErr
		}
		bootstrapCompleted, err = (secrets.Store{PlatformRoot: root}).BootstrapCompleted()
		if err != nil {
			if errors.Is(err, secrets.ErrUnsupportedSecretStoreFormat) {
				return applyCommandResult{}, asDiag(err)
			}
			return applyCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the first-administrator bootstrap state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "install", "--platform-root", root)+"`", err)
		}
		pendingSecrets = map[string]secrets.PendingSecret{}
	} else {
		var resolveDiag *diag.Diag
		root, resolveDiag = resolvePlatformRoot(input.Direct.PlatformRoot, input.Executable)
		if resolveDiag != nil {
			return applyCommandResult{}, resolveDiag
		}
		if root == "" {
			root = filepath.Join(home, "kb-platform")
		}
		root, err = filepath.Abs(root)
		if err != nil {
			return applyCommandResult{}, contracts.NewDiag(contracts.CodeInputRequired, "The platform path is invalid.", "Pass a valid path with `"+contracts.ShellCommand("kb-create", "install", "--platform-root", "PATH")+"`.", err)
		}
		if failure := validateInstallTarget(root); failure != nil {
			return applyCommandResult{}, failure
		}
		if pathExists(filepath.Join(root, "ownership.json")) {
			if layout, layoutErr := versionroot.ForPlatformPath(root); layoutErr == nil {
				if _, recoverErr := layout.RecoverInstallerTx(); recoverErr != nil {
					return applyCommandResult{}, asDiag(recoverErr)
				}
			}
		}
		if _, preflightErr := checkCommandDiskPreflight(root); preflightErr != nil {
			return applyCommandResult{}, preflightErr
		}
		source, err := catalog.LoadReleaseIndex(index, input.Index != "")
		if err != nil {
			return applyCommandResult{}, withErrorDocLink(indexFailure(err, "supply a valid immutable V2 release index"))
		}
		inputReader := deps.InstallInput
		if inputReader == nil {
			inputReader = clikitcommand.FromCommand(deps.Command).Input()
		}
		reviewInput = inputReader
		interactiveReview = isTerminalReader(inputReader)
		preCheckProductUI := input.UseProductUI ||
			strings.TrimSpace(input.Preset) != "" ||
			os.Getenv("KB_CREATE_PRODUCT_UI") == "1" ||
			(interactiveReview &&
				input.Index == "" &&
				input.ScenarioID == "" &&
				!input.Resume &&
				input.Direct.Components == nil &&
				input.Direct.GatewayURL == "" &&
				input.SecretEnv == "" &&
				input.Answers == "")
		if !preCheckProductUI {
			if _, err := fmt.Fprintln(out, "Set up KB Labs. Local access is enabled by default; it only accepts connections from this computer."); err != nil {
				return applyCommandResult{}, progressWriteFailure(err, "install")
			}
		}
		hadRoot = pathExists(root)
		hadOwnership = pathExists(filepath.Join(root, "ownership.json"))
		if interactiveReview {
			if ids, listErr := scenario.SavedScenarioIDs(root); listErr == nil {
				for _, id := range ids {
					hadSavedStates[id] = true
				}
			}
		}
		pendingSecrets = map[string]secrets.PendingSecret{}
		bootstrapCompleted, err = (secrets.Store{PlatformRoot: root}).BootstrapCompleted()
		if err != nil {
			if errors.Is(err, secrets.ErrUnsupportedSecretStoreFormat) {
				return applyCommandResult{}, asDiag(err)
			}
			return applyCommandResult{}, contracts.NewDiag(contracts.CodeApplyFailed, "the first-administrator bootstrap state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "install", "--platform-root", root)+"`", err)
		}
		skipRequirements := []string(nil)
		if bootstrapCompleted {
			skipRequirements = []string{secrets.BootstrapPassword}
		}
		answers := map[string]json.RawMessage{}
		if input.Answers != "" {
			if err := json.Unmarshal([]byte(input.Answers), &answers); err != nil {
				return applyCommandResult{}, contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "The install answers could not be compiled.", "Correct the answers and rerun `kb-create install`.", err)
			}
		}
		channel := input.Direct.PlatformChannel
		if value, ok := answers["platformChannel"]; ok {
			if channel == "" {
				if err := json.Unmarshal(value, &channel); err != nil {
					return applyCommandResult{}, contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "The install answers could not be compiled.", "Correct the answers and rerun `kb-create install`.", err)
				}
			}
			delete(answers, "platformChannel")
		}
		componentSelection := input.Direct.Components
		if componentSelection == nil {
			componentSelection, err = recordedOptionalComponents(root)
		}
		if err != nil {
			return applyCommandResult{}, contracts.NewDiag(contracts.CodeReceiptUnavailable, "the installed component selection could not be read", "check the active install receipt, then rerun `kb-create install`", err)
		}
		shouldUseProductUI := input.UseProductUI ||
			strings.TrimSpace(input.Preset) != "" ||
			os.Getenv("KB_CREATE_PRODUCT_UI") == "1" ||
			(interactiveReview &&
				input.Index == "" &&
				input.ScenarioID == "" &&
				!input.Resume &&
				input.Direct.Components == nil &&
				input.Direct.GatewayURL == "" &&
				input.SecretEnv == "" &&
				input.Answers == "")

		var request contracts.InstallRequest
		var resolvedViaPlan bool
		if shouldUseProductUI {
			usedProductUI = true
			productInteractive := interactiveReview || os.Getenv("KB_CREATE_PRODUCT_UI") == "1"
			if strings.TrimSpace(input.Preset) != "" && !productInteractive {
				if presetDef, ok := scenario.LookupPreset(input.Preset); ok {
					selectedPresetID = presetDef.ID
					selectedPresetTitle = presetDef.Title
				}
				direct := input.Direct
				direct.PlatformRoot = root
				started = time.Now()
				var failure *diag.Diag
				resolved, failure = resolvePlan(planInput{
					Operation: "install", Index: input.Index, Direct: direct,
					ScenarioID: input.ScenarioID, Answers: input.Answers, Preset: input.Preset, Resume: input.Resume,
					Executable: input.Executable, KnownGateways: knownGatewayRoots(input.Executable), Arguments: input.Arguments,
				})
				if failure != nil {
					return applyCommandResult{}, withErrorDocLink(failure)
				}
				resolvedViaPlan = true
			} else {
				productRes, prodErr := wizard.RequestProduct(source, root, wizard.ProductIO{
					In:               inputReader,
					Out:              out,
					PlatformChannel:  input.Direct.PlatformChannel,
					ServiceProfile:   input.Direct.ServiceProfile,
					GatewayURL:       input.Direct.GatewayURL,
					ProjectRoot:      input.Direct.ProjectRoot,
					PresetID:         input.Preset,
					PendingSecrets:   pendingSecrets,
					SkipRequirements: skipRequirements,
					CheckGatewayPort: func(gatewayURL string) error {
						return checkInteractiveGatewayPort(root, gatewayURL)
					},
				})
				if prodErr != nil {
					if errors.Is(prodErr, wizard.ErrCancelled) {
						_, _ = fmt.Fprintln(out, "Installation cancelled. No changes were applied.")
						return applyCommandResult{}, diag.New("KB_INSTALL_OPERATION_CANCELLED", "The operation was cancelled.", diag.WithHint("rerun `kb-create` when you are ready to set up KB Labs"))
					}
					var validation *contracts.RequestValidationError
					if errors.As(prodErr, &validation) {
						return applyCommandResult{}, withErrorDocLink(validation.Diagnostic())
					}
					var diagnostic *diag.Diag
					if errors.As(prodErr, &diagnostic) {
						return applyCommandResult{}, withErrorDocLink(diagnostic)
					}
					return applyCommandResult{}, withErrorDocLink(contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "The install answers could not be compiled.", "Correct the answers and rerun `kb-create`.", prodErr))
				}
				request = productRes.Request
				selectedPresetID = productRes.Preset.ID
				selectedPresetTitle = productRes.Preset.Title
				// Product UI already rendered and confirmed the summary card.
				interactiveReview = false
			}
		} else {
			terminal := wizard.IO{In: inputReader, Out: out, PendingSecrets: pendingSecrets, SkipRequirements: skipRequirements,
				PlatformChannel: channel, ServiceProfile: input.Direct.ServiceProfile, Components: componentSelection, Answers: answers}
			if interactiveReview {
				terminal.GatewayURL = input.Direct.GatewayURL
				terminal.CheckGatewayPort = func(gatewayURL string) error {
					return checkInteractiveGatewayPort(root, gatewayURL)
				}
				var secretFailure *diag.Diag
				effectiveSecretEnv, secretFailure = resolveInteractiveSecretEnv(effectiveSecretEnv, pendingSecrets, terminal)
				if secretFailure != nil {
					return applyCommandResult{}, withErrorDocLink(secretFailure)
				}
				terminal.Resume = input.Resume
				terminal.SaveState = func(def scenario.Scenario, state scenario.State) error {
					if saveErr := scenario.SaveState(root, def, state); saveErr != nil {
						return saveErr
					}
					savedScenarioID = def.ID
					savedStateThisRun = true
					return nil
				}
			}
			request, err = wizard.RequestScenario(source, root, input.ScenarioID, input.Direct.ProjectRoot, terminal)
			if err != nil {
				var validation *contracts.RequestValidationError
				if errors.As(err, &validation) {
					return applyCommandResult{}, withErrorDocLink(validation.Diagnostic())
				}
				var diagnostic *diag.Diag
				if errors.As(err, &diagnostic) {
					return applyCommandResult{}, withErrorDocLink(diagnostic)
				}
				return applyCommandResult{}, withErrorDocLink(contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "The install answers could not be compiled.", "Correct the answers and rerun `kb-create install`.", err))
			}
		}
		if !resolvedViaPlan {
			effectiveDirect := input.Direct
			if interactiveReview || usedProductUI {
				effectiveDirect.GatewayURL = ""
				effectiveDirect.Components = nil
			}
			request, err = mergeDirectRequest(request, effectiveDirect)
			if err != nil {
				var validation *contracts.RequestValidationError
				if errors.As(err, &validation) {
					return applyCommandResult{}, withErrorDocLink(validation.Diagnostic())
				}
				return applyCommandResult{}, withErrorDocLink(contracts.NewDiag("KB_INSTALL_SCENARIO_INVALID", "The install answers could not be compiled.", "Correct the direct install fields and rerun `kb-create install`.", err))
			}
			started = time.Now()
			var failure *diag.Diag
			resolved, failure = resolvePlan(planInput{Operation: "install", Index: input.Index, Request: &request, Direct: input.Direct, Executable: input.Executable, KnownGateways: knownGatewayRoots(input.Executable)})
			if failure != nil {
				return applyCommandResult{}, withErrorDocLink(failure)
			}
		}
	}
	plan := resolved.Plan
	existingSelection, selectionFailure := existingProjectSelection(root, plan.Request.ProjectRoot)
	if selectionFailure != nil {
		return applyCommandResult{}, selectionFailure
	}
	if usedProductUI {
		if _, err := fmt.Fprintf(out, "\nSetting up KB Labs…\n"); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
	} else {
		if _, err := fmt.Fprintf(out, "  ✓ Resolve (%s)\n", time.Since(started).Round(time.Millisecond)); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		if _, err := fmt.Fprintf(out, "\nPlan: platform %s at %s, %d artifacts", plan.ServiceGraph.PlatformVersion, root, len(plan.Artifacts)); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		if plan.Request.ProjectRoot != "" {
			if _, err := fmt.Fprintf(out, "; project %s", plan.Request.ProjectRoot); err != nil {
				return applyCommandResult{}, progressWriteFailure(err, "install")
			}
		}
		if _, err := fmt.Fprintln(out); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		for _, artifact := range plan.Artifacts {
			if _, err := fmt.Fprintf(out, "  - %s %s (%s)\n", artifact.ID, artifact.Version, artifact.Kind); err != nil {
				return applyCommandResult{}, progressWriteFailure(err, "install")
			}
		}
	}
	if interactiveReview {
		if err := printInstallReviewSummary(out, plan); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		confirmed, confirmFailure := confirmInstallReview(reviewInput, out, "Proceed with installation? [Y/n] ")
		if confirmFailure != nil {
			if savedStateThisRun {
				cleanupUnconfirmedInstallState(root, savedScenarioID, hadRoot, hadOwnership, hadSavedStates)
			}
			return applyCommandResult{}, confirmFailure
		}
		if !confirmed {
			if savedStateThisRun {
				cleanupUnconfirmedInstallState(root, savedScenarioID, hadRoot, hadOwnership, hadSavedStates)
			}
			if _, err := fmt.Fprintln(out, "Installation cancelled. No changes were applied."); err != nil {
				return applyCommandResult{}, progressWriteFailure(err, "install")
			}
			return applyCommandResult{}, diag.New("KB_INSTALL_OPERATION_CANCELLED", "The operation was cancelled.", diag.WithHint("rerun `kb-create install` and confirm when prompted"))
		}
	}
	if _, err := fmt.Fprintln(out, "\nApplying installation…"); err != nil {
		return applyCommandResult{}, progressWriteFailure(err, "install")
	}
	deps.Runtime.Progress = &humanProgress{out: out, started: map[string]time.Time{}}
	result, failure := executeApply(ctx, applyCommandInput{Resolved: &resolved, Arguments: input.Arguments, SecretEnv: effectiveSecretEnv,
		PendingSecrets: pendingSecrets,
		Executable:     input.Executable, Progress: deps.Runtime.Progress, TelemetryEndpoint: input.TelemetryEndpoint, TelemetryConsent: input.TelemetryConsent,
		TelemetryPreset: selectedPresetID, TelemetryEntry: "cli",
		AllowBootstrapRegistration: !bootstrapCompleted}, deps)
	if failure != nil {
		return applyCommandResult{}, withErrorDocLink(failure)
	}
	if plan.Request.ScenarioID != "" {
		_ = scenario.DeleteState(root, plan.Request.ScenarioID)
	}
	if selectedPresetID != "" {
		_ = scenario.SaveOnboardingMetadata(root, scenario.OnboardingMetadata{
			Preset: selectedPresetID,
			Title:  selectedPresetTitle,
		})
	}
	if result.Shim != nil && !result.Shim.Linked {
		if _, err := fmt.Fprintf(out, "The kb command is owned by %s; run %s to use this platform.\n", result.Shim.Owner, shim.Target(root)); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
	}
	if usedProductUI {
		if projectRegistrationRequired(plan.Request.ProjectRoot, existingSelection) && result.ProjectRegistrationNotice == "" {
			registered, regErr := deps.ProjectRegistrar(root, plan.Request.ProjectRoot)
			if regErr != nil {
				return applyCommandResult{}, withErrorDocLink(projectRegistrationFailure(root, plan.Request.ProjectRoot, regErr))
			}
			result.Receipt, regErr = recordProjectIdentity(root, plan.Request.ProjectRoot, registered)
			if regErr != nil {
				return applyCommandResult{}, withErrorDocLink(contracts.NewDiag(contracts.CodeReceiptUnavailable, "The project is registered, but its identity could not be recorded in the active receipt.", "Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", root)+"` and inspect the installation before retrying.", regErr))
			}
		}
		studioURL := resolveInstalledStudioURL(root, result.Receipt)
		hasStudio := studioURL != ""
		mcpURL := ""
		if studioURL != "" {
			projectToken := "<id>"
			if result.Receipt.ProjectID != "" {
				projectToken = result.Receipt.ProjectID
			}
			mcpURL = strings.TrimRight(studioURL, "/") + "/api/v1/projects/" + projectToken + "/mcp"
		}
		opened := false
		if hasStudio && !browserOpenSuppressed(input.NoOpen) && deps.OpenBrowser != nil {
			if openErr := deps.OpenBrowser(studioURL); openErr == nil {
				opened = true
			}
		}
		_ = renderProductSuccessCard(out, studioURL, hasStudio, mcpURL, opened)
		return result, nil
	}
	if plan.Request.ProjectRoot == "" {
		if _, err := fmt.Fprintf(out, "\nKB Labs is installed at %s.\nNext: register a project with `%s`.\n", root, contracts.ShellCommand("kb", "project", "add", "<path>")); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		return result, nil
	}
	if result.ProjectRegistrationNotice != "" {
		return result, nil
	}
	if !projectRegistrationRequired(plan.Request.ProjectRoot, existingSelection) {
		if _, err := fmt.Fprintf(out, "\nVerification: platform installed at %s; project %s remains registered at %s.\nNext: run `%s` and `%s`.\n", root, result.Receipt.ProjectID, result.Receipt.ProjectCanonicalPath,
			contracts.ShellCommand("kb-create", "status", "--platform-root", root), contracts.ShellCommand("kb", "project", "show", result.Receipt.ProjectCanonicalPath)); err != nil {
			return applyCommandResult{}, progressWriteFailure(err, "install")
		}
		return result, nil
	}
	registered, err := deps.ProjectRegistrar(root, plan.Request.ProjectRoot)
	if err != nil {
		return applyCommandResult{}, projectRegistrationFailure(root, plan.Request.ProjectRoot, err)
	}
	result.Receipt, err = recordProjectIdentity(root, plan.Request.ProjectRoot, registered)
	if err != nil {
		return applyCommandResult{}, contracts.NewDiag(contracts.CodeReceiptUnavailable, "The project is registered, but its identity could not be recorded in the active receipt.", "Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", root)+"` and inspect the installation before retrying.", err)
	}
	if _, err := fmt.Fprintf(out, "\nVerification: platform installed at %s; project %s registered at %s.\nNext: run `%s` and `%s`.\n", root, registered.ID, registered.CanonicalPath,
		contracts.ShellCommand("kb-create", "status", "--platform-root", root), contracts.ShellCommand("kb", "project", "show", registered.CanonicalPath)); err != nil {
		return applyCommandResult{}, progressWriteFailure(err, "install")
	}
	return result, nil
}

func recordedOptionalComponents(installRoot string) (*[]string, error) {
	activeRoot, err := activePlatformRoot(installRoot)
	if err != nil {
		if errors.Is(err, versionroot.ErrPlatformNotInstalled) {
			return nil, nil
		}
		return nil, err
	}
	active, err := receipt.Read(activeRoot)
	if err != nil {
		return nil, err
	}
	selected := []string{}
	if active.Plan.Request.Components != nil {
		selected = append(selected, (*active.Plan.Request.Components)...)
	}
	return &selected, nil
}

func validateInstallTarget(root string) *diag.Diag {
	layout, err := versionroot.New(root)
	if err != nil {
		return unsupportedPlatformLayout(root, err)
	}
	if err := layout.ValidateInitialTarget(); err != nil {
		return unsupportedPlatformLayout(root, err)
	}
	return nil
}

func mergeDirectRequest(request contracts.InstallRequest, direct directRequest) (contracts.InstallRequest, error) {
	normalized := direct
	if normalized.PlatformRoot == "" {
		normalized.PlatformRoot = request.PlatformRoot
	}
	// The wizard has already validated and canonicalized project selection.
	// Keep that result instead of re-normalizing a raw flag value here.
	normalized.ProjectRoot = request.ProjectRoot
	fields, err := normalized.normalize()
	if err != nil {
		return contracts.InstallRequest{}, err
	}
	if direct.PlatformRoot != "" {
		request.PlatformRoot = fields.PlatformRoot
	}
	if direct.PlatformVersion != "" || direct.PlatformChannel != "" {
		request.Platform = fields.Platform
	}
	if direct.SDKVersion != "" {
		request.SDK = fields.SDK
	}
	if direct.ServiceProfile != "" {
		request.ServiceProfile = fields.ServiceProfile
	}
	if direct.GatewayURL != "" {
		request.GatewayURL = fields.GatewayURL
	}
	if direct.MarketplaceRegistryURL != "" || direct.MarketplaceSigningKeyEnv != "" || direct.MarketplaceTokenEnv != "" || direct.MarketplaceNpmURL != "" {
		request.MarketplaceSources = fields.MarketplaceSources
	}
	if direct.Plugins != "" {
		request.Plugins = fields.Plugins
	}
	if direct.Components != nil {
		request.Components = fields.Components
	}
	if direct.Adapters != "" {
		request.Adapters = fields.Adapters
	}
	if len(direct.Providers) > 0 {
		request.ProviderPreferences = fields.ProviderPreferences
	}
	if direct.Policy != "" {
		request.Policy = fields.Policy
	}
	if direct.Offline {
		request.Source = contracts.SourceOffline
	}
	return request.Normalize()
}

func installJSON(ctx context.Context, input installCommandInput, deps commandDependencies) (streamCompletion, *diag.Diag) {
	writer := stream.New(clikitcommand.StreamWriter(deps.Command))
	if input.RequestFile == "" && input.ConfigFile == "" && strings.TrimSpace(input.Direct.PlatformRoot) == "" {
		root, resolveDiag := resolvePlatformRoot(input.Direct.PlatformRoot, input.Executable)
		if resolveDiag != nil {
			return finishInstallStreamFailure(writer, resolveDiag)
		}
		if input.Index == "" {
			home, homeErr := os.UserHomeDir()
			savedMissing := homeErr != nil
			if !savedMissing {
				_, statErr := os.Stat(savedReleaseIndex(home))
				savedMissing = errors.Is(statErr, os.ErrNotExist)
			}
			if savedMissing {
				failure := contracts.NewDiag(contracts.CodeInputRequired, "install needs an install request", "Supply a readable request file with `--input`, a declarative config with `--config`, or a target directory with `--platform-root`, then rerun `kb-create install --json`.", nil)
				return finishInstallStreamFailure(writer, failure)
			}
		}
		input.Direct.PlatformRoot = root
	}
	resolved, failure := resolvePlan(planInput{Operation: "install", Index: input.Index, RequestFile: input.RequestFile, ConfigFile: input.ConfigFile, Direct: input.Direct,
		ScenarioID: input.ScenarioID, Answers: input.Answers, Preset: input.Preset, Resume: input.Resume, Executable: input.Executable,
		KnownGateways: knownGatewayRoots(input.Executable), Arguments: input.Arguments})
	if failure != nil {
		return finishInstallStreamFailure(writer, failure)
	}
	if input.ConfigFile != "" {
		cfg, cfgErr := readInstallConfig(input.ConfigFile)
		if cfgErr != nil {
			return finishInstallStreamFailure(writer, contracts.NewDiag(contracts.CodeInputRequired, "install config could not be read", "supply a valid JSON or YAML config containing declared install fields and Marketplace source settings", cfgErr))
		}
		input.SecretEnv = mergeSecretEnv(cfg.SecretEnv, input.SecretEnv)
	}
	existingSelection, selectionFailure := existingProjectSelection(resolved.Plan.Request.PlatformRoot, resolved.Plan.Request.ProjectRoot)
	if selectionFailure != nil {
		return finishInstallStreamFailure(writer, selectionFailure)
	}
	bootstrapCompleted, stateErr := (secrets.Store{PlatformRoot: resolved.Plan.Request.PlatformRoot}).BootstrapCompleted()
	if stateErr != nil {
		if errors.Is(stateErr, secrets.ErrUnsupportedSecretStoreFormat) {
			return finishInstallStreamFailure(writer, asDiag(stateErr))
		}
		return finishInstallStreamFailure(writer, contracts.NewDiag(contracts.CodeApplyFailed, "the first-administrator bootstrap state could not be read", "check platform-root permissions, then rerun `"+contracts.ShellCommand("kb-create", "install", "--platform-root", resolved.Plan.Request.PlatformRoot)+"`", stateErr))
	}
	input.BootstrapRegistrationWindow = !bootstrapCompleted
	deps.Runtime.Progress = streamProgress{writer: writer}
	result, failure := executeApplyPlanJSON(ctx, input, resolved, deps)
	if failure != nil {
		if err := writer.Fail(failure); err != nil {
			return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be written.")
		}
		if err := writer.Finish(writer.ExitStatus()); err != nil {
			return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
		}
		return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
	}
	request := result.Receipt.Plan.Request
	if strings.TrimSpace(input.Preset) != "" {
		if preset, ok := scenario.LookupPreset(input.Preset); ok {
			_ = scenario.SaveOnboardingMetadata(request.PlatformRoot, scenario.OnboardingMetadata{
				Preset: preset.ID,
				Title:  preset.Title,
			})
		}
	}
	if projectRegistrationRequired(request.ProjectRoot, existingSelection) && result.ProjectRegistrationNotice == "" {
		registered, err := deps.ProjectRegistrar(request.PlatformRoot, request.ProjectRoot)
		if err != nil {
			failure := projectRegistrationFailure(request.PlatformRoot, request.ProjectRoot, err)
			if writeErr := writer.Fail(failure); writeErr != nil {
				return streamCompletion{}, diag.Wrap(writeErr, "KB_RUNTIME_UNEXPECTED", "Install progress could not be written.")
			}
			if finishErr := writer.Finish(writer.ExitStatus()); finishErr != nil {
				return streamCompletion{}, diag.Wrap(finishErr, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
			}
			return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
		}
		result.Receipt, err = recordProjectIdentity(request.PlatformRoot, request.ProjectRoot, registered)
		if err != nil {
			failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "The project is registered, but its identity could not be recorded in the active receipt.", "Run `"+contracts.ShellCommand("kb-create", "doctor", "--platform-root", request.PlatformRoot)+"` and inspect the installation before retrying.", err)
			if writeErr := writer.Fail(failure); writeErr != nil {
				return streamCompletion{}, diag.Wrap(writeErr, "KB_RUNTIME_UNEXPECTED", "Install progress could not be written.")
			}
			if finishErr := writer.Finish(writer.ExitStatus()); finishErr != nil {
				return streamCompletion{}, diag.Wrap(finishErr, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
			}
			return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
		}
	}
	if written, emitFailure := emitFirstAdminResult(result, "install", func() error { return writer.Result(result) }); emitFailure != nil {
		return finishFirstAdminResultFailure(writer, deps.Command, written, emitFailure)
	}
	if err := writer.Finish(writer.ExitStatus()); err != nil {
		return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
	}
	return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
}

func finishFirstAdminResultFailure(writer *stream.Writer, command *cobra.Command, written bool, failure *diag.Diag) (streamCompletion, *diag.Diag) {
	if written {
		errorWriter := clikitcommand.FromCommand(command).ErrorWriter()
		clikitresult.RenderDiag(errorWriter, errorWriter, failure, clikitresult.ModeHuman)
	} else if err := writer.Fail(failure); err != nil {
		return streamCompletion{}, failure
	}
	if err := writer.Finish(writer.ExitStatus()); err != nil {
		return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
	}
	return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
}

func finishInstallStreamFailure(writer *stream.Writer, failure *diag.Diag) (streamCompletion, *diag.Diag) {
	if err := writer.Fail(failure); err != nil {
		return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be written.")
	}
	if err := writer.Finish(writer.ExitStatus()); err != nil {
		return streamCompletion{}, diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Install progress could not be completed.")
	}
	return streamCompletion{ExitStatus: writer.ExitStatus()}, nil
}

func executeApplyPlanJSON(ctx context.Context, input installCommandInput, resolved resolvedPlan, deps commandDependencies) (applyCommandResult, *diag.Diag) {
	return executeApply(ctx, applyCommandInput{Resolved: &resolved, Arguments: input.Arguments, SecretEnv: input.SecretEnv,
		Executable: input.Executable, TelemetryEndpoint: input.TelemetryEndpoint, TelemetryConsent: input.TelemetryConsent,
		TelemetryPreset:            input.Preset,
		AllowBootstrapRegistration: input.BootstrapRegistrationWindow}, deps)
}

func projectRegistrationRequired(projectRoot string, existingSelection bool) bool {
	return projectRoot != "" && !existingSelection
}

func recordProjectIdentity(platformRoot, selectedPath string, registered projectRegistrationResult) (contracts.InstallReceipt, error) {
	receiptRoot := projectReceiptRoot(platformRoot)
	active, err := receipt.Read(receiptRoot)
	if err != nil {
		return contracts.InstallReceipt{}, err
	}
	active.ProjectSelectedPath = selectedPath
	active.ProjectID = registered.ID
	active.ProjectCanonicalPath = registered.CanonicalPath
	if err := receipt.Write(receiptRoot, active); err != nil {
		return contracts.InstallReceipt{}, err
	}
	return active, nil
}

func registerInstalledProject(platformRoot, projectRoot string, registrar func(string) (projectRegistrationResult, error)) (projectRegistrationResult, error) {
	if projectRoot == "" {
		return projectRegistrationResult{}, nil
	}
	abs, err := contracts.ValidateProjectSelection(projectRoot)
	if err != nil {
		var validation *contracts.RequestValidationError
		if errors.As(err, &validation) && errors.Is(err, os.ErrNotExist) {
			return projectRegistrationResult{}, diag.New("KB_PROJECT_PATH_NOT_FOUND", fmt.Sprintf("The project path %q does not exist.", projectRoot), diag.WithCauseAndReason(validation.Message))
		}
		return projectRegistrationResult{}, diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "The selected project path could not be resolved.")
	}
	if registrar != nil {
		return registrar(abs)
	}
	return registerProject(platformRoot, abs)
}

func renderInstall(value any) string { return renderApply(value) }

func isTerminalReader(reader io.Reader) bool {
	file, ok := reader.(*os.File)
	return ok && term.IsTerminal(file.Fd())
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func printInstallReviewSummary(out io.Writer, plan contracts.ResolvedInstallPlan) error {
	req := plan.Request
	var b strings.Builder
	b.WriteString("\nReview installation summary:\n")
	if req.ScenarioID != "" {
		fmt.Fprintf(&b, "  Scenario: %s\n", req.ScenarioID)
	}
	fmt.Fprintf(&b, "  Platform root: %s\n", req.PlatformRoot)
	if req.ProjectRoot != "" {
		fmt.Fprintf(&b, "  Project: %s\n", req.ProjectRoot)
	}
	if req.Platform.Channel != "" {
		fmt.Fprintf(&b, "  Channel: %s\n", req.Platform.Channel)
	} else if req.Platform.Version != "" {
		fmt.Fprintf(&b, "  Platform version: %s\n", req.Platform.Version)
	}
	components := "none"
	if req.Components != nil && len(*req.Components) > 0 {
		selected := append([]string(nil), (*req.Components)...)
		sort.Strings(selected)
		components = strings.Join(selected, ", ")
	}
	fmt.Fprintf(&b, "  Components: %s\n", components)
	var plugins []string
	plugins = append(plugins, req.MarketplaceInstallSpecs...)
	for _, plugin := range req.Plugins {
		plugins = append(plugins, plugin.ID)
	}
	if len(plugins) > 0 {
		sort.Strings(plugins)
		fmt.Fprintf(&b, "  Plugins: %s\n", strings.Join(plugins, ", "))
	}
	if len(req.Adapters) > 0 {
		adapters := make([]string, 0, len(req.Adapters))
		for _, adapter := range req.Adapters {
			adapters = append(adapters, adapter.ID)
		}
		sort.Strings(adapters)
		fmt.Fprintf(&b, "  Adapters: %s\n", strings.Join(adapters, ", "))
	}
	if len(req.ProviderPreferences) > 0 {
		keys := make([]string, 0, len(req.ProviderPreferences))
		for key := range req.ProviderPreferences {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		pairs := make([]string, 0, len(keys))
		for _, key := range keys {
			pairs = append(pairs, key+"="+req.ProviderPreferences[key])
		}
		fmt.Fprintf(&b, "  Providers: %s\n", strings.Join(pairs, ", "))
	}
	if rawMode, ok := req.Values["gateway.access.mode"]; ok {
		var mode string
		if err := json.Unmarshal([]byte(rawMode), &mode); err == nil && mode != "" {
			fmt.Fprintf(&b, "  Access mode: %s\n", mode)
		}
	}
	_, err := io.WriteString(out, b.String())
	return err
}

func confirmInstallReview(in io.Reader, out io.Writer, prompt string) (bool, *diag.Diag) {
	reader := bufio.NewReader(in)
	for attempt := 0; attempt < 3; attempt++ {
		if _, err := io.WriteString(out, prompt); err != nil {
			return false, progressWriteFailure(err, "install")
		}
		line, err := reader.ReadString('\n')
		if err == io.EOF && len(line) == 0 {
			return false, nil
		}
		if err != nil && err != io.EOF {
			return false, contracts.NewDiag("KB_INSTALL_OPERATION_CANCELLED", "The operation was cancelled.", "rerun `kb-create install` and confirm when prompted", err)
		}
		answer := strings.ToLower(strings.TrimSpace(line))
		switch answer {
		case "", "y", "yes":
			return true, nil
		case "n", "no":
			return false, nil
		default:
			if _, writeErr := io.WriteString(out, "Please answer y or n.\n"); writeErr != nil {
				return false, progressWriteFailure(writeErr, "install")
			}
		}
	}
	return false, nil
}

func checkInteractiveGatewayPort(installRoot, gatewayURL string) error {
	if err := wizard.CheckTCPPortAvailable(gatewayURL); err != nil {
		if rootState, rootErr := host.StateForRoot(installRoot); rootErr == nil {
			if active, ok := host.ActiveHost(rootState); ok && active.PID > 0 {
				if identity, idErr := versionroot.InstallationIDForPath(installRoot); idErr == nil && active.InstallationID == identity {
					if recorded, ok := activeRecordedGatewayURL(installRoot); ok && recorded == gatewayURL {
						return nil
					}
				}
			}
		}
		return err
	}
	return nil
}

func activeRecordedGatewayURL(installRoot string) (string, bool) {
	activeRoot, err := activePlatformRoot(installRoot)
	if err != nil {
		return "", false
	}
	active, err := receipt.Read(activeRoot)
	if err != nil {
		return "", false
	}
	url := recordedGatewayURL(active)
	return url, url != ""
}

func isBootstrapLifecycleSecretID(name string) bool {
	switch name {
	case "gateway.bootstrap.generated", "gateway.bootstrap.disclosed", "gateway.bootstrap.completed":
		return true
	default:
		return false
	}
}

func resolveInteractiveSecretEnv(mappings string, pending map[string]secrets.PendingSecret, terminal wizard.IO) (string, *diag.Diag) {
	pairs := splitSecretMappings(mappings)
	if len(pairs) == 0 {
		return mappings, nil
	}
	remaining := make([]string, 0, len(pairs))
	reader := bufio.NewReader(terminal.In)
	for _, pair := range pairs {
		name, envVar := pair[0], pair[1]
		if envVar == "" {
			return mappings, contracts.NewDiag(contracts.CodeSecretInputInvalid,
				"secret mapping must use requirement=ENV_VAR",
				"Use --secret-env requirement=ENV_VAR and set the environment variable.", nil)
		}
		if isBootstrapLifecycleSecretID(name) {
			failure := contracts.NewDiag(contracts.CodeSecretInputInvalid,
				fmt.Sprintf("secret requirement %q is managed by the installer", name),
				"Remove the lifecycle secret mapping and rerun `kb-create install`.", nil)
			failure.Meta = map[string]any{"requirement": name}
			return mappings, failure
		}
		value, exists := os.LookupEnv(envVar)
		if exists && value != "" {
			remaining = append(remaining, name+"="+envVar)
			continue
		}
		if _, err := fmt.Fprintf(terminal.Out,
			"Error [%s]: secret requirement %q references an unset or empty environment variable. Enter a value below or press Ctrl-C to set it.\n",
			contracts.CodeSecretInputInvalid, name); err != nil {
			return mappings, progressWriteFailure(err, "install")
		}
		entered, err := wizard.PromptRequiredSecret(reader, terminal, name)
		if err != nil {
			var diagnostic *diag.Diag
			if errors.As(err, &diagnostic) {
				return mappings, diagnostic
			}
			failure := contracts.NewDiag(contracts.CodeSecretInputInvalid,
				fmt.Sprintf("secret requirement %q could not be read", name),
				"Set the referenced environment variable or provide a valid value interactively.", err)
			failure.Meta = map[string]any{"requirement": name}
			return mappings, failure
		}
		origin := secrets.BootstrapPasswordOrigin("")
		if name == secrets.BootstrapPassword {
			origin = secrets.BootstrapOriginSupplied
		}
		pending[name] = secrets.PendingSecret{Value: entered, Origin: origin}
	}
	return strings.Join(remaining, ","), nil
}

func cleanupUnconfirmedInstallState(root, scenarioID string, hadRoot, hadOwnership bool, hadSavedStates map[string]bool) {
	layout, err := versionroot.New(root)
	if err != nil {
		return
	}
	if pathExists(layout.PlatformRoot()) {
		return
	}
	if scenarioID != "" && !hadSavedStates[scenarioID] {
		_ = scenario.DeleteState(root, scenarioID)
	}
	if !hadRoot {
		_ = layout.RemoveOwned()
		return
	}
	if !hadOwnership {
		scenariosDir := filepath.Join(layout.SharedStateDir(), "scenarios")
		if entries, readErr := os.ReadDir(scenariosDir); readErr == nil && len(entries) == 0 {
			_ = os.Remove(scenariosDir)
		}
		if entries, readErr := os.ReadDir(layout.SharedStateDir()); readErr == nil && len(entries) == 0 {
			_ = os.Remove(layout.SharedStateDir())
		}
		if entries, readErr := os.ReadDir(root); readErr == nil && len(entries) == 1 && entries[0].Name() == "ownership.json" {
			_ = os.Remove(filepath.Join(root, "ownership.json"))
		}
	}
}
