package v2cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/versionroot"
)

const (
	// DefaultPackageRegistry is the default public npm registry for stable releases.
	DefaultPackageRegistry = "https://registry.npmjs.org"
	// CanaryPackageRegistry is the channel-managed npm registry for canary releases.
	CanaryPackageRegistry = "https://npm.kblabs.ru"
	// CreateRegistryEnv is the explicit kb-create environment override for package registry resolution.
	CreateRegistryEnv = "KB_CREATE_REGISTRY"
)

// registrySourceConfigError carries an allowlisted Registry diagnostic reason
// produced by Go's pre-bootstrap live-config checks.
type registrySourceConfigError struct {
	reason  string
	message string
}

func (e *registrySourceConfigError) Error() string { return e.message }

// normalizedMarketplaceRegistryIdentity canonicalizes a Registry/npm HTTP(S) URL
// into scheme://host:port/normalized-base-path using the shared contracts helper
// so Go and TypeScript enforce identical path-segment and percent-encoding rules.
func normalizedMarketplaceRegistryIdentity(raw string) (string, bool) {
	canonical, err := contracts.CanonicalizeMarketplaceSourceURL(raw)
	if err != nil {
		return "", false
	}
	return canonical, true
}

func sameMarketplaceRegistryIdentity(left, right string) bool {
	leftID, leftOK := normalizedMarketplaceRegistryIdentity(left)
	rightID, rightOK := normalizedMarketplaceRegistryIdentity(right)
	return leftOK && rightOK && leftID == rightID
}

func isChannelManagedRegistry(raw string) bool {
	return sameMarketplaceRegistryIdentity(raw, DefaultPackageRegistry) ||
		sameMarketplaceRegistryIdentity(raw, CanaryPackageRegistry)
}

func persistedRegistryOverride(plan *contracts.ResolvedInstallPlan) (string, bool) {
	if plan == nil {
		return "", false
	}
	if plan.RegistryIsExplicit {
		override := strings.TrimSpace(plan.RegistryOverride)
		return override, override != ""
	}
	if strings.TrimSpace(plan.RegistryOverride) != "" {
		return "", false
	}
	// New receipts always record ResolvedRegistry. Never infer override status
	// from channel-managed hostnames when ResolvedRegistry is present.
	if strings.TrimSpace(plan.ResolvedRegistry) != "" {
		return "", false
	}
	// Genuinely legacy receipts lacked ResolvedRegistry/RegistryOverride/RegistryIsExplicit:
	// treat channel-managed defaults as derived and any custom mirror as preserved.
	if recorded := strings.TrimSpace(plan.Registry); recorded != "" && !isChannelManagedRegistry(recorded) {
		return recorded, true
	}
	return "", false
}

func targetSelectorChannel(source catalog.Catalog, selector contracts.VersionSelector) contracts.Channel {
	if selector.Channel != "" {
		return selector.Channel
	}
	if selector.Version != "" {
		for _, channel := range []contracts.Channel{contracts.ChannelStable, contracts.ChannelCanary, contracts.ChannelExperimental} {
			if source.Channels[channel] == selector.Version {
				return channel
			}
		}
	}
	return ""
}

