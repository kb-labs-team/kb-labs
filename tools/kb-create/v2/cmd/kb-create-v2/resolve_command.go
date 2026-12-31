package v2cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/resolve"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/telemetry"
	"github.com/kb-labs/create/v2/transport"
	"github.com/kb-labs/create/v2/versionroot"
)

type planInput struct {
	Operation     string
	Index         string
	RequestFile   string
	ConfigFile    string
	Request       *contracts.InstallRequest
	Direct        directRequest
	ScenarioID    string
	Answers       string
	Preset        string
	Resume        bool
	Executable    string
	KnownGateways []gateway.Root
	Arguments     []string
}

type resolvedPlan struct {
	Catalog           catalog.Catalog
	Plan              contracts.ResolvedInstallPlan
	State             host.State
	IndexPath         string
	IndexData         []byte
	IndexSignature    []byte
	BinarySource      string
	Offline           bool
	VerifiedV3        *catalog.VerifiedV3Chain
	LedgerInstallRoot string
}

func savedReleaseIndex(home string) string {
	return filepath.Join(gateway.DataDir(home), "release-index.json")
}

type planResult struct {
	Plan          contracts.ResolvedInstallPlan `json:"plan"`
	UpdateSummary *contracts.UpdateSummary      `json:"updateSummary,omitempty"`
}

type planCommandInput struct {
	Index, RequestFile, ConfigFile, ScenarioID, Answers, Preset, Executable string
	RetryCommand                                                            string
	Direct                                                                  directRequest
	Resume                                                                  bool
	KnownGateways                                                           []gateway.Root
	TelemetryEndpoint                                                       string
	TelemetryConsent                                                        bool
	Arguments                                                               []string
}

func executePlan(_ context.Context, request planCommandInput) (planResult, *diag.Diag) {
	started := time.Now()
	outcome, errorCode := "failure", "KB_INSTALL_OPERATION_FAILED"
	var plan contracts.ResolvedInstallPlan
	defer func() {
		telemetry.Send(request.TelemetryEndpoint, request.TelemetryConsent, telemetry.New("plan", outcome, errorCode,
			string(plan.Request.Platform.Channel), string(plan.Request.Source), len(plan.Artifacts), time.Since(started)))
	}()

	resolved, failure := resolvePlan(planInput{Index: request.Index, RequestFile: request.RequestFile, ConfigFile: request.ConfigFile, Direct: request.Direct,
		Operation: "plan", ScenarioID: request.ScenarioID, Answers: request.Answers, Preset: request.Preset, Resume: request.Resume,
		Executable: request.Executable, KnownGateways: request.KnownGateways, Arguments: request.Arguments})
	if failure != nil {
		return planResult{}, failure
	}
	plan = resolved.Plan
	if plan.Host != nil {
		if err := host.CheckPorts(plan, "plan"); err != nil {
			return planResult{}, asDiag(err)
		}
	}
	var updateSummary *contracts.UpdateSummary
	activeRoot, layoutErr := activePlatformRoot(plan.Request.PlatformRoot)
	installed := layoutErr == nil
	if layoutErr != nil && !errors.Is(layoutErr, versionroot.ErrPlatformNotInstalled) {
		return planResult{}, unsupportedPlatformLayout(plan.Request.PlatformRoot, layoutErr)
	}
	if installed {
		receiptPath := receipt.Path(activeRoot)
		if _, err := os.Stat(receiptPath); err != nil {
			failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "the installed receipt could not be checked for update comparison", "check platform-root permissions, then rerun `kb-create plan`", err)
			return planResult{}, failure
		}
		active, readErr := receipt.Read(activeRoot)
		if readErr != nil {
			if failure := receiptArtifactIdentityFailure(readErr, request.Index, plan.Request.PlatformRoot); failure != nil {
				return planResult{}, failure
			}
			failure := contracts.NewDiag(contracts.CodeReceiptUnavailable, "the installed receipt could not be read for update comparison", "restore a named V2 snapshot, then rerun `kb-create plan`", readErr)
			return planResult{}, failure
		}
		plan, failure = planUpdateWithMarketplaceLock(activeRoot, plan, resolved.Catalog, request.RetryCommand)
		if failure != nil {
			return planResult{}, failure
		}
		resolved.Plan = plan
		summary, summaryErr := resolve.SummarizeUpdate(active, plan, resolved.Catalog)
		if summaryErr != nil {
			failure := contracts.NewDiag(contracts.CodeOperationFailed, "the installed platform could not be compared with the resolved plan", "verify the active receipt and sealed release index, then rerun `kb-create plan`", summaryErr)
			return planResult{}, failure
		}
		updateSummary = &summary
	}
	outcome, errorCode = "success", ""
	return planResult{Plan: plan, UpdateSummary: updateSummary}, nil
}

func receiptArtifactIdentityFailure(err error, index, platformRoot string) *diag.Diag {
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeArtifactIdentityInvalid {
		return nil
	}
	failure.Hint = "Reinstall this platform with `" + contracts.ShellCommand("kb-create", "apply", "--index", index, "--platform-root", platformRoot) + "`."
	return failure
}

func knownGatewayRoots(executable string) []gateway.Root {
	known := map[string]gateway.Root{}
	remember := func(candidate string) {
		if candidate == "" {
			return
		}
		layout, layoutErr := versionroot.ForPlatformPath(candidate)
		if layoutErr != nil {
			return
		}
		if layoutErr = layout.ValidateFast(); layoutErr != nil {
			return
		}
		if active, readErr := receipt.Read(layout.PlatformRoot()); readErr == nil {
			if url := recordedGatewayURL(active); url != "" && active.InstallationID != "" {
				root := filepath.Clean(layout.PlatformRoot())
				known[root] = gateway.Root{PlatformRoot: root, InstallationID: active.InstallationID, URL: url}
			}
		}
	}
	if owner, ok := shim.Owner(executable); ok {
		remember(owner)
		if state, err := host.StateHome(owner); err == nil {
			if active, ok := host.ActiveHost(state); ok {
				remember(active.PlatformRoot)
			}
		}
	}
	if os.Getenv(host.KBHomeEnv) != "" {
		if state, err := host.StateHome(""); err == nil {
			if active, ok := host.ActiveHost(state); ok {
				remember(active.PlatformRoot)
			}
		}
	}
	result := make([]gateway.Root, 0, len(known))
	for _, root := range known {
		result = append(result, root)
	}
	return result
}

func activePlatformRoot(installRoot string) (string, error) {
	layout, err := versionroot.ForPlatformPath(installRoot)
	if err != nil {
		return "", err
	}
	return layout.ExistingPlatformRoot()
}

