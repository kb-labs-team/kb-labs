package scenario

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/versionroot"
)

const OnboardingSchema = "kb.create.onboarding/v1"

// Preset describes a human-first onboarding bundle that compiles cleanly into
// the existing InstallRequest contract without inventing a separate installer
// engine.
type Preset struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Summary            string   `json:"summary"`
	Badge              string   `json:"badge,omitempty"`
	ScenarioID         string   `json:"scenarioId"`
	AccessMode         string   `json:"accessMode"`
	Components         []string `json:"components"`
	OfficialPlugins    []string `json:"officialPlugins,omitempty"`
	UsesAI             bool     `json:"usesAi,omitempty"`
	CustomizeByDefault bool     `json:"customizeByDefault,omitempty"`
}

// OnboardingMetadata records only non-secret preset selection metadata so
// Studio can tailor its first-run First Win card to what the user chose.
type OnboardingMetadata struct {
	Schema      string `json:"schema"`
	Preset      string `json:"preset"`
	Title       string `json:"title"`
	InstalledAt string `json:"installedAt"`
}

var productPresets = []Preset{
	{
		ID:              "ai-control-plane",
		Title:           "Full AI Control Plane",
		Summary:         "Studio, MCP hub, Workflows + agents, mind, commit, release",
		Badge:           "Recommended",
		ScenarioID:      "explore",
		AccessMode:      "local",
		Components:      []string{"mcp", "studio", "workflow"},
		OfficialPlugins: []string{"agents", "mind", "commit", "release", "workflow-studio"},
		UsesAI:          true,
	},
	{
		ID:              "custom-plugins",
		Title:           "Build Custom Plugins with AI",
		Summary:         "Connect Claude/Cursor or built-in agent to generate plugins on demand",
		ScenarioID:      "explore",
		AccessMode:      "local",
		Components:      []string{"mcp", "studio", "workflow"},
		OfficialPlugins: []string{"agents", "mind", "workflow-studio"},
		UsesAI:          true,
	},
	{
		ID:              "git-release",
		Title:           "Safe Git & Releases",
		Summary:         "Local RAG, commit plans, and approval-gated releases",
		ScenarioID:      "explore",
		AccessMode:      "local",
		Components:      []string{"mcp", "studio", "workflow"},
		OfficialPlugins: []string{"commit", "release", "mind", "workflow-studio"},
		UsesAI:          false,
	},
	{
		ID:              "team-gateway",
		Title:           "Unified Gateway & Team Server (Secured)",
		Summary:         "Login, scoped APP_ID tokens, and audit trail for a shared VPS or team",
		ScenarioID:      "custom",
		AccessMode:      "secured",
		Components:      []string{"mcp", "studio", "workflow"},
		OfficialPlugins: []string{"agents", "mind", "commit", "release", "workflow-studio"},
		UsesAI:          false,
	},
	{
		ID:              "minimal",
		Title:           "Minimal (CLI only) / Custom…",
		Summary:         "CLI-only baseline or choose components, plugins, path, and port",
		ScenarioID:      "explore",
		AccessMode:      "local",
		Components:      []string{},
		OfficialPlugins: nil,
		UsesAI:          false,
	},
}

// ProductPresets returns a defensive copy of the canonical human-first presets.
func ProductPresets() []Preset {
	result := make([]Preset, len(productPresets))
	for i, p := range productPresets {
		p.Components = append([]string{}, p.Components...)
		p.OfficialPlugins = append([]string(nil), p.OfficialPlugins...)
		result[i] = p
	}
	return result
}

// PresetIDs returns the canonical preset IDs in display order.
func PresetIDs() []string {
	ids := make([]string, 0, len(productPresets))
	for _, p := range productPresets {
		ids = append(ids, p.ID)
	}
	return ids
}

// LookupPreset finds a preset by case-insensitive ID.
func LookupPreset(id string) (Preset, bool) {
	needle := strings.ToLower(strings.TrimSpace(id))
	for _, p := range productPresets {
		if p.ID == needle {
			p.Components = append([]string{}, p.Components...)
			p.OfficialPlugins = append([]string(nil), p.OfficialPlugins...)
			return p, true
		}
	}
	return Preset{}, false
}