func targetBundleNpmMarketplaceSourceURL(source catalog.Catalog, selector contracts.VersionSelector) (string, bool, error) {
	targetVersion := strings.TrimSpace(selector.Version)
	if targetVersion == "" {
		channel := selector.Channel
		if channel == "" {
			channel = contracts.ChannelStable
		}
		targetVersion = source.Channels[channel]
	}
	if targetVersion == "" {
		return "", false, nil
	}
	var bundle *catalog.PlatformBundle
	for i := range source.Platforms {
		if source.Platforms[i].Version == targetVersion {
			bundle = &source.Platforms[i]
			break
		}
	}
	if bundle == nil {
		return "", false, nil
	}
	var raw string
	for _, requirement := range bundle.Config {
		if requirement.ID == "marketplace.sources" || requirement.Path == "/marketplace/sources" {
			raw = requirement.Default
			break
		}
	}
	if strings.TrimSpace(raw) == "" {
		return "", false, nil
	}
	var entries []struct {
		Kind string `json:"kind"`
		URL  string `json:"url"`
	}
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return "", false, fmt.Errorf("decode target platform %s marketplace.sources: %w", targetVersion, err)
	}
	var npmURLs []string
	for _, entry := range entries {
		if entry.Kind == "npm" {
			npmURLs = append(npmURLs, entry.URL)
		}
	}
	if len(npmURLs) == 0 {
		return "", false, nil
	}
	if len(npmURLs) > 1 {
		return "", false, &registrySourceConfigError{
			reason:  "REGISTRY_SOURCE_AMBIGUOUS",
			message: fmt.Sprintf("target platform %s declares %d ambiguous npm marketplace sources", targetVersion, len(npmURLs)),
		}
	}
	normalized, err := artifacts.NormalizeSourceURL(npmURLs[0])
	if err != nil {
		return "", false, fmt.Errorf("target platform %s declares invalid npm marketplace source: %w", targetVersion, err)
	}
	return normalized, true, nil
}

type userRegistrySourceEntry struct {
	RegistryURL         string
	CanonicalURL        string
	SigningPublicKey    string
	SigningPublicKeyEnv string
	KeyFingerprint      string
	RegistryTokenEnv    string
	HasAuthToken        bool
}

type userStateMarketplaceSources struct {
	RegistryEntries     []userRegistrySourceEntry
	RegistryURL         string
	SigningPublicKey    string
	SigningPublicKeyEnv string
	RegistryTokenEnv    string
	HasAuthToken        bool
	NpmURL              string
	HasRegistry         bool
	HasNpm              bool
}

func userStateConfigCandidates(platformRoot string) []string {
	if strings.TrimSpace(platformRoot) == "" {
		return nil
	}
	seen := map[string]bool{}
	var candidates []string
	add := func(root string) {
		if root == "" {
			return
		}
		candidate := filepath.Clean(filepath.Join(root, "state", "kb.config.jsonc"))
		if !seen[candidate] {
			seen[candidate] = true
			candidates = append(candidates, candidate)
		}
	}
	if layout, err := versionroot.ForPlatformPath(platformRoot); err == nil {
		add(layout.InstallRoot())
	}
	add(platformRoot)
	return candidates
}

