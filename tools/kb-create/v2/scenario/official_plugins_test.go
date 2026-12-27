package scenario

import (
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/contracts"
	marketplaceinstallspec "github.com/kb-labs/create/v2/marketplace/install_spec"
)

func TestOfficialPluginsDeclareRelease1SetWithCommitDefault(t *testing.T) {
	plugins := OfficialPlugins()
	wantIDs := []string{"agents", "mind", "review", "commit", "release", "workflow-studio"}
	wantSpecs := []string{
		"@kb-labs/agents",
		"@kb-labs/mind",
		"@kb-labs/review",
		"@kb-labs/commit",
		"@kb-labs/release",
		"@kb-labs/workflow-studio",
	}
	if len(plugins) != len(wantIDs) {
		t.Fatalf("OfficialPlugins() len = %d, want %d (%#v)", len(plugins), len(wantIDs), plugins)
	}
	for i, plugin := range plugins {
		if plugin.ID != wantIDs[i] || plugin.Spec != wantSpecs[i] {
			t.Errorf("plugin[%d] = %#v, want id=%q spec=%q", i, plugin, wantIDs[i], wantSpecs[i])
		}
		if strings.TrimSpace(plugin.Description) == "" {
			t.Errorf("plugin %q missing description", plugin.ID)
		}
		if err := marketplaceinstallspec.Validate(plugin.Spec); err != nil {
			t.Errorf("plugin %q spec %q invalid: %v", plugin.ID, plugin.Spec, err)
		}
	}
	defaults := DefaultOfficialPlugins()
	if len(defaults) != 2 || defaults[0].Spec != "@kb-labs/commit" || defaults[1].Spec != "@kb-labs/workflow-studio" {
		t.Fatalf("DefaultOfficialPlugins() = %#v, want [@kb-labs/commit @kb-labs/workflow-studio]", defaults)
	}
	// Mutating the returned slice must not affect subsequent calls.
	plugins[0].ID = "mutated"
	if got := OfficialPlugins()[0].ID; got != "agents" {
		t.Fatalf("OfficialPlugins() did not return a defensive copy: got %q", got)
	}
}

func TestResolveOfficialPluginsHandlesIDsSpecsDeduplicationAndErrors(t *testing.T) {
	got, err := ResolveOfficialPlugins([]string{" agents ", "@kb-labs/mind", "REVIEW", "agents", "@kb-labs/commit", "", "release", "workflow-studio"})
	if err != nil {
		t.Fatalf("ResolveOfficialPlugins() error = %v", err)
	}
	want := []string{
		"@kb-labs/agents",
		"@kb-labs/mind",
		"@kb-labs/review",
		"@kb-labs/commit",
		"@kb-labs/release",
		"@kb-labs/workflow-studio",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ResolveOfficialPlugins() = %#v, want %#v", got, want)
	}
	if empty, err := ResolveOfficialPlugins(nil); err != nil || empty != nil {
		t.Fatalf("ResolveOfficialPlugins(nil) = %#v, %v, want nil, nil", empty, err)
	}
	if _, err := ResolveOfficialPlugins([]string{"unknown-plugin"}); err == nil || !strings.Contains(err.Error(), "agents, mind, review, commit, release, workflow-studio") {
		t.Fatalf("expected unknown plugin error listing available IDs, got %v", err)
	}
}

func TestCompileDeduplicatesMarketplaceSpecsAndKeepsPluginsEmpty(t *testing.T) {
	definition, err := Load("explore")
	if err != nil {
		t.Fatal(err)
	}
	state, err := New(definition)
	if err != nil {
		t.Fatal(err)
	}
	baseSpecs := []string{"@kb-labs/agents", "@kb-labs/commit"}
	base := contracts.InstallRequest{
		PlatformRoot:            t.TempDir(),
		Platform:                contracts.VersionSelector{Channel: contracts.ChannelStable},
		ServiceProfile:          "default",
		Source:                  contracts.SourceRegistry,
		Policy:                  contracts.PolicyCompatible,
		MarketplaceInstallSpecs: baseSpecs,
	}
	request, err := Compile(definition, state, base)
	if err != nil {
		t.Fatalf("Compile() error = %v", err)
	}
	if len(request.Plugins) != 0 {
		t.Fatalf("request.Plugins must remain empty, got %#v", request.Plugins)
	}
	want := []string{"@kb-labs/agents", "@kb-labs/commit", "@kb-labs/workflow-studio"}
	if !reflect.DeepEqual(request.MarketplaceInstallSpecs, want) {
		t.Fatalf("MarketplaceInstallSpecs = %#v, want %#v", request.MarketplaceInstallSpecs, want)
	}
}
