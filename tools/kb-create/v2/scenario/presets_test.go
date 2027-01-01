package scenario

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/internal/testfixtures"
	"github.com/kb-labs/create/v2/resolve"
)

// case: S-409.1, S-409.4
func TestProductPresetsAreCompleteAndValid(t *testing.T) {
	presets := ProductPresets()
	if len(presets) != 5 {
		t.Fatalf("len(ProductPresets()) = %d, want 5", len(presets))
	}
	wantIDs := []string{"ai-control-plane", "custom-plugins", "git-release", "team-gateway", "minimal"}
	if got := PresetIDs(); !reflect.DeepEqual(got, wantIDs) {
		t.Fatalf("PresetIDs() = %v, want %v", got, wantIDs)
	}
	for _, p := range presets {
		if p.Title == "" || p.Summary == "" {
			t.Errorf("preset %q missing title or summary", p.ID)
		}
		if _, err := Load(p.ScenarioID); err != nil {
			t.Errorf("preset %q references unknown scenario %q: %v", p.ID, p.ScenarioID, err)
		}
		if p.AccessMode != "local" && p.AccessMode != "secured" {
			t.Errorf("preset %q has invalid accessMode %q", p.ID, p.AccessMode)
		}
		if _, err := ResolveOfficialPlugins(p.OfficialPlugins); err != nil {
			t.Errorf("preset %q has invalid official plugins %v: %v", p.ID, p.OfficialPlugins, err)
		}
		looked, ok := LookupPreset(p.ID)
		if !ok || looked.ID != p.ID {
			t.Errorf("LookupPreset(%q) failed", p.ID)
		}
	}
	// Mutating returned slice must not corrupt canonical presets.
	presets[0].OfficialPlugins[0] = "corrupted"
	fresh, _ := LookupPreset("ai-control-plane")
	if fresh.OfficialPlugins[0] != "agents" {
		t.Fatalf("ProductPresets leaked mutable slice reference: %v", fresh.OfficialPlugins)
	}
}

// case: S-409.1
func TestOnboardingMetadataSaveAndLoad(t *testing.T) {
	root := filepath.Join(t.TempDir(), "platform")
	meta := OnboardingMetadata{Preset: "custom-plugins"}
	if err := SaveOnboardingMetadata(root, meta); err != nil {
		t.Fatalf("SaveOnboardingMetadata: %v", err)
	}
	loaded, found, err := LoadOnboardingMetadata(root)
	if err != nil {
		t.Fatalf("LoadOnboardingMetadata: %v", err)
	}
	if !found {
		t.Fatal("expected onboarding metadata to be found")
	}
	if loaded.Schema != OnboardingSchema || loaded.Preset != "custom-plugins" || loaded.Title == "" || loaded.InstalledAt == "" {
		t.Fatalf("unexpected loaded metadata: %+v", loaded)
	}
	path, err := onboardingMetadataPath(root)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("onboarding.json mode = %o, want 0600", info.Mode().Perm())
	}
}

func presetTestCatalog() catalog.Catalog {
	return testfixtures.MustSealCatalog(catalog.Catalog{
		Schema:   catalog.Schema,
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID:      "platform",
			Version: "2.0.0",
			Package: "@kb/platform",
			SHA256:  "platform",
			Host:    &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{
				{ID: "gateway", Command: "gateway", Required: true},
				{ID: "workflow"},
				{ID: "mcp-daemon"},
				{ID: "studio"},
			}}},
			ServiceSelection: &catalog.ServiceSelectionMetadata{
				BaselineServices: []string{"gateway"},
				OptionalComponents: map[string][]string{
					"workflow": {"workflow"},
					"mcp":      {"mcp-daemon"},
					"studio":   {"studio"},
				},
			},
			Requires: []catalog.Requirement{{Capability: "serviceTransport", RequiredBy: "platform"}},
			Config: []catalog.ConfigRequirement{
				{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
				{ID: "gateway.bootstrap.adminEmail", Path: "/gateway/auth/bootstrap/adminEmail"},
				{ID: "gateway.bootstrap.password", Secret: true, Generate: true, Env: "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD", Services: []string{"gateway"}},
				{ID: "gateway.jwtSecret", Secret: true, Generate: true, Env: "GATEWAY_JWT_SECRET", Services: []string{"gateway"}},
				{ID: "gateway.authStorage.filename", Path: "/platform/adapterOptions/documentDatabase/filename", Default: `"database/kb.sqlite"`},
			},
		}},
		SDKs: []catalog.Component{{ID: "sdk", Version: "2.0.0", Package: "@kb/sdk", SHA256: "sdk"}},
		Adapters: []catalog.Adapter{
			{Component: catalog.Component{ID: "sqlite-stores", Version: "1", Package: "@kb/sqlite", SHA256: "sqlite"}, Provides: []string{"documentDatabase"}},
			{Component: catalog.Component{ID: "service-transport-http", Version: "1", Package: "@kb/transport", SHA256: "transport"}, Provides: []string{"serviceTransport"}},
		},
	})
}

