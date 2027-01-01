package scenario

import (
	"fmt"
	"strings"

	"github.com/kb-labs/create/v2/contracts"

	marketplaceinstallspec "github.com/kb-labs/create/v2/marketplace/install_spec"
)

// OfficialPlugin declares a selectable Release 1 Marketplace plugin.
// Official plugins always compile into InstallRequest.MarketplaceInstallSpecs
// and never into the release-index InstallRequest.Plugins field.
type OfficialPlugin struct {
	ID          string `json:"id"`
	Spec        string `json:"spec"`
	Description string `json:"description"`
	Default     bool   `json:"default,omitempty"`
}

var officialPlugins = []OfficialPlugin{
	{
		ID:          "agents",
		Spec:        "@kb-labs/agents",
		Description: "AI coding agent runtime, conversations, and tool execution",
	},
	{
		ID:          "mind",
		Spec:        "@kb-labs/mind",
		Description: "Semantic codebase indexing and RAG context retrieval",
	},
	{
		ID:          "commit",
		Spec:        "@kb-labs/commit",
		Description: "Commit message generation and commit plan workflow",
		Default:     true,
	},
	{
		ID:          "release",
		Spec:        "@kb-labs/release",
		Description: "Version bumps, changelogs, and release automation",
	},
	{
		ID:          "workflow-studio",
		Spec:        "@kb-labs/workflow-studio",
		Description: "Visual Workflow Studio — runs, definitions, triggers, and DAG editor",
		Default:     true,
	},
}

// OfficialPlugins returns a copy of the declared Release 1 Marketplace plugins
// in canonical display order.
func OfficialPlugins() []OfficialPlugin {
	result := make([]OfficialPlugin, len(officialPlugins))
	copy(result, officialPlugins)
	return result
}

// DefaultOfficialPlugins returns the subset of official Marketplace plugins
// marked as defaults.
func DefaultOfficialPlugins() []OfficialPlugin {
	result := make([]OfficialPlugin, 0, len(officialPlugins))
	for _, plugin := range officialPlugins {
		if plugin.Default {
			result = append(result, plugin)
		}
	}
	return result
}

// OfficialPluginIDs returns the short IDs of all declared official Marketplace
// plugins in canonical order.
func OfficialPluginIDs() []string {
	ids := make([]string, 0, len(officialPlugins))
	for _, plugin := range officialPlugins {
		ids = append(ids, plugin.ID)
	}
	return ids
}

// ResolveOfficialPlugins maps user-supplied short IDs (e.g. "agents") or full
// package specs (e.g. "@kb-labs/agents") to validated, deduplicated
// Marketplace install specs in selection order.
func ResolveOfficialPlugins(selection []string) ([]string, error) {
	if len(selection) == 0 {
		return nil, nil
	}
	byKey := make(map[string]OfficialPlugin, len(officialPlugins)*2)
	for _, plugin := range officialPlugins {
		byKey[strings.ToLower(plugin.ID)] = plugin
		byKey[strings.ToLower(plugin.Spec)] = plugin
	}
	seen := make(map[string]bool, len(selection))
	result := make([]string, 0, len(selection))
	for _, raw := range selection {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		plugin, ok := byKey[strings.ToLower(trimmed)]
		if !ok {
			return nil, fmt.Errorf("unknown official Marketplace plugin %q (available: %s)", trimmed, strings.Join(OfficialPluginIDs(), ", "))
		}
		if err := marketplaceinstallspec.Validate(plugin.Spec); err != nil {
			return nil, fmt.Errorf("official Marketplace plugin %q has invalid spec %q: %w", plugin.ID, plugin.Spec, err)
		}
		if seen[plugin.Spec] {
			continue
		}
		seen[plugin.Spec] = true
		result = append(result, plugin.Spec)
	}
	if len(result) == 0 {
		return nil, nil
	}
	return result, nil
}

// OfficialMarketplaceSpecsForChannel selects the matching release channel for
// official plugin names produced by the scenario and wizard. Explicit versions
// and non-official specs are preserved.
func OfficialMarketplaceSpecsForChannel(specs []string, channel contracts.Channel) []string {
	if channel != contracts.ChannelCanary {
		return specs
	}
	official := make(map[string]bool, len(officialPlugins))
	for _, plugin := range officialPlugins {
		official[plugin.Spec] = true
	}
	result := append([]string(nil), specs...)
	for i, spec := range result {
		if official[spec] {
			result[i] = spec + "@canary"
		}
	}
	return result
}

// AppendUniqueMarketplaceSpecs returns a new slice combining base and extra
// without duplicates while preserving first-seen order.
func AppendUniqueMarketplaceSpecs(base []string, extra []string) []string {
	if len(base) == 0 && len(extra) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(base)+len(extra))
	result := make([]string, 0, len(base)+len(extra))
	for _, spec := range base {
		if spec == "" || seen[spec] {
			continue
		}
		seen[spec] = true
		result = append(result, spec)
	}
	for _, spec := range extra {
		if spec == "" || seen[spec] {
			continue
		}
		seen[spec] = true
		result = append(result, spec)
	}
	if len(result) == 0 {
		return nil
	}
	return result
}