// CompilePreset compiles a product preset through the single canonical scenario
// compiler (Compile), applying preset defaults and optional extra answers.
func CompilePreset(preset Preset, base contracts.InstallRequest, extraAnswers map[string]json.RawMessage) (contracts.InstallRequest, error) {
	def, err := Load(preset.ScenarioID)
	if err != nil {
		return contracts.InstallRequest{}, err
	}
	// Preset.OfficialPlugins is the sole source of truth for preset plugins;
	// do not inherit scenario-level defaults (such as explore.json's @kb-labs/commit).
	def.Plugins = nil
	state, err := New(def)
	if err != nil {
		return contracts.InstallRequest{}, err
	}
	if preset.AccessMode != "" {
		if _, ok := fieldByID(def, "access.mode"); ok {
			rawMode, marshalErr := json.Marshal(preset.AccessMode)
			if marshalErr != nil {
				return contracts.InstallRequest{}, marshalErr
			}
			state, err = Answer(def, state, "access.mode", rawMode)
			if err != nil {
				return contracts.InstallRequest{}, err
			}
		}
	}
	if len(extraAnswers) > 0 {
		keys := make([]string, 0, len(extraAnswers))
		for k := range extraAnswers {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, key := range keys {
			state, err = Answer(def, state, key, extraAnswers[key])
			if err != nil {
				return contracts.InstallRequest{}, err
			}
		}
	}
	if len(base.MarketplaceInstallSpecs) == 0 && len(preset.OfficialPlugins) > 0 {
		specs, resolveErr := ResolveOfficialPlugins(preset.OfficialPlugins)
		if resolveErr != nil {
			return contracts.InstallRequest{}, resolveErr
		}
		specs = OfficialMarketplaceSpecsForChannel(specs, base.Platform.Channel)
		base.MarketplaceInstallSpecs = AppendUniqueMarketplaceSpecs(base.MarketplaceInstallSpecs, specs)
	}
	if base.Components == nil {
		components := SortedComponents(preset.Components)
		base.Components = &components
	}
	if base.ServiceProfile == "" {
		base.ServiceProfile = "default"
	}
	return Compile(def, state, base)
}

// SortedComponents returns a deduplicated, sorted copy of component IDs.
func SortedComponents(items []string) []string {
	if len(items) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		item := strings.TrimSpace(raw)
		if item == "" {
			continue
		}
		if _, ok := seen[item]; ok {
			continue
		}
		seen[item] = struct{}{}
		out = append(out, item)
	}
	sort.Strings(out)
	return out
}

func onboardingMetadataPath(installRoot string) (string, error) {
	layout, err := versionroot.New(installRoot)
	if err != nil {
		return "", err
	}
	return filepath.Join(layout.SharedStateDir(), "onboarding.json"), nil
}

// SaveOnboardingMetadata atomically persists non-secret onboarding preset
// metadata under the installation's shared state directory (mode 0600).
func SaveOnboardingMetadata(platformRoot string, meta OnboardingMetadata) error {
	if strings.TrimSpace(meta.Preset) == "" {
		return fmt.Errorf("onboarding preset ID is required")
	}
	if meta.Schema == "" {
		meta.Schema = OnboardingSchema
	}
	if meta.InstalledAt == "" {
		meta.InstalledAt = time.Now().UTC().Format(time.RFC3339)
	}
	if meta.Title == "" {
		if preset, ok := LookupPreset(meta.Preset); ok {
			meta.Title = preset.Title
		}
	}
	// Strip any unexpected fields by marshaling only the explicit non-secret struct.
	clean := OnboardingMetadata{
		Schema:      meta.Schema,
		Preset:      meta.Preset,
		Title:       meta.Title,
		InstalledAt: meta.InstalledAt,
	}
	data, err := json.MarshalIndent(clean, "", "  ")
	if err != nil {
		return err
	}
	path, err := onboardingMetadataPath(platformRoot)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// LoadOnboardingMetadata reads persisted non-secret onboarding metadata if present.
func LoadOnboardingMetadata(platformRoot string) (OnboardingMetadata, bool, error) {
	path, err := onboardingMetadataPath(platformRoot)
	if err != nil {
		return OnboardingMetadata{}, false, err
	}
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return OnboardingMetadata{}, false, nil
	}
	if err != nil {
		return OnboardingMetadata{}, false, err
	}
	var meta OnboardingMetadata
	if err := json.Unmarshal(data, &meta); err != nil {
		return OnboardingMetadata{}, false, fmt.Errorf("decode onboarding metadata: %w", err)
	}
	if meta.Schema != OnboardingSchema {
		return OnboardingMetadata{}, false, fmt.Errorf("unsupported onboarding metadata schema %q", meta.Schema)
	}
	return meta, true, nil
}