func mergeUpdateRequestDefaults(request contracts.InstallRequest, active contracts.ResolvedInstallPlan) contracts.InstallRequest {
	requestHadMarketplaceSources := request.MarketplaceSources != nil
	_, requestHadMarketplaceValue := request.Values["marketplace.sources"]
	if request.Platform.Version == "" && request.Platform.Channel == "" {
		if active.PlatformChannel != "" {
			request.Platform.Channel = contracts.Channel(active.PlatformChannel)
		} else if active.Request.Platform.Channel != "" {
			request.Platform.Channel = active.Request.Platform.Channel
		}
	}
	if request.ServiceProfile == "" && active.Request.ServiceProfile != "" {
		request.ServiceProfile = active.Request.ServiceProfile
	}
	if request.Components == nil && request.ServiceProfile != "client" && active.Request.Components != nil {
		components := make([]string, len(*active.Request.Components))
		copy(components, *active.Request.Components)
		request.Components = &components
	}
	if len(active.Request.ServiceTransportURLs) > 0 {
		if request.ServiceTransportURLs == nil {
			request.ServiceTransportURLs = map[string]string{}
		}
		for id, endpoint := range active.Request.ServiceTransportURLs {
			if _, supplied := request.ServiceTransportURLs[id]; !supplied {
				request.ServiceTransportURLs[id] = endpoint
			}
		}
	}
	if len(active.Request.Values) > 0 {
		if request.Values == nil {
			request.Values = map[string]string{}
		}
		for id, value := range active.Request.Values {
			if _, supplied := request.Values[id]; !supplied && (id != "marketplace.sources" || !requestHadMarketplaceSources) {
				request.Values[id] = value
			}
		}
	}
	if previous := active.Request.MarketplaceSources; previous != nil && !requestHadMarketplaceValue {
		current := request.MarketplaceSources
		if current == nil {
			copy := *previous
			request.MarketplaceSources = &copy
		} else {
			merged := *current
			if merged.RegistryURL == "" {
				merged.RegistryURL = previous.RegistryURL
			}
			if sameMarketplaceOrigin(merged.RegistryURL, previous.RegistryURL) {
				if merged.SigningPublicKeyEnv == "" && merged.SigningPublicKey == "" {
					merged.SigningPublicKeyEnv = previous.SigningPublicKeyEnv
					merged.SigningPublicKey = previous.SigningPublicKey
				}
				if merged.RegistryTokenEnv == "" && sameRegistrySigningIdentity(merged, *previous) {
					merged.RegistryTokenEnv = previous.RegistryTokenEnv
				}
			}
			if merged.NpmURL == "" {
				merged.NpmURL = previous.NpmURL
			}
			request.MarketplaceSources = &merged
		}
	}
	return request
}

func sameMarketplaceOrigin(left, right string) bool {
	return sameMarketplaceRegistryIdentity(left, right)
}

func canonicalKeyFingerprintSafe(rawPEM string) (string, bool) {
	canonicalPEM, err := contracts.CanonicalizeEd25519PublicKeyPEM(rawPEM)
	if err != nil {
		return "", false
	}
	return contracts.Ed25519KeyFingerprint(canonicalPEM), true
}

func sameRegistrySigningIdentity(current, previous contracts.MarketplaceSources) bool {
	if current.SigningPublicKey != "" || previous.SigningPublicKey != "" {
		if current.SigningPublicKey == "" || previous.SigningPublicKey == "" {
			return false
		}
		currFP, currOK := canonicalKeyFingerprintSafe(current.SigningPublicKey)
		prevFP, prevOK := canonicalKeyFingerprintSafe(previous.SigningPublicKey)
		return currOK && prevOK && currFP == prevFP
	}
	return current.SigningPublicKeyEnv != "" && current.SigningPublicKeyEnv == previous.SigningPublicKeyEnv
}

func mergeExplicitMarketplaceSources(request contracts.InstallRequest, explicit *contracts.MarketplaceSources) contracts.InstallRequest {
	if explicit == nil {
		return request
	}
	merged := contracts.MarketplaceSources{}
	if request.MarketplaceSources != nil {
		merged = *request.MarketplaceSources
	}
	if explicit.RegistryURL != "" {
		if merged.RegistryURL != "" && !sameMarketplaceOrigin(explicit.RegistryURL, merged.RegistryURL) {
			merged.SigningPublicKeyEnv = ""
			merged.SigningPublicKey = ""
			merged.RegistryTokenEnv = ""
		}
		merged.RegistryURL = explicit.RegistryURL
	}
	if explicit.SigningPublicKeyEnv != "" {
		if merged.SigningPublicKeyEnv != explicit.SigningPublicKeyEnv || merged.SigningPublicKey != "" {
			merged.RegistryTokenEnv = ""
		}
		merged.SigningPublicKeyEnv = explicit.SigningPublicKeyEnv
		merged.SigningPublicKey = ""
	}
	if explicit.SigningPublicKey != "" {
		prevFP, prevOK := canonicalKeyFingerprintSafe(merged.SigningPublicKey)
		nextFP, nextOK := canonicalKeyFingerprintSafe(explicit.SigningPublicKey)
		if !prevOK || !nextOK || prevFP != nextFP {
			merged.RegistryTokenEnv = ""
		}
		merged.SigningPublicKey = explicit.SigningPublicKey
		merged.SigningPublicKeyEnv = ""
	}
	if explicit.RegistryTokenEnv != "" {
		merged.RegistryTokenEnv = explicit.RegistryTokenEnv
	}
	if explicit.NpmURL != "" {
		merged.NpmURL = explicit.NpmURL
	}
	request.MarketplaceSources = &merged
	return request
}

func isLoopbackURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Hostname() == "" {
		return false
	}
	hostname := parsed.Hostname()
	if strings.EqualFold(hostname, "localhost") {
		return true
	}
	ip := net.ParseIP(hostname)
	return ip != nil && ip.IsLoopback()
}

func dropStaleLoopbackMarketplace(request contracts.InstallRequest) contracts.InstallRequest {
	if request.MarketplaceSources != nil && isLoopbackURL(request.MarketplaceSources.NpmURL) {
		copy := *request.MarketplaceSources
		copy.NpmURL = ""
		if copy.RegistryURL == "" && copy.SigningPublicKeyEnv == "" && copy.RegistryTokenEnv == "" {
			request.MarketplaceSources = nil
		} else {
			request.MarketplaceSources = &copy
		}
	}
	if raw, ok := request.Values["marketplace.sources"]; ok {
		var entries []map[string]any
		if err := json.Unmarshal([]byte(raw), &entries); err == nil {
			filtered := make([]map[string]any, 0, len(entries))
			removed := false
			for _, entry := range entries {
				kind, _ := entry["kind"].(string)
				endpoint, _ := entry["url"].(string)
				if kind == "npm" && isLoopbackURL(endpoint) {
					removed = true
					continue
				}
				filtered = append(filtered, entry)
			}
			if removed {
				if len(filtered) == 0 {
					delete(request.Values, "marketplace.sources")
				} else if encoded, marshalErr := json.Marshal(filtered); marshalErr == nil {
					request.Values["marketplace.sources"] = string(encoded)
				}
			}
		}
	}
	return request
}

func isMutuallyExclusivePlatformFlags(input planInput, field, message string) bool {
	return field == "platform" &&
		strings.Contains(message, "cannot specify both version and channel") &&
		strings.TrimSpace(input.Direct.PlatformVersion) != "" &&
		strings.TrimSpace(input.Direct.PlatformChannel) != ""
}

const mutuallyExclusivePlatformFlagsHint = "Pass either --platform-channel <channel> or --platform-version <version>, not both, then retry."

func preferredRefreshSelector(input planInput) contracts.VersionSelector {
	if version := strings.TrimSpace(input.Direct.PlatformVersion); version != "" {
		return contracts.VersionSelector{Version: version}
	}
	if channel := strings.TrimSpace(input.Direct.PlatformChannel); channel != "" {
		return contracts.VersionSelector{Channel: contracts.Channel(channel)}
	}
	return contracts.VersionSelector{}
}