// readUserStateMarketplaceSources reads ONLY the user-managed
// state/kb.config.jsonc file (never generated layers) and extracts non-secret
// marketplace.sources metadata. Safe ${ENV_VAR} authToken references are
// preserved without ever retaining, logging, or serializing literal tokens.
func readUserStateMarketplaceSources(platformRoot string) (*userStateMarketplaceSources, error) {
	var configPath string
	var data []byte
	for _, candidate := range userStateConfigCandidates(platformRoot) {
		content, err := os.ReadFile(candidate)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("read user config %s: %w", candidate, err)
		}
		configPath = candidate
		data = content
		break
	}
	if configPath == "" {
		return nil, nil
	}
	stripped, err := stripJSONCComments(data)
	if err != nil {
		return nil, fmt.Errorf("parse user config %s: %w", configPath, err)
	}
	var root struct {
		Marketplace *struct {
			Sources json.RawMessage `json:"sources"`
		} `json:"marketplace"`
	}
	if err := json.Unmarshal(stripped, &root); err != nil {
		return nil, fmt.Errorf("decode user config %s: %w", configPath, err)
	}
	if root.Marketplace == nil || len(bytes.TrimSpace(root.Marketplace.Sources)) == 0 || bytes.Equal(bytes.TrimSpace(root.Marketplace.Sources), []byte("null")) {
		return nil, nil
	}
	var entries []struct {
		Kind             string          `json:"kind"`
		URL              string          `json:"url"`
		SigningPublicKey string          `json:"signingPublicKey"`
		AuthToken        json.RawMessage `json:"authToken"`
	}
	if err := json.Unmarshal(root.Marketplace.Sources, &entries); err != nil {
		return nil, fmt.Errorf("decode marketplace.sources in %s: %w", configPath, err)
	}
	if len(entries) == 0 {
		return nil, &registrySourceConfigError{
			reason:  "REGISTRY_SOURCE_MISSING",
			message: fmt.Sprintf("marketplace.sources in %s must be a non-empty array when declared", configPath),
		}
	}
	result := &userStateMarketplaceSources{}
	seen := map[string]bool{}
	for index, entry := range entries {
		if entry.Kind != "registry" && entry.Kind != "npm" {
			return nil, &registrySourceConfigError{
				reason:  "REGISTRY_PROVENANCE_UNSUPPORTED",
				message: fmt.Sprintf("marketplace.sources[%d].kind in %s must be \"registry\" or \"npm\"", index, configPath),
			}
		}
		rawURL := strings.TrimSpace(entry.URL)
		canonicalURL, err := contracts.CanonicalizeMarketplaceSourceURL(rawURL)
		if err != nil {
			return nil, fmt.Errorf("marketplace.sources[%d].url (%s) in %s is invalid: %w", index, contracts.RedactSourceURLForDiagnostic(rawURL), configPath, err)
		}
		switch entry.Kind {
		case "registry":
			regEntry := userRegistrySourceEntry{
				RegistryURL:  rawURL,
				CanonicalURL: canonicalURL,
			}
			if entry.SigningPublicKey != "" {
				if strings.HasPrefix(entry.SigningPublicKey, "${") && strings.HasSuffix(entry.SigningPublicKey, "}") {
					envName := strings.TrimSuffix(strings.TrimPrefix(entry.SigningPublicKey, "${"), "}")
					if !contracts.IsStrictEnvVarName(envName) || contracts.IsReservedMarketplaceEnvVar(envName) {
						return nil, &registrySourceConfigError{
							reason:  "REGISTRY_PROVENANCE_UNSUPPORTED",
							message: fmt.Sprintf("marketplace.sources[%d].signingPublicKey in %s references invalid or reserved environment variable", index, configPath),
						}
					}
					regEntry.SigningPublicKeyEnv = envName
					if envVal := os.Getenv(envName); envVal != "" {
						if canonicalPEM, pemErr := contracts.CanonicalizeEd25519PublicKeyPEM(envVal); pemErr == nil {
							regEntry.KeyFingerprint = contracts.Ed25519KeyFingerprint(canonicalPEM)
						}
					}
				} else {
					canonicalPEM, pemErr := contracts.CanonicalizeEd25519PublicKeyPEM(entry.SigningPublicKey)
					if pemErr != nil {
						return nil, &registrySourceConfigError{
							reason:  "REGISTRY_PROVENANCE_UNSUPPORTED",
							message: fmt.Sprintf("marketplace.sources[%d].signingPublicKey in %s must be a valid Ed25519 SPKI public key PEM: %v", index, configPath, pemErr),
						}
					}
					regEntry.SigningPublicKey = canonicalPEM
					regEntry.KeyFingerprint = contracts.Ed25519KeyFingerprint(canonicalPEM)
				}
			}
			rawAuth := bytes.TrimSpace(entry.AuthToken)
			if len(rawAuth) > 0 && !bytes.Equal(rawAuth, []byte("null")) {
				var authStr string
				if err := json.Unmarshal(rawAuth, &authStr); err == nil && strings.TrimSpace(authStr) != "" {
					regEntry.HasAuthToken = true
					if strings.HasPrefix(authStr, "${") && strings.HasSuffix(authStr, "}") {
						envName := strings.TrimSuffix(strings.TrimPrefix(authStr, "${"), "}")
						if contracts.IsStrictEnvVarName(envName) && !contracts.IsReservedMarketplaceEnvVar(envName) {
							regEntry.RegistryTokenEnv = envName
						}
					}
					// Literal token values and invalid env references are never stored,
					// logged, or propagated; HasAuthToken prevents inheriting a stale receipt token env.
				}
			}
			identityKey := "registry\x00" + canonicalURL + "\x00" + regEntry.KeyFingerprint
			if regEntry.KeyFingerprint == "" && regEntry.SigningPublicKeyEnv != "" {
				identityKey = "registry\x00" + canonicalURL + "\x00env:" + regEntry.SigningPublicKeyEnv
			}
			if seen[identityKey] {
				return nil, &registrySourceConfigError{
					reason:  "REGISTRY_SOURCE_AMBIGUOUS",
					message: fmt.Sprintf("marketplace.sources in %s contains duplicate registry entry for %s", configPath, contracts.RedactSourceURLForDiagnostic(rawURL)),
				}
			}
			seen[identityKey] = true
			result.RegistryEntries = append(result.RegistryEntries, regEntry)
			result.HasRegistry = true
		case "npm":
			identityKey := "npm\x00" + canonicalURL
			if seen[identityKey] {
				return nil, &registrySourceConfigError{
					reason:  "REGISTRY_SOURCE_AMBIGUOUS",
					message: fmt.Sprintf("marketplace.sources in %s contains duplicate npm entry for %s", configPath, contracts.RedactSourceURLForDiagnostic(rawURL)),
				}
			}
			seen[identityKey] = true
			if result.HasNpm {
				return nil, &registrySourceConfigError{
					reason:  "REGISTRY_SOURCE_AMBIGUOUS",
					message: fmt.Sprintf("marketplace.sources in %s declares multiple npm entries; ambiguity is not allowed", configPath),
				}
			}
			result.HasNpm = true
			result.NpmURL = rawURL
		}
	}
	if len(result.RegistryEntries) == 1 {
		only := result.RegistryEntries[0]
		result.RegistryURL = only.RegistryURL
		result.SigningPublicKey = only.SigningPublicKey
		result.SigningPublicKeyEnv = only.SigningPublicKeyEnv
		result.RegistryTokenEnv = only.RegistryTokenEnv
		result.HasAuthToken = only.HasAuthToken
	}
	return result, nil
}