// case: S-409.1, S-409.4
func TestCompilePresetResolvesAllPresets(t *testing.T) {
	src := presetTestCatalog()
	wantPluginsByPreset := map[string][]string{
		"ai-control-plane": {"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/commit", "@kb-labs/release", "@kb-labs/workflow-studio"},
		"custom-plugins":   {"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		"git-release":      {"@kb-labs/commit", "@kb-labs/release", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		"team-gateway":     {"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/commit", "@kb-labs/release", "@kb-labs/workflow-studio"},
		"minimal":          nil,
	}
	for _, p := range ProductPresets() {
		t.Run(p.ID, func(t *testing.T) {
			var extra map[string]json.RawMessage
			if p.AccessMode == "secured" {
				extra = map[string]json.RawMessage{
					"admin.email": json.RawMessage(`"admin@example.com"`),
				}
			}
			base := contracts.InstallRequest{
				Schema:       contracts.RequestSchema,
				PlatformRoot: t.TempDir(),
				Platform:     contracts.VersionSelector{Channel: contracts.ChannelStable},
				Policy:       contracts.PolicyCompatible,
				Source:       contracts.SourceRegistry,
			}
			req, err := CompilePreset(p, base, extra)
			if err != nil {
				t.Fatalf("CompilePreset(%q): %v", p.ID, err)
			}
			if req.ScenarioID != p.ScenarioID {
				t.Fatalf("ScenarioID = %q, want %q", req.ScenarioID, p.ScenarioID)
			}
			wantComponents := SortedComponents(p.Components)
			if req.Components == nil || !reflect.DeepEqual(*req.Components, wantComponents) {
				t.Fatalf("Components = %v, want %v", req.Components, wantComponents)
			}
			wantPlugins, err := ResolveOfficialPlugins(p.OfficialPlugins)
			if err != nil {
				t.Fatalf("ResolveOfficialPlugins(%q): %v", p.ID, err)
			}
			if expected, ok := wantPluginsByPreset[p.ID]; ok {
				if !reflect.DeepEqual(wantPlugins, expected) {
					t.Fatalf("preset %q OfficialPlugins resolved to %v, want %v", p.ID, wantPlugins, expected)
				}
			} else {
				t.Fatalf("missing expected plugin table entry for preset %q", p.ID)
			}
			if len(req.MarketplaceInstallSpecs) != len(wantPlugins) || !reflect.DeepEqual(req.MarketplaceInstallSpecs, wantPlugins) {
				t.Fatalf("MarketplaceInstallSpecs = %v, want %v", req.MarketplaceInstallSpecs, wantPlugins)
			}
			if p.ID == "minimal" {
				if len(*req.Components) != 0 {
					t.Fatalf("minimal Components = %v, want empty", *req.Components)
				}
				if len(req.MarketplaceInstallSpecs) != 0 {
					t.Fatalf("minimal MarketplaceInstallSpecs = %v, want empty", req.MarketplaceInstallSpecs)
				}
			}
			if p.ID == "custom-plugins" && slices.Contains(req.MarketplaceInstallSpecs, "@kb-labs/commit") {
				t.Fatalf("custom-plugins must not inherit @kb-labs/commit: %v", req.MarketplaceInstallSpecs)
			}
			if p.AccessMode != "" {
				wantMode, _ := json.Marshal(p.AccessMode)
				if req.Values["gateway.access.mode"] != string(wantMode) {
					t.Fatalf("gateway.access.mode = %q, want %q", req.Values["gateway.access.mode"], string(wantMode))
				}
			}
			if _, err := resolve.Plan(req, src); err != nil {
				t.Fatalf("resolve.Plan(%q): %v", p.ID, err)
			}
		})
	}
	// Caller-supplied MarketplaceInstallSpecs are preserved rather than replaced by preset or scenario defaults.
	aiPreset, _ := LookupPreset("ai-control-plane")
	req, err := CompilePreset(aiPreset, contracts.InstallRequest{
		Schema:                  contracts.RequestSchema,
		PlatformRoot:            t.TempDir(),
		Platform:                contracts.VersionSelector{Channel: contracts.ChannelStable},
		MarketplaceInstallSpecs: []string{"@kb-labs/release"},
	}, nil)
	if err != nil {
		t.Fatalf("CompilePreset with explicit specs: %v", err)
	}
	wantSpecs := []string{"@kb-labs/release"}
	if !reflect.DeepEqual(req.MarketplaceInstallSpecs, wantSpecs) {
		t.Fatalf("MarketplaceInstallSpecs = %v, want %v", req.MarketplaceInstallSpecs, wantSpecs)
	}
	// Secured preset without admin.email fails cleanly via scenario.Compile.
	teamPreset, _ := LookupPreset("team-gateway")
	if _, err := CompilePreset(teamPreset, contracts.InstallRequest{
		Schema:       contracts.RequestSchema,
		PlatformRoot: t.TempDir(),
		Platform:     contracts.VersionSelector{Channel: contracts.ChannelStable},
	}, nil); err == nil || !strings.Contains(err.Error(), "admin.email") {
		t.Fatalf("expected missing admin.email error for team-gateway without extra answers, got %v", err)
	}
}

// case: S-409.8
func TestPresetCanarySelectsMarketplaceChannel(t *testing.T) {
	preset, _ := LookupPreset("custom-plugins")
	base := contracts.InstallRequest{Schema: contracts.RequestSchema, PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}}
	req, err := CompilePreset(preset, base, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"@kb-labs/agents@canary", "@kb-labs/mind@canary", "@kb-labs/workflow-studio@canary"}
	if !reflect.DeepEqual(req.MarketplaceInstallSpecs, want) {
		t.Fatalf("specs = %v, want %v", req.MarketplaceInstallSpecs, want)
	}
	stable := base
	stable.Platform.Channel = contracts.ChannelStable
	stableReq, err := CompilePreset(preset, stable, nil)
	if err != nil || !reflect.DeepEqual(stableReq.MarketplaceInstallSpecs, []string{"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/workflow-studio"}) {
		t.Fatalf("stable specs: %v, %v", stableReq.MarketplaceInstallSpecs, err)
	}
	base.MarketplaceInstallSpecs = []string{"@kb-labs/agents@2.124.1-canary.1"}
	req, err = CompilePreset(preset, base, nil)
	if err != nil || !reflect.DeepEqual(req.MarketplaceInstallSpecs, base.MarketplaceInstallSpecs) {
		t.Fatalf("explicit specs: %v, %v", req.MarketplaceInstallSpecs, err)
	}
}

// case: S-409.8
func TestOfficialMarketplaceSpecsForChannelPreservesExplicitSpecs(t *testing.T) {
	input := []string{"@kb-labs/agents", "@kb-labs/mind@2.124.1-canary.1", "@other/plugin", "@kb-labs/commit@canary"}
	want := []string{"@kb-labs/agents@canary", "@kb-labs/mind@2.124.1-canary.1", "@other/plugin", "@kb-labs/commit@canary"}
	got := OfficialMarketplaceSpecsForChannel(input, contracts.ChannelCanary)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("specs = %v, want %v", got, want)
	}
	if !reflect.DeepEqual(OfficialMarketplaceSpecsForChannel(got, contracts.ChannelCanary), want) {
		t.Fatal("channel selection must be idempotent")
	}
	if input[0] != "@kb-labs/agents" {
		t.Fatal("channel selection mutated input")
	}
}