func resolveRefreshSelector(input planInput, config installConfig, baseRequest *contracts.InstallRequest, activeRootCandidate string) contracts.VersionSelector {
	var selector contracts.VersionSelector
	if baseRequest != nil {
		selector = baseRequest.Platform
	}
	if input.ConfigFile != "" && config.Platform != nil {
		version := strings.TrimSpace(config.Platform.Version)
		channel := contracts.Channel(strings.TrimSpace(string(config.Platform.Channel)))
		if version != "" && channel != "" {
			selector = contracts.VersionSelector{Version: version, Channel: channel}
		} else if version != "" {
			selector = contracts.VersionSelector{Version: version}
		} else if channel != "" {
			selector = contracts.VersionSelector{Channel: channel}
		}
	}
	if cli := preferredRefreshSelector(input); cli.Version != "" || cli.Channel != "" {
		selector = cli
	}
	if selector.Version == "" && selector.Channel == "" {
		selector.Channel = contracts.ChannelStable
		if activeRootCandidate != "" {
			if activeRoot, activeErr := activePlatformRoot(activeRootCandidate); activeErr == nil {
				if active, readErr := receipt.Read(activeRoot); readErr == nil {
					if active.Plan.PlatformChannel != "" {
						selector.Channel = contracts.Channel(active.Plan.PlatformChannel)
					} else if active.Plan.Request.Platform.Channel != "" {
						selector.Channel = active.Plan.Request.Platform.Channel
					}
				}
			}
		}
	}
	return selector
}