func selectUserRegistryEntry(entries []userRegistrySourceEntry, current contracts.MarketplaceSources) (userRegistrySourceEntry, error) {
	if len(entries) == 1 {
		return entries[0], nil
	}
	if current.RegistryURL != "" {
		currentCanonical, ok := normalizedMarketplaceRegistryIdentity(current.RegistryURL)
		if ok {
			currentFP := ""
			if current.SigningPublicKey != "" {
				if canonicalPEM, err := contracts.CanonicalizeEd25519PublicKeyPEM(current.SigningPublicKey); err == nil {
					currentFP = contracts.Ed25519KeyFingerprint(canonicalPEM)
				}
			}
			var exactMatches []userRegistrySourceEntry
			var urlMatches []userRegistrySourceEntry
			for _, entry := range entries {
				if entry.CanonicalURL != currentCanonical {
					continue
				}
				urlMatches = append(urlMatches, entry)
				if currentFP != "" && entry.KeyFingerprint == currentFP {
					exactMatches = append(exactMatches, entry)
				} else if current.SigningPublicKeyEnv != "" && entry.SigningPublicKeyEnv == current.SigningPublicKeyEnv {
					exactMatches = append(exactMatches, entry)
				}
			}
			if len(exactMatches) == 1 {
				return exactMatches[0], nil
			}
			if len(urlMatches) == 1 {
				return urlMatches[0], nil
			}
		}
	}
	return userRegistrySourceEntry{}, &registrySourceConfigError{
		reason:  "REGISTRY_SOURCE_AMBIGUOUS",
		message: fmt.Sprintf("state/kb.config.jsonc declares %d distinct registry entries without a single matching identity", len(entries)),
	}
}

