package v2cli

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/kb-labs/create/v2/contracts"
	marketplaceinstallspec "github.com/kb-labs/create/v2/marketplace/install_spec"
	"github.com/kb-labs/create/v2/scenario"
	"gopkg.in/yaml.v3"
)

// accessConfig declares the installation access mode and optional first-admin
// metadata for secured mode. Secrets are never accepted in this block.
type accessConfig struct {
	Mode        string `json:"mode,omitempty" yaml:"mode,omitempty"`
	AdminEmail  string `json:"adminEmail,omitempty" yaml:"adminEmail,omitempty"`
	AdminTenant string `json:"adminTenant,omitempty" yaml:"adminTenant,omitempty"`
}

// installConfig is the safe, declarative overlay accepted by install/plan/apply/update.
// Config paths, operations, and inline secrets are never accepted from this file.
type installConfig struct {
	PlatformRoot         string                        `json:"platformRoot,omitempty"`
	ProjectRoot          string                        `json:"projectRoot,omitempty"`
	Platform             *contracts.VersionSelector    `json:"platform,omitempty"`
	SDK                  *contracts.VersionSelector    `json:"sdk,omitempty"`
	ServiceProfile       string                        `json:"serviceProfile,omitempty"`
	GatewayURL           string                        `json:"gatewayUrl,omitempty"`
	Policy               contracts.CompatibilityPolicy `json:"policy,omitempty"`
	Source               contracts.ArtifactSource      `json:"source,omitempty"`
	Components           *[]string                     `json:"components,omitempty"`
	Access               *accessConfig                 `json:"access,omitempty"`
	MarketplacePlugins   []string                      `json:"marketplacePlugins,omitempty"`
	MarketplaceSources   *contracts.MarketplaceSources `json:"marketplaceSources,omitempty"`
	ServiceTransportURLs map[string]string             `json:"serviceTransportURLs,omitempty"`
	Adapters             []contracts.ComponentRequest  `json:"adapters,omitempty"`
	ProviderPreferences  map[string]string             `json:"providerPreferences,omitempty"`
	Values               map[string]json.RawMessage    `json:"values,omitempty"`
	SecretInputs         []string                      `json:"secretInputs,omitempty"`
	SecretEnv            map[string]string             `json:"secretEnv,omitempty"`
}

type yamlVersionSelector struct {
	Version string            `yaml:"version,omitempty"`
	Channel contracts.Channel `yaml:"channel,omitempty"`
}

type yamlComponentRequest struct {
	ID      string              `yaml:"id"`
	Version yamlVersionSelector `yaml:"version,omitempty"`
}

type yamlMarketplaceSources struct {
	RegistryURL         string `yaml:"registryUrl,omitempty"`
	SigningPublicKeyEnv string `yaml:"signingPublicKeyEnv,omitempty"`
	RegistryTokenEnv    string `yaml:"registryTokenEnv,omitempty"`
	NpmURL              string `yaml:"npmUrl,omitempty"`
}

type yamlInstallConfig struct {
	PlatformRoot         string                        `yaml:"platformRoot,omitempty"`
	ProjectRoot          string                        `yaml:"projectRoot,omitempty"`
	Platform             *yamlVersionSelector          `yaml:"platform,omitempty"`
	SDK                  *yamlVersionSelector          `yaml:"sdk,omitempty"`
	ServiceProfile       string                        `yaml:"serviceProfile,omitempty"`
	GatewayURL           string                        `yaml:"gatewayUrl,omitempty"`
	Policy               contracts.CompatibilityPolicy `yaml:"policy,omitempty"`
	Source               contracts.ArtifactSource      `yaml:"source,omitempty"`
	Components           *[]string                     `yaml:"components,omitempty"`
	Access               *accessConfig                 `yaml:"access,omitempty"`
	MarketplacePlugins   []string                      `yaml:"marketplacePlugins,omitempty"`
	MarketplaceSources   *yamlMarketplaceSources       `yaml:"marketplaceSources,omitempty"`
	ServiceTransportURLs map[string]string             `yaml:"serviceTransportURLs,omitempty"`
	Adapters             []yamlComponentRequest        `yaml:"adapters,omitempty"`
	ProviderPreferences  map[string]string             `yaml:"providerPreferences,omitempty"`
	Values               map[string]any                `yaml:"values,omitempty"`
	SecretInputs         []string                      `yaml:"secretInputs,omitempty"`
	SecretEnv            map[string]string             `yaml:"secretEnv,omitempty"`
}