// resolvePlan performs the shared, read-only request and release resolution
// used by plan, apply, update, and install. The caller owns operation-specific
// validation and mutation after resolution.
func resolvePlan(input planInput) (resolvedPlan, *diag.Diag) {
	explicitIndex := input.Index != ""
	if input.Index == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "the home directory could not be determined", "set HOME or pass --index", err)
		}
		input.Index = savedReleaseIndex(home)
	}
	if input.ScenarioID != "" && input.Preset != "" {
		return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "cannot specify both --preset and --scenario", "Pass either --preset <id> or --scenario <id>, not both, then retry.", nil)
	}
	var config installConfig
	if input.ConfigFile != "" {
		var configErr error
		config, configErr = readInstallConfig(input.ConfigFile)
		if configErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "install config could not be read", "supply a valid JSON or YAML config containing declared install fields and Marketplace source settings", configErr)
		}
	}
	if input.RequestFile == "" && input.Request == nil && strings.TrimSpace(input.Direct.PlatformRoot) == "" && strings.TrimSpace(config.PlatformRoot) == "" {
		resolvedRoot, resolveDiag := resolvePlatformRoot("", input.Executable)
		if resolveDiag != nil {
			return resolvedPlan{}, resolveDiag
		}
		if resolvedRoot == "" {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "--index and either --input, --config with platformRoot, or --platform-root are required", "pass immutable release index plus V2 request JSON, declarative config with platformRoot, or direct CI flags", nil)
		}
		input.Direct.PlatformRoot = resolvedRoot
	}
	// Decode --input before deciding whether to refresh the saved release index
	// so explicit platform selectors and "source": "offline" in the request or
	// config are honored before any network access occurs.
	registryRoot := input.Direct.PlatformRoot
	var requestData []byte
	var baseRequest *contracts.InstallRequest
	if input.Request != nil {
		baseRequest = input.Request
		registryRoot = input.Request.PlatformRoot
	} else if input.RequestFile != "" {
		var readErr error
		requestData, readErr = readRequest(input.RequestFile)
		if readErr != nil {
			return resolvedPlan{}, failure("KB_INSTALL_INPUT_REQUIRED", "request could not be read", "supply a readable V2 request JSON file", readErr)
		}
		decoded, decodeErr := transport.DecodeRequest(requestData)
		if decodeErr != nil {
			var validation *contracts.RequestValidationError
			if errors.As(decodeErr, &validation) {
				diagnostic := validation.Diagnostic()
				setRequestRetryHint(diagnostic, input, validation.Field)
				return resolvedPlan{}, diagnostic
			}
			return resolvedPlan{}, failure(contracts.CodeIncompatibleComponents, "request could not be read", "supply a readable V2 request JSON file", decodeErr)
		}
		// Keep the raw (unnormalized) request for refresh selector and offline
		// detection so omitted platform.channel/version stays empty instead of
		// defaulting to "stable" before consulting the active receipt.
		rawRequest, rawErr := transport.DecodeRequestRaw(requestData)
		if rawErr == nil {
			baseRequest = &rawRequest
		} else {
			baseRequest = &decoded
		}
		registryRoot = decoded.PlatformRoot
	}
	if strings.TrimSpace(config.PlatformRoot) != "" {
		registryRoot = strings.TrimSpace(config.PlatformRoot)
	}
	if strings.TrimSpace(input.Direct.PlatformRoot) != "" {
		registryRoot = strings.TrimSpace(input.Direct.PlatformRoot)
	}
	effectiveSource := contracts.ArtifactSource("")
	if baseRequest != nil {
		effectiveSource = baseRequest.Source
	}
	if input.ConfigFile != "" && strings.TrimSpace(string(config.Source)) != "" {
		effectiveSource = contracts.ArtifactSource(strings.TrimSpace(string(config.Source)))
	}
	if input.Direct.Offline {
		effectiveSource = contracts.SourceOffline
	}
	effectiveOffline := effectiveSource == contracts.SourceOffline
	binarySource, sourceErr := selectBinarySource(input.Direct.BinarySource)
	if sourceErr != nil {
		return resolvedPlan{}, failure(contracts.CodeInputRequired, "binary source is invalid", "Pass an HTTP(S) base URL without credentials using --binary-source or set "+artifacts.BinarySourceEnv+", then rerun the command.", sourceErr)
	}
	source, err := loadReleaseIndexWithV3Cache(input.Index, explicitIndex)
	ledgerInstallRoot := ""
	if registryRoot != "" {
		if layout, layoutErr := versionroot.ForPlatformPath(registryRoot); layoutErr == nil {
			ledgerInstallRoot = layout.InstallRoot()
		}
	}
	var verifiedV3 *catalog.VerifiedV3Chain
	if err != nil {
		if !explicitIndex && !effectiveOffline && binarySource != "" {
			selector := resolveRefreshSelector(input, config, baseRequest, registryRoot)
			refreshed, chain, refreshErr := refreshSavedReleaseIndexForRoot(input.Index, binarySource, selector, releaseIndexFallbackBaseURL, ledgerInstallRoot)
			if refreshErr == nil {
				source = refreshed
				verifiedV3 = chain
				err = nil
			} else {
				hint := fmt.Sprintf("Auto-refresh from %s failed (%s). Pass a valid --index file or check network access.", binarySource, refreshErr.Error())
				failure := indexFailure(err, hint)
				failure.Hint = hint
				return resolvedPlan{}, failure
			}
		}
		if err != nil {
			return resolvedPlan{}, indexFailure(err, "supply a valid immutable V2 release index")
		}
	} else if !explicitIndex && !effectiveOffline && binarySource != "" {
		selector := resolveRefreshSelector(input, config, baseRequest, registryRoot)
		mustRefresh := input.Operation == "update" ||
			((selector.Version != "" || selector.Channel != "") && !catalogHasPlatformSelector(source, selector))
		if mustRefresh {
			refreshed, chain, refreshErr := refreshSavedReleaseIndexForRoot(input.Index, binarySource, selector, releaseIndexFallbackBaseURL, ledgerInstallRoot)
			if refreshErr != nil {
				hint := fmt.Sprintf("Auto-refresh from %s failed (%s). Pass a valid --index file, pass --offline to use the cached index, or check network access.", binarySource, refreshErr.Error())
				failure := indexFailure(refreshErr, hint)
				failure.Hint = hint
				return resolvedPlan{}, failure
			}
			source = refreshed
			verifiedV3 = chain
		}
	}
	indexData, _ := os.ReadFile(input.Index)
	indexSignature, _ := os.ReadFile(input.Index + ".sig")
	partialResolved := resolvedPlan{
		Catalog:           source,
		IndexPath:         input.Index,
		IndexData:         indexData,
		IndexSignature:    indexSignature,
		BinarySource:      binarySource,
		Offline:           effectiveOffline,
		VerifiedV3:        verifiedV3,
		LedgerInstallRoot: ledgerInstallRoot,
	}
	explicitRegistryFlag := strings.TrimSpace(input.Direct.Registry)
	explicitRegistryEnv := strings.TrimSpace(os.Getenv(CreateRegistryEnv))
	ambientRegistry := os.Getenv("npm_config_registry")
	if ambientRegistry == "" {
		ambientRegistry = os.Getenv("NPM_CONFIG_REGISTRY")
	}
	registrySource := explicitRegistryFlag
	registryOverride := ""
	registryIsExplicit := false
	marketplaceNpmFromPackageRegistry := explicitRegistryFlag != "" || (input.Operation == "update" && explicitRegistryEnv != "")
	marketplaceNpmURL := ""
	var activePlan *contracts.ResolvedInstallPlan
	if registrySource != "" {
		registryOverride = registrySource
		registryIsExplicit = true
	} else if explicitRegistryEnv != "" {
		registrySource = explicitRegistryEnv
		registryOverride = explicitRegistryEnv
		registryIsExplicit = true
		if input.Operation != "update" {
			marketplaceNpmFromPackageRegistry = true
		}
	} else if input.Operation != "update" {
		registrySource = ambientRegistry
	}
	if registryRoot != "" && (registrySource == "" || input.Operation == "update" || explicitRegistryFlag == "") {
		activeRoot, activeErr := activePlatformRoot(registryRoot)
		if activeErr == nil {
			active, readErr := receipt.Read(activeRoot)
			if readErr != nil {
				return resolvedPlan{}, failure(contracts.CodeReceiptUnavailable, "recorded registry could not be read", "Inspect the install receipt and rerun the command.", readErr)
			}
			activePlan = &active.Plan
			if input.Operation != "update" && registrySource == "" {
				registrySource = active.Plan.Registry
			}
			if explicitRegistryFlag == "" && !(input.Operation == "update" && explicitRegistryEnv != "") {
				marketplaceNpmURL = active.Plan.MarketplaceNpmURL
			}
		} else if !errors.Is(activeErr, versionroot.ErrPlatformNotInstalled) {
			return resolvedPlan{}, unsupportedPlatformLayout(registryRoot, activeErr)
		}
	}
	explicitNonLoopbackRegistry := explicitRegistryFlag != "" && !isLoopbackURL(explicitRegistryFlag)
	legacyNonExplicitReceipt := activePlan != nil && !activePlan.RegistryIsExplicit && strings.TrimSpace(activePlan.ResolvedRegistry) == ""
	switchedToStable := activePlan != nil &&
		strings.EqualFold(strings.TrimSpace(input.Direct.PlatformChannel), string(contracts.ChannelStable)) &&
		activePlan.PlatformChannel != string(contracts.ChannelStable) &&
		activePlan.Request.Platform.Channel != contracts.ChannelStable
	var bundleNpmURL string
	var hasBundleNpm bool
	var sameChannel bool
	var userSources *userStateMarketplaceSources
	if input.Operation == "update" {
		targetSelector := resolveRefreshSelector(input, config, baseRequest, registryRoot)
		targetChannel := targetSelectorChannel(source, targetSelector)
		activeChannel := ""
		if activePlan != nil {
			if activePlan.PlatformChannel != "" {
				activeChannel = activePlan.PlatformChannel
			} else if activePlan.Request.Platform.Channel != "" {
				activeChannel = string(activePlan.Request.Platform.Channel)
			}
		}
		sameChannel = activeChannel != "" && targetChannel != "" && strings.EqualFold(activeChannel, string(targetChannel))
		var bundleErr error
		bundleNpmURL, hasBundleNpm, bundleErr = targetBundleNpmMarketplaceSourceURL(source, targetSelector)
		if bundleErr != nil {
			var regErr *registrySourceConfigError
			if errors.As(bundleErr, &regErr) && regErr.reason != "" {
				diagErr := contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "target platform marketplace.sources is invalid", "Use a release index with an unambiguous single npm marketplace source.", bundleErr)
				diagErr.Meta = map[string]any{"field": "marketplace.sources", "reason": regErr.reason}
				return resolvedPlan{}, diagErr
			}
			return resolvedPlan{}, failure(contracts.CodeReleaseIndexInvalid, "target platform marketplace.sources is invalid", "Use a release index with an unambiguous single npm marketplace source.", bundleErr)
		}
		var userErr error
		userSources, userErr = readUserStateMarketplaceSources(registryRoot)
		if userErr != nil {
			var regErr *registrySourceConfigError
			if errors.As(userErr, &regErr) && regErr.reason != "" {
				diagErr := contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "user marketplace configuration in state/kb.config.jsonc is invalid", "Fix or remove invalid marketplace.sources entries in state/kb.config.jsonc, then rerun `kb-create update`.", userErr)
				diagErr.Meta = map[string]any{"field": "marketplace.sources", "reason": regErr.reason}
				return resolvedPlan{}, diagErr
			}
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "user marketplace configuration in state/kb.config.jsonc is invalid", "Fix or remove invalid marketplace.sources entries in state/kb.config.jsonc, then rerun `kb-create update`.", userErr)
		}
		// Precedence during update:
		// 1. --registry flag
		// 2. KB_CREATE_REGISTRY env var (ambient npm_config_registry/NPM_CONFIG_REGISTRY ignored)
		// 3. Persisted intentional user RegistryOverride from active receipt
		// 4. Target platform bundle's declared single npm marketplace source URL
		// 5. Active installation registry when staying on the same channel
		// 6. Sealed index tarball URLs (leave registrySource empty so resolve.go
		//    preserves item.Tarball instead of overriding with a public default)
		if registrySource == "" {
			if override, ok := persistedRegistryOverride(activePlan); ok && !(legacyNonExplicitReceipt && switchedToStable && isLoopbackURL(override)) {
				registrySource = override
				registryOverride = override
				registryIsExplicit = true
			} else if hasBundleNpm {
				registrySource = bundleNpmURL
			} else if sameChannel && activePlan != nil && strings.TrimSpace(activePlan.Registry) != "" {
				registrySource = strings.TrimSpace(activePlan.Registry)
			}
		}
		if !registryIsExplicit && input.Direct.MarketplaceNpmURL == "" && isChannelManagedRegistry(marketplaceNpmURL) {
			if !sameChannel || (hasBundleNpm && !sameMarketplaceRegistryIdentity(marketplaceNpmURL, bundleNpmURL)) {
				marketplaceNpmURL = ""
			}
		}
	}
	// Resolve registry intent ONCE: when an explicit or persisted RegistryOverride
	// is active, apply it consistently to BOTH platform artifacts and Marketplace
	// npm resolution unless an explicit --marketplace-npm-url was supplied.
	if registryIsExplicit && registryOverride != "" && input.Direct.MarketplaceNpmURL == "" {
		marketplaceNpmFromPackageRegistry = true
	}
	// Never let loopback heuristics drop an intentional persisted RegistryOverride.
	// Only apply legacy loopback cleanup for genuinely legacy non-explicit receipts
	// switching to stable, or when overridden by an explicit non-loopback --registry.
	dropLoopbackMarketplace := input.Operation == "update" && input.Direct.MarketplaceNpmURL == "" &&
		(explicitNonLoopbackRegistry || (legacyNonExplicitReceipt && switchedToStable && explicitRegistryFlag == "" && explicitRegistryEnv == ""))
	if dropLoopbackMarketplace {
		if isLoopbackURL(marketplaceNpmURL) {
			marketplaceNpmURL = ""
		}
		if legacyNonExplicitReceipt && switchedToStable && explicitRegistryFlag == "" && explicitRegistryEnv == "" && isLoopbackURL(registrySource) {
			registrySource = DefaultPackageRegistry
			if hasBundleNpm {
				registrySource = bundleNpmURL
			}
			registryOverride = ""
			registryIsExplicit = false
			marketplaceNpmFromPackageRegistry = false
		}
	}
	registrySource, registryErr := artifacts.NormalizeSourceURL(registrySource)
	if registryErr != nil {
		return resolvedPlan{}, failure(contracts.CodeInputRequired, "registry source is invalid", "Pass --registry or set "+CreateRegistryEnv+", then rerun the command.", registryErr)
	}
	if registryOverride != "" {
		registryOverride, registryErr = artifacts.NormalizeSourceURL(registryOverride)
		if registryErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "registry source is invalid", "Pass --registry or set "+CreateRegistryEnv+", then rerun the command.", registryErr)
		}
	}
	planOptions := resolve.Options{
		LauncherVersion:                   buildVersion,
		ProjectRootSelection:              input.Operation != "update",
		BinarySource:                      binarySource,
		Registry:                          registrySource,
		RegistryOverride:                  registryOverride,
		RegistryIsExplicit:                registryIsExplicit,
		MarketplaceNpmFromPackageRegistry: marketplaceNpmFromPackageRegistry,
		MarketplaceNpmURL:                 marketplaceNpmURL,
	}
	if input.Operation == "update" {
		planOptions.Operation = resolve.OperationUpdate
	}
	var userMergeErr error
	updateRequestDefaults := func(request contracts.InstallRequest) contracts.InstallRequest {
		npmOverrideActive := registryIsExplicit || explicitRegistryFlag != "" || explicitRegistryEnv != "" || input.Direct.MarketplaceNpmURL != ""
		if input.Operation == "update" && userSources != nil && userSources.HasNpm && isChannelManagedRegistry(userSources.NpmURL) && !npmOverrideActive {
			targetNpm := userSources.NpmURL
			if hasBundleNpm {
				targetNpm = bundleNpmURL
			}
			resolved := targetNpm
			planOptions.ResolvedMarketplaceNpmURL = &resolved
		}
		if input.Operation != "update" || activePlan == nil {
			if input.Operation == "update" && userSources != nil {
				merged, err := mergeUserStateMarketplaceSources(request, userSources, npmOverrideActive)
				if err != nil {
					userMergeErr = err
				}
				return merged
			}
			return request
		}
		_, hasMarketplaceValue := request.Values["marketplace.sources"]
		if !npmOverrideActive && request.MarketplaceSources == nil && !hasMarketplaceValue && input.Direct.MarketplaceNpmURL == "" && marketplaceNpmURL != "" && (userSources == nil || !userSources.HasNpm) {
			// Carry the effective fallback forward as a plan value. Writing it into
			// the request would give it explicit precedence over future --registry.
			planOptions.ResolvedMarketplaceNpmURL = &marketplaceNpmURL
		}
		updated := mergeUpdateRequestDefaults(request, *activePlan)
		if input.Operation == "update" && updated.MarketplaceSources != nil && isChannelManagedRegistry(updated.MarketplaceSources.NpmURL) && (!sameChannel || (hasBundleNpm && !sameMarketplaceRegistryIdentity(updated.MarketplaceSources.NpmURL, bundleNpmURL))) {
			copy := *updated.MarketplaceSources
			copy.NpmURL = ""
			updated.MarketplaceSources = &copy
		}
		if userSources != nil {
			var err error
			updated, err = mergeUserStateMarketplaceSources(updated, userSources, npmOverrideActive)
			if err != nil {
				userMergeErr = err
			}
		}
		if dropLoopbackMarketplace {
			updated = dropStaleLoopbackMarketplace(updated)
		}
		return updated
	}
	userMergeDiag := func(err error) *diag.Diag {
		var regErr *registrySourceConfigError
		if errors.As(err, &regErr) && regErr.reason != "" {
			diagErr := contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "user marketplace configuration in state/kb.config.jsonc is ambiguous", "Keep a single matching registry entry or specify the intended Registry identity, then rerun `kb-create update`.", err)
			diagErr.Meta = map[string]any{"field": "marketplace.sources", "reason": regErr.reason}
			return diagErr
		}
		return failure(contracts.CodeInputRequired, "user marketplace configuration in state/kb.config.jsonc is ambiguous", "Keep a single matching registry entry or specify the intended Registry identity, then rerun `kb-create update`.", err)
	}
	var response transport.PlanResponse
	var pendingScenario *compiledScenarioState
	if input.Request != nil {
		request := updateRequestDefaults(*input.Request)
		if input.ConfigFile != "" {
			request, err = mergeInstallConfig(request, config)
			if err != nil {
				return resolvedPlan{}, failure(contracts.CodeInputRequired, "install config is invalid", "correct the declared config values and retry", err)
			}
			request, err = mergeExplicitCLIRequest(request, input.Direct, input.Direct.marketplaceSources())
			if err != nil {
				return resolvedPlan{}, explicitCLIFailure(err, input)
			}
		} else if input.Operation == "update" {
			request = mergeExplicitMarketplaceSources(request, input.Direct.marketplaceSources())
		}
		data, marshalErr := json.Marshal(request)
		if marshalErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "install request could not be encoded", "correct direct CI flags or provide --input", marshalErr)
		}
		response = transport.PlanWith(data, source, planOptions)
	} else if input.RequestFile != "" {
		request, decodeErr := transport.DecodeRequestRaw(requestData)
		if decodeErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "request could not be read", "supply a V2 request or saved kb-create plan JSON", decodeErr)
		}
		if input.Operation != "update" {
			request, decodeErr = request.Normalize()
			if decodeErr != nil {
				var validation *contracts.RequestValidationError
				if errors.As(decodeErr, &validation) {
					diagnostic := validation.Diagnostic()
					setRequestRetryHint(diagnostic, input, validation.Field)
					return resolvedPlan{}, diagnostic
				}
				return resolvedPlan{}, failure(contracts.CodeInputRequired, "request could not be read", "supply a V2 request or saved kb-create plan JSON", decodeErr)
			}
		}
		request = updateRequestDefaults(request)
		if input.ConfigFile != "" {
			request, err = mergeInstallConfig(request, config)
			if err != nil {
				return resolvedPlan{}, failure(contracts.CodeInputRequired, "install config is invalid", "correct the declared config values and retry", err)
			}
			request, err = mergeExplicitCLIRequest(request, input.Direct, input.Direct.marketplaceSources())
			if err != nil {
				return resolvedPlan{}, explicitCLIFailure(err, input)
			}
		} else if input.Operation == "update" {
			request = mergeExplicitMarketplaceSources(request, input.Direct.marketplaceSources())
		}
		if input.Operation != "update" && (strings.TrimSpace(config.ProjectRoot) != "" || strings.TrimSpace(input.Direct.ProjectRoot) != "") && request.ProjectRoot != "" {
			request.ProjectRoot, err = contracts.ValidateProjectSelection(request.ProjectRoot)
			if err != nil {
				return resolvedPlan{}, explicitCLIFailure(err, input)
			}
		}
		data, marshalErr := json.Marshal(request)
		if marshalErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "request could not be encoded", "correct the request JSON, then retry", marshalErr)
		}
		response = transport.PlanWith(data, source, planOptions)
	} else {
		direct := input.Direct
		var marketplaceSources *contracts.MarketplaceSources
		if input.Operation == "update" {
			marketplaceSources = direct.marketplaceSources()
			direct.MarketplaceRegistryURL = ""
			direct.MarketplaceSigningKeyEnv = ""
			direct.MarketplaceTokenEnv = ""
			direct.MarketplaceNpmURL = ""
		}
		if direct.PlatformRoot == "" && strings.TrimSpace(config.PlatformRoot) != "" {
			direct.PlatformRoot = strings.TrimSpace(config.PlatformRoot)
		}
		var request contracts.InstallRequest
		var requestErr error
		if input.ConfigFile != "" {
			// Preserve precedence: active plan defaults < --config < explicit CLI flags < Normalize().
			base := contracts.InstallRequest{Schema: contracts.RequestSchema, PlatformRoot: registryRoot}
			request = updateRequestDefaults(base)
			if input.Operation != "update" && strings.TrimSpace(config.ProjectRoot) != "" && strings.TrimSpace(input.Direct.ProjectRoot) == "" {
				// Validated below after CLI overrides so an explicit --project-root wins.
			}
		} else {
			request, requestErr = direct.normalize()
			if requestErr != nil {
				return resolvedPlan{}, explicitCLIFailure(requestErr, input)
			}
			if input.Operation == "update" {
				// direct.normalize() replaces omitted Components with [], omitted
				// ServiceProfile with "default", and omitted Platform.Channel with
				// "stable"; restore nil/empty so update inherits the active receipt.
				if direct.Components == nil {
					request.Components = nil
				}
				if strings.TrimSpace(direct.ServiceProfile) == "" {
					request.ServiceProfile = ""
				}
				if strings.TrimSpace(direct.PlatformVersion) == "" && strings.TrimSpace(direct.PlatformChannel) == "" {
					request.Platform.Channel = ""
				}
			}
			request = updateRequestDefaults(request)
			request = mergeExplicitMarketplaceSources(request, marketplaceSources)
		}
		if input.ConfigFile == "" && input.Operation != "update" && request.ProjectRoot != "" {
			request.ProjectRoot, requestErr = contracts.ValidateProjectSelection(request.ProjectRoot)
			if requestErr != nil {
				return resolvedPlan{}, explicitCLIFailure(requestErr, input)
			}
		}
		if input.ScenarioID != "" || input.Preset != "" {
			if failure := validateInstallTarget(request.PlatformRoot); failure != nil {
				return resolvedPlan{}, failure
			}
		}
		if input.Preset != "" {
			preset, ok := scenario.LookupPreset(input.Preset)
			if !ok {
				return resolvedPlan{}, failure(contracts.CodeWizardInputInvalid, fmt.Sprintf("preset %q is not available", input.Preset), "Choose one of: "+strings.Join(scenario.PresetIDs(), ", ")+".", nil)
			}
			var extraAnswers map[string]json.RawMessage
			if input.Answers != "" {
				if err := json.Unmarshal([]byte(input.Answers), &extraAnswers); err != nil {
					return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "preset answers could not be decoded", "pass a valid JSON object to --scenario-answers", err)
				}
			}
			if input.Direct.Components == nil && input.ConfigFile == "" {
				request.Components = nil
			}
			compiledRequest, compileErr := scenario.CompilePreset(preset, request, extraAnswers)
			if compileErr != nil {
				return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "preset could not be compiled", "inspect preset answers and manifest requirements", compileErr)
			}
			request = compiledRequest
		} else if input.ScenarioID != "" {
			ids, idsErr := scenario.IDs()
			if idsErr != nil {
				return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "scenario catalog could not be read", "reinstall kb-create", idsErr)
			}
			if !slices.Contains(ids, input.ScenarioID) {
				return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "unknown scenario", "Pass --scenario with one of: "+strings.Join(ids, ", "), nil)
			}
			compiledRequest, compiled, compileErr := compileScenario(input.ScenarioID, input.Answers, input.Resume, request)
			request, requestErr = compiledRequest, compileErr
			if requestErr != nil {
				var staging *versionroot.OwnershipStagingArtifactError
				if errors.Is(requestErr, versionroot.ErrOwnershipPublicationConflict) || errors.As(requestErr, &staging) {
					return resolvedPlan{}, unsupportedPlatformLayout(request.PlatformRoot, requestErr)
				}
				return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "scenario could not be compiled", "inspect scenario answers and manifest requirements", requestErr)
			}
			pendingScenario = &compiled
		}
		if input.ConfigFile != "" {
			request, requestErr = mergeInstallConfig(request, config)
			if requestErr != nil {
				return resolvedPlan{}, failure(contracts.CodeInputRequired, "install config is invalid", "correct the declared config values and retry", requestErr)
			}
			cliMarketplace := direct.marketplaceSources()
			if input.Operation == "update" {
				cliMarketplace = marketplaceSources
			}
			request, requestErr = mergeExplicitCLIRequest(request, direct, cliMarketplace)
			if requestErr != nil {
				return resolvedPlan{}, explicitCLIFailure(requestErr, input)
			}
			if input.Operation != "update" && request.ProjectRoot != "" {
				request.ProjectRoot, requestErr = contracts.ValidateProjectSelection(request.ProjectRoot)
				if requestErr != nil {
					return resolvedPlan{}, explicitCLIFailure(requestErr, input)
				}
			}
		}
		data, marshalErr := json.Marshal(request)
		if marshalErr != nil {
			return resolvedPlan{}, failure(contracts.CodeInputRequired, "direct request is invalid", "correct direct CI flags or provide --input", marshalErr)
		}
		directOptions := planOptions
		directOptions.ProjectRootSelection = false
		response = transport.PlanWith(data, source, directOptions)
	}
	if userMergeErr != nil {
		return resolvedPlan{}, userMergeDiag(userMergeErr)
	}
	if !response.OK {
		if response.Error != nil {
			if field, ok := response.Error.Meta["field"].(string); ok {
				setRequestRetryHint(response.Error, input, field)
			}
		}
		return partialResolved, response.Error
	}
	if err := validateConfigValues(response.Plan.Request, response.Plan.Artifacts); err != nil {
		return resolvedPlan{}, failure(contracts.CodeInputRequired, "install config contains an unsafe value", "use typed Marketplace source settings and the manifest-declared secret environment reference", err)
	}
	state, err := host.StateHome(response.Plan.Request.PlatformRoot)
	if err != nil {
		return resolvedPlan{}, asDiag(err)
	}
	if response.Plan.Host != nil && planHasGateway(*response.Plan) {
		root := response.Plan.Request.PlatformRoot
		activeRoot, layoutErr := activePlatformRoot(root)
		installed := layoutErr == nil
		if layoutErr != nil && !errors.Is(layoutErr, versionroot.ErrPlatformNotInstalled) {
			return resolvedPlan{}, unsupportedPlatformLayout(root, layoutErr)
		}
		registry := gateway.Registry{}
		known := make([]gateway.Root, 0, len(input.KnownGateways))
		for _, candidate := range input.KnownGateways {
			if candidate.PlatformRoot == "" || gateway.SameInstallation(candidate.PlatformRoot, root) {
				continue
			}
			candidateLayout, ownerErr := versionroot.ForPlatformPath(candidate.PlatformRoot)
			if ownerErr == nil {
				ownerErr = candidateLayout.ValidateFast()
			}
			if ownerErr == nil {
				candidateRoot := filepath.Clean(candidateLayout.PlatformRoot())
				if slices.ContainsFunc(known, func(existing gateway.Root) bool {
					return gateway.SameInstallation(existing.PlatformRoot, candidateRoot)
				}) {
					continue
				}
				activeOwner, readErr := receipt.Read(candidateRoot)
				if readErr != nil {
					continue
				}
				if ownerURL := recordedGatewayURL(activeOwner); ownerURL != "" && activeOwner.InstallationID != "" {
					known = append(known, gateway.Root{PlatformRoot: candidateRoot, InstallationID: activeOwner.InstallationID, URL: ownerURL})
				}
			}
		}
		requestedURL := response.Plan.Request.GatewayURL
		if installed && requestedURL == "" {
			if active, activeErr := receipt.Read(activeRoot); activeErr == nil {
				requestedURL = recordedGatewayURL(active)
			}
		}
		defaultURL, originErr := gateway.OriginFromHealthURL(response.Plan.Host.HealthURL)
		if originErr != nil {
			return resolvedPlan{}, contracts.HostSpecDiagnostic("the release Gateway address is invalid", "select a release with a valid loopback Gateway health URL", originErr.Error(), originErr)
		}
		selectedURL, allocErr := registry.AllocateWithKnown(root, defaultURL, requestedURL, known, response.Plan.ServiceGraph)
		if allocErr != nil {
			return resolvedPlan{}, asDiag(allocErr)
		}
		claimant, claimed, claimErr := registry.ClaimantAmong(root, selectedURL, known)
		if claimErr != nil {
			return resolvedPlan{}, asDiag(claimErr)
		}
		if claimed {
			if running := host.GatewayResourceConflict(selectedURL, input.Operation, claimant.PlatformRoot); running != nil {
				return resolvedPlan{}, running
			}
			diagnostic, diagnosticErr := gatewayAddressClaimConflict(selectedURL, claimant.PlatformRoot, input.Operation)
			if diagnosticErr != nil {
				return resolvedPlan{}, contracts.HostSpecDiagnostic("the selected Gateway address is invalid", "choose a valid loopback Gateway URL, then rerun `kb-create "+input.Operation+"`", diagnosticErr.Error(), diagnosticErr)
			}
			return resolvedPlan{}, diagnostic
		}
		if selectedURL != response.Plan.Request.GatewayURL {
			request := response.Plan.Request
			request.GatewayURL = selectedURL
			data, marshalErr := json.Marshal(request)
			if marshalErr != nil {
				return resolvedPlan{}, failure(contracts.CodeInputRequired, "the install request could not be encoded", "rerun `kb-create plan` with the same request", marshalErr)
			}
			response = transport.PlanWith(data, source, planOptions)
			if userMergeErr != nil {
		return resolvedPlan{}, userMergeDiag(userMergeErr)
	}
	if !response.OK {
				if response.Error != nil {
					if field, ok := response.Error.Meta["field"].(string); ok {
						setRequestRetryHint(response.Error, input, field)
					}
				}
				return resolvedPlan{}, response.Error
			}
		}
	}
	if pendingScenario != nil {
		if err := scenario.SaveState(response.Plan.Request.PlatformRoot, pendingScenario.definition, pendingScenario.state); err != nil {
			return resolvedPlan{}, failure("KB_INSTALL_SCENARIO_INVALID", "scenario answers could not be saved", "check platform-root permissions, then retry the validated request", err)
		}
	}
	return resolvedPlan{
		Catalog:           source,
		Plan:              *response.Plan,
		State:             state,
		IndexPath:         input.Index,
		IndexData:         indexData,
		IndexSignature:    indexSignature,
		BinarySource:      binarySource,
		Offline:           effectiveOffline,
		VerifiedV3:        verifiedV3,
		LedgerInstallRoot: ledgerInstallRoot,
	}, nil
}