func mergeUserStateMarketplaceSources(request contracts.InstallRequest, user *userStateMarketplaceSources, npmOverrideActive bool) (contracts.InstallRequest, error) {
	if user == nil {
		return request, nil
	}
	merged := contracts.MarketplaceSources{}
	if request.MarketplaceSources != nil {
		merged = *request.MarketplaceSources
	}
	if len(user.RegistryEntries) > 0 {
		selected, err := selectUserRegistryEntry(user.RegistryEntries, merged)
		if err != nil {
			return contracts.InstallRequest{}, err
		}
		// Live state/kb.config.jsonc is authoritative for this Registry source's
		// key and authToken env ref: never retain a stale receipt RegistryTokenEnv
		// when live config removes, changes, or uses a literal authToken.
		merged.RegistryURL = selected.RegistryURL
		if selected.SigningPublicKey != "" {
			merged.SigningPublicKey = selected.SigningPublicKey
			merged.SigningPublicKeyEnv = ""
		} else if selected.SigningPublicKeyEnv != "" {
			merged.SigningPublicKeyEnv = selected.SigningPublicKeyEnv
			merged.SigningPublicKey = ""
		} else {
			merged.SigningPublicKey = ""
			merged.SigningPublicKeyEnv = ""
		}
		merged.RegistryTokenEnv = selected.RegistryTokenEnv
	}
	if user.HasNpm && merged.NpmURL == "" && !npmOverrideActive {
		// Only persist non-channel-managed npm mirrors on the request; channel
		// defaults (registry.npmjs.org / npm.kblabs.ru) flow through
		// planOptions.ResolvedMarketplaceNpmURL so future channel switches can
		// follow the target bundle cleanly.
		if !isChannelManagedRegistry(user.NpmURL) {
			merged.NpmURL = user.NpmURL
		}
	}
	if merged.RegistryURL != "" || merged.SigningPublicKeyEnv != "" || merged.SigningPublicKey != "" || merged.NpmURL != "" {
		request.MarketplaceSources = &merged
	}
	return request, nil
}

// stripJSONCComments strips // and /* ... */ comments outside JSON strings and
// removes trailing commas before } or ] while preserving string contents
// verbatim (including URLs and escaped newlines inside signingPublicKey).
func stripJSONCComments(input []byte) ([]byte, error) {
	out := make([]byte, 0, len(input))
	inString := false
	escaped := false
	for i := 0; i < len(input); i++ {
		c := input[i]
		if inString {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			continue
		}
		if c == '"' {
			inString = true
			out = append(out, c)
			continue
		}
		if c == '/' && i+1 < len(input) {
			next := input[i+1]
			if next == '/' {
				i += 2
				for i < len(input) && input[i] != '\n' {
					i++
				}
				if i < len(input) {
					out = append(out, '\n')
				}
				continue
			}
			if next == '*' {
				i += 2
				closed := false
				for i+1 < len(input) {
					if input[i] == '*' && input[i+1] == '/' {
						i++
						closed = true
						break
					}
					i++
				}
				if !closed {
					return nil, fmt.Errorf("unterminated block comment in JSONC")
				}
				continue
			}
		}
		out = append(out, c)
	}
	if inString {
		return nil, fmt.Errorf("unterminated string in JSONC")
	}
	return stripTrailingCommasOutsideStrings(out), nil
}

func stripTrailingCommasOutsideStrings(input []byte) []byte {
	out := make([]byte, 0, len(input))
	inString := false
	escaped := false
	for i := 0; i < len(input); i++ {
		c := input[i]
		if inString {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			continue
		}
		if c == '"' {
			inString = true
			out = append(out, c)
			continue
		}
		if c == ',' {
			j := i + 1
			for j < len(input) && (input[j] == ' ' || input[j] == '\t' || input[j] == '\r' || input[j] == '\n') {
				j++
			}
			if j < len(input) && (input[j] == '}' || input[j] == ']') {
				continue
			}
		}
		out = append(out, c)
	}
	return out
}