func isYAMLConfigPath(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".yaml", ".yml":
		return true
	default:
		return false
	}
}

func readInstallConfig(path string) (installConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return installConfig{}, fmt.Errorf("read install config: %w", err)
	}
	var config installConfig
	if isYAMLConfigPath(path) {
		config, err = decodeYAMLInstallConfig(data)
	} else {
		config, err = decodeJSONInstallConfig(data)
	}
	if err != nil {
		return installConfig{}, err
	}
	if err := validateInstallConfig(config); err != nil {
		return installConfig{}, err
	}
	return config, nil
}

func decodeJSONInstallConfig(data []byte) (installConfig, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var config installConfig
	if err := decoder.Decode(&config); err != nil {
		return installConfig{}, fmt.Errorf("decode install config: %w", err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return installConfig{}, fmt.Errorf("decode install config: expected one JSON value")
	}
	return config, nil
}

func decodeYAMLInstallConfig(data []byte) (installConfig, error) {
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	var raw yamlInstallConfig
	if err := decoder.Decode(&raw); err != nil {
		if err == io.EOF {
			return installConfig{}, fmt.Errorf("decode install config: expected one YAML document")
		}
		return installConfig{}, fmt.Errorf("decode install config: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return installConfig{}, fmt.Errorf("decode install config: expected one YAML document")
	}
	config := installConfig{
		PlatformRoot:         raw.PlatformRoot,
		ProjectRoot:          raw.ProjectRoot,
		ServiceProfile:       raw.ServiceProfile,
		GatewayURL:           raw.GatewayURL,
		Policy:               raw.Policy,
		Source:               raw.Source,
		Components:           raw.Components,
		Access:               raw.Access,
		MarketplacePlugins:   raw.MarketplacePlugins,
		ServiceTransportURLs: raw.ServiceTransportURLs,
		ProviderPreferences:  raw.ProviderPreferences,
		SecretInputs:         raw.SecretInputs,
		SecretEnv:            raw.SecretEnv,
	}
	if raw.Platform != nil {
		config.Platform = &contracts.VersionSelector{Version: raw.Platform.Version, Channel: raw.Platform.Channel}
	}
	if raw.SDK != nil {
		config.SDK = &contracts.VersionSelector{Version: raw.SDK.Version, Channel: raw.SDK.Channel}
	}
	if raw.MarketplaceSources != nil {
		config.MarketplaceSources = &contracts.MarketplaceSources{
			RegistryURL:         raw.MarketplaceSources.RegistryURL,
			SigningPublicKeyEnv: raw.MarketplaceSources.SigningPublicKeyEnv,
			RegistryTokenEnv:    raw.MarketplaceSources.RegistryTokenEnv,
			NpmURL:              raw.MarketplaceSources.NpmURL,
		}
	}
	if raw.Adapters != nil {
		config.Adapters = make([]contracts.ComponentRequest, len(raw.Adapters))
		for i, adapter := range raw.Adapters {
			config.Adapters[i] = contracts.ComponentRequest{
				ID:      adapter.ID,
				Version: contracts.VersionSelector{Version: adapter.Version.Version, Channel: adapter.Version.Channel},
			}
		}
	}
	if raw.Values != nil {
		config.Values = make(map[string]json.RawMessage, len(raw.Values))
		for id, value := range raw.Values {
			encoded, err := json.Marshal(value)
			if err != nil {
				return installConfig{}, fmt.Errorf("decode install config value for %q: %w", id, err)
			}
			config.Values[id] = encoded
		}
	}
	return config, nil
}

func validateInstallConfig(config installConfig) error {
	if config.Components != nil {
		for _, component := range *config.Components {
			trimmed := strings.TrimSpace(component)
			switch trimmed {
			case "workflow", "mcp", "studio":
			default:
				if trimmed == "" {
					return fmt.Errorf("optional component name cannot be empty; use workflow, mcp, or studio")
				}
				return fmt.Errorf("unsupported optional component %q; use workflow, mcp, or studio", trimmed)
			}
		}
	}
	if config.Access != nil {
		mode := strings.TrimSpace(config.Access.Mode)
		email := strings.TrimSpace(config.Access.AdminEmail)
		tenant := strings.TrimSpace(config.Access.AdminTenant)
		if mode != "" && mode != "local" && mode != "secured" {
			return fmt.Errorf("unsupported access mode %q; use \"local\" or \"secured\"", mode)
		}
		if mode == "local" && (email != "" || tenant != "") {
			return fmt.Errorf("access.adminEmail and access.adminTenant cannot be set when access.mode is \"local\"")
		}
		if mode != "" {
			if _, exists := config.Values["gateway.access.mode"]; exists {
				return fmt.Errorf("access.mode conflicts with values[\"gateway.access.mode\"]; specify only one")
			}
		}
		if email != "" {
			if _, exists := config.Values["gateway.bootstrap.adminEmail"]; exists {
				return fmt.Errorf("access.adminEmail conflicts with values[\"gateway.bootstrap.adminEmail\"]; specify only one")
			}
		}
		if tenant != "" {
			if _, exists := config.Values["gateway.bootstrap.tenantId"]; exists {
				return fmt.Errorf("access.adminTenant conflicts with values[\"gateway.bootstrap.tenantId\"]; specify only one")
			}
		}
		if mode == "local" {
			if _, exists := config.Values["gateway.bootstrap.adminEmail"]; exists {
				return fmt.Errorf("access.mode \"local\" conflicts with values[\"gateway.bootstrap.adminEmail\"]")
			}
			if _, exists := config.Values["gateway.bootstrap.tenantId"]; exists {
				return fmt.Errorf("access.mode \"local\" conflicts with values[\"gateway.bootstrap.tenantId\"]")
			}
		}
	}
	if len(config.MarketplacePlugins) > 0 {
		for _, entry := range config.MarketplacePlugins {
			if strings.TrimSpace(entry) == "" {
				return fmt.Errorf("marketplacePlugins entry cannot be empty")
			}
		}
		specs, err := scenario.ResolveOfficialPlugins(config.MarketplacePlugins)
		if err != nil {
			return err
		}
		for _, spec := range specs {
			if err := marketplaceinstallspec.Validate(spec); err != nil {
				return fmt.Errorf("invalid Marketplace plugin spec %q: %w", spec, err)
			}
		}
	}
	for capability, adapter := range config.ProviderPreferences {
		if strings.TrimSpace(capability) == "" || strings.TrimSpace(adapter) == "" {
			return fmt.Errorf("providerPreferences entries must specify non-empty capability and adapter IDs")
		}
	}
	for id, value := range config.Values {
		if id == "" || !json.Valid(value) {
			return fmt.Errorf("config value for %q must be a JSON value", id)
		}
		if id == "marketplace.sources" {
			return fmt.Errorf("Marketplace sources must use the typed marketplaceSources config")
		}
	}
	for id, envName := range config.SecretEnv {
		if strings.TrimSpace(id) == "" {
			return fmt.Errorf("secretEnv requirement ID cannot be empty")
		}
		if !isValidEnvVarName(envName) {
			return fmt.Errorf("secretEnv[%q] must be an environment variable name, never a raw secret value", id)
		}
		if _, exists := config.Values[id]; exists {
			return fmt.Errorf("configuration %q cannot be both a literal value and a secretEnv reference", id)
		}
	}
	for _, secretID := range config.SecretInputs {
		if _, exists := config.Values[secretID]; exists {
			return fmt.Errorf("configuration %q cannot be both a literal value and a secret reference", secretID)
		}
	}
	return nil
}

func isValidEnvVarName(value string) bool {
	if value == "" {
		return false
	}
	for index, char := range value {
		valid := char == '_' || (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z') || (index > 0 && char >= '0' && char <= '9')
		if !valid {
			return false
		}
	}
	return true
}

func mergeSecretEnv(configSecretEnv map[string]string, cliSecretEnv string) string {
	if len(configSecretEnv) == 0 {
		return cliSecretEnv
	}
	merged := make(map[string]string, len(configSecretEnv))
	for id, envVar := range configSecretEnv {
		merged[id] = envVar
	}
	var invalid []string
	for _, mapping := range splitSecretMappings(cliSecretEnv) {
		if mapping[1] == "" {
			invalid = append(invalid, mapping[0])
			continue
		}
		merged[mapping[0]] = mapping[1]
	}
	keys := make([]string, 0, len(merged))
	for id := range merged {
		keys = append(keys, id)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys)+len(invalid))
	for _, id := range keys {
		parts = append(parts, id+"="+merged[id])
	}
	parts = append(parts, invalid...)
	return strings.Join(parts, ",")
}

func mergeInstallConfig(request contracts.InstallRequest, config installConfig) (contracts.InstallRequest, error) {
	if err := validateInstallConfig(config); err != nil {
		return contracts.InstallRequest{}, err
	}
	if root := strings.TrimSpace(config.PlatformRoot); root != "" {
		request.PlatformRoot = root
	}
	if project := strings.TrimSpace(config.ProjectRoot); project != "" {
		request.ProjectRoot = project
	}
	if config.Platform != nil {
		version := strings.TrimSpace(config.Platform.Version)
		channel := contracts.Channel(strings.TrimSpace(string(config.Platform.Channel)))
		if version != "" && channel != "" {
			request.Platform = contracts.VersionSelector{Version: version, Channel: channel}
		} else if version != "" {
			request.Platform = contracts.VersionSelector{Version: version}
		} else if channel != "" {
			request.Platform = contracts.VersionSelector{Channel: channel}
		}
	}
	if config.SDK != nil {
		version := strings.TrimSpace(config.SDK.Version)
		channel := contracts.Channel(strings.TrimSpace(string(config.SDK.Channel)))
		if version != "" && channel != "" {
			request.SDK = contracts.VersionSelector{Version: version, Channel: channel}
		} else if version != "" {
			request.SDK = contracts.VersionSelector{Version: version}
		} else if channel != "" {
			request.SDK = contracts.VersionSelector{Channel: channel}
		}
	}
	if profile := strings.TrimSpace(config.ServiceProfile); profile != "" {
		request.ServiceProfile = profile
	}
	if gatewayURL := strings.TrimSpace(config.GatewayURL); gatewayURL != "" {
		request.GatewayURL = gatewayURL
	}
	if policy := strings.TrimSpace(string(config.Policy)); policy != "" {
		request.Policy = contracts.CompatibilityPolicy(policy)
	}
	if source := strings.TrimSpace(string(config.Source)); source != "" {
		request.Source = contracts.ArtifactSource(source)
	}
	if config.Components != nil {
		selected := make([]string, len(*config.Components))
		for i, component := range *config.Components {
			selected[i] = strings.TrimSpace(component)
		}
		request.Components = &selected
	}
	if len(config.MarketplacePlugins) > 0 {
		specs, err := scenario.ResolveOfficialPlugins(config.MarketplacePlugins)
		if err != nil {
			return contracts.InstallRequest{}, err
		}
		for _, spec := range specs {
			if err := marketplaceinstallspec.Validate(spec); err != nil {
				return contracts.InstallRequest{}, fmt.Errorf("invalid Marketplace plugin spec %q: %w", spec, err)
			}
		}
		request.MarketplaceInstallSpecs = scenario.AppendUniqueMarketplaceSpecs(request.MarketplaceInstallSpecs, specs)
	}
	if config.MarketplaceSources != nil {
		copy := *config.MarketplaceSources
		request.MarketplaceSources = &copy
	}
	if len(config.ServiceTransportURLs) > 0 {
		if request.ServiceTransportURLs == nil {
			request.ServiceTransportURLs = map[string]string{}
		}
		for serviceID, endpoint := range config.ServiceTransportURLs {
			request.ServiceTransportURLs[serviceID] = endpoint
		}
	}
	if config.Adapters != nil {
		adapters := make([]contracts.ComponentRequest, len(config.Adapters))
		copy(adapters, config.Adapters)
		request.Adapters = adapters
	}
	if len(config.ProviderPreferences) > 0 {
		if request.ProviderPreferences == nil {
			request.ProviderPreferences = map[string]string{}
		}
		for capability, adapter := range config.ProviderPreferences {
			request.ProviderPreferences[strings.TrimSpace(capability)] = strings.TrimSpace(adapter)
		}
	}
	if len(config.Values) > 0 {
		if request.Values == nil {
			request.Values = map[string]string{}
		}
		for id, value := range config.Values {
			request.Values[id] = string(value)
		}
	}
	if config.Access != nil {
		if request.Values == nil {
			request.Values = map[string]string{}
		}
		mode := strings.TrimSpace(config.Access.Mode)
		email := strings.TrimSpace(config.Access.AdminEmail)
		tenant := strings.TrimSpace(config.Access.AdminTenant)
		if mode != "" {
			encoded, err := json.Marshal(mode)
			if err != nil {
				return contracts.InstallRequest{}, err
			}
			request.Values["gateway.access.mode"] = string(encoded)
		}
		effectiveMode := mode
		if effectiveMode == "" {
			_ = json.Unmarshal([]byte(request.Values["gateway.access.mode"]), &effectiveMode)
		}
		if (email != "" || tenant != "") && effectiveMode != "secured" {
			return contracts.InstallRequest{}, fmt.Errorf("access.adminEmail and access.adminTenant require access.mode \"secured\"")
		}
		if email != "" {
			encoded, err := json.Marshal(email)
			if err != nil {
				return contracts.InstallRequest{}, err
			}
			request.Values["gateway.bootstrap.adminEmail"] = string(encoded)
		}
		if tenant != "" {
			encoded, err := json.Marshal(tenant)
			if err != nil {
				return contracts.InstallRequest{}, err
			}
			request.Values["gateway.bootstrap.tenantId"] = string(encoded)
		}
	}
	if len(config.SecretInputs) > 0 {
		request.SecretInputs = append(request.SecretInputs, config.SecretInputs...)
	}
	if len(config.SecretEnv) > 0 {
		secretIDs := make([]string, 0, len(config.SecretEnv))
		for id := range config.SecretEnv {
			secretIDs = append(secretIDs, id)
		}
		sort.Strings(secretIDs)
		request.SecretInputs = append(request.SecretInputs, secretIDs...)
	}
	for id := range request.Values {
		for _, secretID := range request.SecretInputs {
			if id == secretID {
				return contracts.InstallRequest{}, fmt.Errorf("configuration %q cannot be both a literal value and a secret reference", id)
			}
		}
	}
	return request.Normalize()
}

func validateConfigValues(request contracts.InstallRequest, artifacts []contracts.Artifact) error {
	requirements := make([]contracts.ConfigRequirement, 0)
	for _, artifact := range artifacts {
		requirements = append(requirements, artifact.Config...)
	}
	for id, raw := range request.Values {
		for _, requirement := range requirements {
			if requirement.ID != id {
				continue
			}
			if requirement.Secret {
				return fmt.Errorf("configuration %q is secret and must be supplied by its declared environment reference", id)
			}
			// Marketplace source credentials have a dedicated typed contract that
			// emits references. A raw sources patch could persist authToken values.
			if requirement.Path == "/marketplace/sources" {
				if err := rejectInlineMarketplaceCredentials(raw); err != nil {
					return err
				}
			}
			var value any
			if err := json.Unmarshal([]byte(raw), &value); err != nil {
				continue // The resolver reports invalid JSON with its normal diagnostic.
			}
			for _, secret := range requirements {
				if !secret.Secret || secret.Env == "" {
					continue
				}
				relative, nested := nestedConfigPath(requirement.Path, secret.Path)
				if !nested || len(relative) == 0 {
					continue
				}
				leaf, present := configAtPath(value, relative)
				if !present {
					continue
				}
				reference, isString := leaf.(string)
				if !isString || reference != "${"+secret.Env+"}" {
					return fmt.Errorf("configuration %q contains data for secret requirement %q; use exactly ${%s}", id, secret.ID, secret.Env)
				}
			}
		}
	}
	return nil
}

func rejectInlineMarketplaceCredentials(raw string) error {
	var sources []map[string]any
	if err := json.Unmarshal([]byte(raw), &sources); err != nil {
		return nil // The resolver reports malformed values with its normal diagnostic.
	}
	for _, source := range sources {
		if endpoint, ok := source["url"].(string); ok {
			parsed, err := url.Parse(endpoint)
			if err == nil && parsed.RawQuery != "" {
				return fmt.Errorf("Marketplace source URL must not contain query parameters")
			}
		}
		for _, field := range []string{"authToken", "token", "password"} {
			value, ok := source[field].(string)
			if !ok || value == "" || (strings.HasPrefix(value, "${") && strings.HasSuffix(value, "}")) {
				continue
			}
			return fmt.Errorf("Marketplace source %q contains an inline credential; use an environment reference", field)
		}
	}
	return nil
}

func nestedConfigPath(parent, child string) ([]string, bool) {
	if parent == "" || child == "" || !strings.HasPrefix(parent, "/") || !strings.HasPrefix(child, parent+"/") {
		return nil, false
	}
	segments := strings.Split(strings.TrimPrefix(child, parent+"/"), "/")
	for index, segment := range segments {
		segments[index] = strings.ReplaceAll(strings.ReplaceAll(segment, "~1", "/"), "~0", "~")
	}
	return segments, true
}

func configAtPath(value any, path []string) (any, bool) {
	for _, segment := range path {
		switch current := value.(type) {
		case map[string]any:
			next, ok := current[segment]
			if !ok {
				return nil, false
			}
			value = next
		case []any:
			index, err := strconv.Atoi(segment)
			if err != nil || index < 0 || index >= len(current) {
				return nil, false
			}
			value = current[index]
		default:
			return nil, false
		}
	}
	return value, true
}