func gatewayAddressClaimConflict(gatewayURL, platformRoot, operation string) (*diag.Diag, error) {
	parsed, err := url.Parse(gatewayURL)
	if err != nil || parsed.Port() == "" {
		return nil, fmt.Errorf("Gateway address %q has no valid port", gatewayURL)
	}
	diagnostic := contracts.NewDiag(contracts.CodePortInUse,
		"Gateway address "+gatewayURL+" is already assigned to installed root "+platformRoot+".",
		"Choose another loopback Gateway URL, then rerun `"+contracts.ShellCommand("kb-create", operation, "--gateway-url", "<url>")+"`.", nil)
	diagnostic.Meta = map[string]any{"address": gatewayURL, "port": parsed.Port(), "platformRoot": platformRoot}
	diagnostic.Meta["operation"] = operation
	return diagnostic, nil
}

func setRequestRetryHint(diagnostic *diag.Diag, input planInput, field string) {
	if diagnostic.Meta == nil {
		diagnostic.Meta = make(map[string]any)
	}
	diagnostic.Meta["field"] = field
	if isMutuallyExclusivePlatformFlags(input, field, diagnostic.Message) {
		diagnostic.Hint = mutuallyExclusivePlatformFlagsHint
		return
	}
	if len(input.Arguments) == 0 {
		return
	}
	command, variables := retryArguments(input.Arguments)
	diagnostic.Hint += " Retry: " + command
	if len(variables) > 0 {
		diagnostic.Hint += " Set " + strings.Join(variables, ", ") + " before retrying. Use URL-encoded passwords and JSON-escaped string contents for scenario secrets."
	}
}

func retryArguments(args []string) (string, []string) {
	parts := []string{contracts.ShellQuote("kb-create")}
	var variables []string
	for i, arg := range args {
		// Keep the conventional machine-readable flag at the end of the
		// suggested command. This is the documented apply invocation shape,
		// and makes the retry copyable while preserving shell quoting below.
		if arg == "--json" {
			continue
		}
		name, value, hasEquals := strings.Cut(arg, "=")
		if (i > 0 && args[i-1] == "--scenario-answers") || (hasEquals && name == "--scenario-answers") {
			prefix := ""
			if hasEquals && name == "--scenario-answers" {
				prefix = contracts.ShellQuote(name + "=")
			} else {
				value = arg
			}
			redacted, required := retryScenarioAnswers(value)
			parts = append(parts, prefix+redacted)
			variables = append(variables, required...)
			continue
		}
		urlValue, optionPrefix := arg, ""
		flagName := ""
		if hasEquals && strings.HasPrefix(name, "--") {
			urlValue, optionPrefix = value, name+"="
			flagName = strings.TrimPrefix(name, "--")
		} else if i > 0 {
			flagName = strings.TrimPrefix(args[i-1], "--")
		}
		parsed, err := url.Parse(urlValue)
		if definition, exists := flagCatalog[flagName]; exists && definition.URL && (err != nil || parsed.Host == "") {
			start := strings.Index(urlValue, "://")
			if start >= 0 {
				start += 3
			} else {
				start = 0
			}
			authority := urlValue[start:]
			if end := strings.IndexAny(authority, "/?#"); end >= 0 {
				authority = authority[:end]
			}
			at := strings.LastIndexByte(authority, '@')
			if at >= 0 {
				colon := strings.IndexByte(authority[:at], ':')
				if colon >= 0 {
					variable := fmt.Sprintf("%s_%d", diag.KB_URL_PASSWORD, len(variables)+1)
					parts = append(parts, contracts.ShellQuote(optionPrefix+urlValue[:start+colon+1])+retryVariable(variable)+contracts.ShellQuote(urlValue[start+at:]))
					variables = append(variables, variable)
					continue
				}
			}
		}
		if err == nil && parsed.User != nil && parsed.Scheme != "" && parsed.Host != "" {
			_, hasPassword := parsed.User.Password()
			if !hasPassword {
				parts = append(parts, contracts.ShellQuote(arg))
				continue
			}
			start := strings.Index(urlValue, "://") + 3
			end := strings.Index(urlValue[start:], "@"+parsed.Host)
			if start < 3 || end < 0 {
				variable := fmt.Sprintf("%s_%d", diag.KB_URL_PASSWORD, len(variables)+1)
				parts = append(parts, contracts.ShellQuote(optionPrefix)+retryVariable(variable))
				variables = append(variables, variable)
				continue
			}
			colon := strings.IndexByte(urlValue[start:start+end], ':')
			if colon < 0 {
				variable := fmt.Sprintf("%s_%d", diag.KB_URL_PASSWORD, len(variables)+1)
				parts = append(parts, contracts.ShellQuote(optionPrefix)+retryVariable(variable))
				variables = append(variables, variable)
				continue
			}
			variable := fmt.Sprintf("%s_%d", diag.KB_URL_PASSWORD, len(variables)+1)
			parts = append(parts, contracts.ShellQuote(optionPrefix+urlValue[:start+colon+1])+retryVariable(variable)+contracts.ShellQuote(urlValue[start+end:]))
			variables = append(variables, variable)
			continue
		}
		parts = append(parts, contracts.ShellQuote(arg))
	}
	for _, arg := range args {
		if arg == "--json" {
			parts = append(parts, contracts.ShellQuote(arg))
		}
	}
	return strings.Join(parts, " "), variables
}

func retryScenarioAnswers(value string) (string, []string) {
	var answers map[string]json.RawMessage
	if json.Unmarshal([]byte(value), &answers) != nil || answers == nil {
		return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
	}
	ids, err := scenario.IDs()
	if err != nil {
		return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
	}
	fields := map[string]bool{}
	for _, id := range ids {
		definition, err := scenario.Load(id)
		if err != nil {
			return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
		}
		for _, field := range definition.Fields {
			fields[field.ID] = fields[field.ID] || field.Secret
		}
		for _, page := range definition.Pages {
			for _, section := range page.Sections {
				for _, field := range section.Fields {
					fields[field.ID] = fields[field.ID] || field.Secret
				}
			}
		}
	}
	decoder := json.NewDecoder(strings.NewReader(value))
	if _, err := decoder.Token(); err != nil {
		return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
	}
	var parts []string
	var variables []string
	last := 0
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
		}
		key, ok := token.(string)
		if !ok {
			return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
		}
		start := int(decoder.InputOffset())
		for start < len(value) && (value[start] == ':' || value[start] == ' ' || value[start] == '\n' || value[start] == '\r' || value[start] == '\t') {
			start++
		}
		var raw json.RawMessage
		if err := decoder.Decode(&raw); err != nil {
			return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
		}
		end := int(decoder.InputOffset())
		secret, known := fields[key]
		if secret || !known {
			var stringValue string
			if json.Unmarshal(raw, &stringValue) != nil {
				return retryVariable(diag.KB_SCENARIO_ANSWERS), []string{diag.KB_SCENARIO_ANSWERS}
			}
			variable := fmt.Sprintf("%s_%d", diag.KB_SCENARIO_SECRET, len(variables)+1)
			parts = append(parts, contracts.ShellQuote(value[last:start]+`"`)+retryVariable(variable)+contracts.ShellQuote(`"`))
			variables = append(variables, variable)
			last = end
		}
	}
	if len(variables) == 0 {
		return contracts.ShellQuote(value), nil
	}
	parts = append(parts, contracts.ShellQuote(value[last:]))
	return strings.Join(parts, ""), variables
}

func retryVariable(name string) string { return `"$` + name + `"` }

func readRequest(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read request %q: %w", path, err)
	}
	return data, nil
}

func indexFailure(err error, hint string) *diag.Diag {
	var typed *diag.Diag
	if errors.As(err, &typed) {
		return typed
	}
	return contracts.NewDiag(contracts.CodeReleaseIndexInvalid, "The release index could not be loaded.", hint, err)
}

// selectBinarySource resolves command input once before building the immutable plan.
func explicitCLIFailure(err error, input planInput) *diag.Diag {
	var diagnostic *diag.Diag
	if errors.As(err, &diagnostic) {
		return diagnostic
	}
	var validation *contracts.RequestValidationError
	if errors.As(err, &validation) {
		diagnostic := validation.Diagnostic()
		setRequestRetryHint(diagnostic, input, validation.Field)
		return diagnostic
	}
	diagnostic = failure(contracts.CodeInputRequired, "direct request is invalid", "correct direct CI flags or provide --input", err)
	setRequestRetryHint(diagnostic, input, "request")
	return diagnostic
}

func mergeExplicitCLIRequest(request contracts.InstallRequest, direct directRequest, explicitMarketplace *contracts.MarketplaceSources) (contracts.InstallRequest, error) {
	if root := strings.TrimSpace(direct.PlatformRoot); root != "" {
		request.PlatformRoot = root
	}
	if project := strings.TrimSpace(direct.ProjectRoot); project != "" {
		request.ProjectRoot = project
	}
	version := strings.TrimSpace(direct.PlatformVersion)
	channel := strings.TrimSpace(direct.PlatformChannel)
	if version != "" && channel != "" {
		request.Platform = contracts.VersionSelector{Version: version, Channel: contracts.Channel(channel)}
	} else if version != "" {
		request.Platform = contracts.VersionSelector{Version: version}
	} else if channel != "" {
		request.Platform = contracts.VersionSelector{Channel: contracts.Channel(channel)}
	}
	if sdkVersion := strings.TrimSpace(direct.SDKVersion); sdkVersion != "" {
		request.SDK = contracts.VersionSelector{Version: sdkVersion}
	}
	if profile := strings.TrimSpace(direct.ServiceProfile); profile != "" {
		request.ServiceProfile = profile
	}
	if gatewayURL := strings.TrimSpace(direct.GatewayURL); gatewayURL != "" {
		request.GatewayURL = gatewayURL
	}
	if direct.Plugins != "" {
		plugins, err := parseComponents(direct.Plugins)
		if err != nil {
			return contracts.InstallRequest{}, err
		}
		request.Plugins = plugins
	}
	if direct.Components != nil {
		components := append([]string(nil), (*direct.Components)...)
		request.Components = &components
	}
	if direct.Adapters != "" {
		adapters, err := parseComponents(direct.Adapters)
		if err != nil {
			return contracts.InstallRequest{}, err
		}
		request.Adapters = adapters
	}
	if len(direct.Providers) > 0 {
		providers, err := parseProviders(direct.Providers)
		if err != nil {
			return contracts.InstallRequest{}, err
		}
		if request.ProviderPreferences == nil {
			request.ProviderPreferences = map[string]string{}
		}
		for capability, adapter := range providers {
			request.ProviderPreferences[capability] = adapter
		}
	}
	if policy := strings.TrimSpace(direct.Policy); policy != "" {
		request.Policy = contracts.CompatibilityPolicy(policy)
	}
	if direct.Offline {
		request.Source = contracts.SourceOffline
	}
	request = mergeExplicitMarketplaceSources(request, explicitMarketplace)
	return request.Normalize()
}

func selectBinarySource(flag string) (string, error) {
	source := flag
	if source == "" {
		source = os.Getenv(artifacts.BinarySourceEnv)
	}
	if source == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		data, err := os.ReadFile(filepath.Join(filepath.Dir(savedReleaseIndex(home)), "binary-source"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		source = strings.TrimSpace(string(data))
	}
	return artifacts.NormalizeSourceURL(source)
}
