package resolve

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/internal/testfixtures"
)

// case: S-353.1
func TestPlanKeepsMarketplaceDefaultsOutsidePlatformArtifacts(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform-sha256",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
			Requires: []catalog.Requirement{{Capability: "storage", RequiredBy: "platform"}},
		}},
		Adapters: []catalog.Adapter{{
			Component: catalog.Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://example.test/adapters-fs.tgz", SHA256: "adapter-sha256", Config: []catalog.ConfigRequirement{{ID: "openai-api-key", Secret: true, Env: "OPENAI_API_KEY", Services: []string{"gateway"}, Severity: "warning", Hint: "Set OPENAI_API_KEY to enable hosted AI calls."}}},
			Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
		}},
	}
	source = testfixtures.CatalogWithTarballURLs(source)
	withProvenance, err := testfixtures.SealCatalog(source)
	if err != nil {
		t.Fatalf("seal fixture package provenance: %v", err)
	}
	withProvenance.Adapters[0].RuntimeDependencies = []contracts.RuntimeDependency{{
		From: withProvenance.Adapters[0].Package, Package: "@kb-labs/shared-contracts", Range: "^2.0.0", Version: "2.0.1", SHA256: strings.Repeat("d", 64),
		Integrity: "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64)), DependencyType: "dependency", Owner: "marketplace",
		Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}
	adapter := withProvenance.Adapters[0]
	withProvenance.MarketplaceDefaults = []contracts.MarketplacePackagePin{{
		ID: adapter.ID, Package: adapter.Package, Version: adapter.Version,
		PlatformVersion: withProvenance.Platforms[0].Version,
		SHA256:          adapter.SHA256, Integrity: "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64)),
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}
	sealed, err := catalog.Seal(withProvenance)
	if err != nil {
		t.Fatalf("seal release index: %v", err)
	}

	plan, err := PlanWith(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default"}, sealed, Options{})
	if err != nil {
		t.Fatalf("PlanWith: %v", err)
	}
	for _, artifact := range plan.Artifacts {
		if artifact.Package == adapter.Package {
			t.Fatalf("Marketplace adapter root entered platform artifact plan: %#v", artifact)
		}
	}
	if len(plan.MarketplaceDefaults) != 1 || plan.MarketplaceDefaults[0].Package != adapter.Package ||
		plan.MarketplaceDefaults[0].Version != adapter.Version || plan.MarketplaceDefaults[0].PlatformVersion != withProvenance.Platforms[0].Version || plan.MarketplaceDefaults[0].SHA256 != adapter.SHA256 {
		t.Fatalf("resolved Marketplace defaults = %#v", plan.MarketplaceDefaults)
	}
	if got := plan.MarketplaceDefaults[0].RuntimeDependencies; len(got) != 1 || got[0].Package != "@kb-labs/shared-contracts" || got[0].Owner != "marketplace" || got[0].Source == nil || got[0].Source.URL != "https://registry.npmjs.org" {
		t.Fatalf("resolved runtime dependency pins = %#v", got)
	}
	if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].AdapterID != adapter.ID {
		t.Fatalf("provider binding = %#v", plan.ProviderBindings)
	}
	if len(plan.Request.SecretInputs) != 0 {
		t.Fatalf("no-config default install unexpectedly requires external secrets: %#v", plan.Request.SecretInputs)
	}
	request := contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", SecretInputs: []string{"openai-api-key"}}
	if _, err := PlanWith(request, sealed, Options{}); err != nil {
		t.Fatalf("Marketplace default secret requirement was not collected: %v", err)
	}
}

func TestPartialProviderReplacementKeepsMultiCapabilityMarketplaceDefaultOutsidePlatformGraph(t *testing.T) {
	source := catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform-sha256", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "storage", RequiredBy: "platform"}, {Capability: "analytics", RequiredBy: "platform"}}}},
		Adapters: []catalog.Adapter{
			{Component: catalog.Component{ID: "sqlite", Version: "2.0.0", Package: "@kb/adapters-sqlite", Tarball: "https://example.test/sqlite.tgz", SHA256: "sqlite-sha256"}, Provides: []string{"storage", "analytics"}, DefaultFor: []string{"analytics"}},
			{Component: catalog.Component{ID: "custom", Version: "2.0.0", Package: "@kb/adapters-custom", Tarball: "https://example.test/custom.tgz", SHA256: "custom-sha256"}, Provides: []string{"storage"}},
		},
	}
	source = testfixtures.CatalogWithTarballURLs(source)
	withProvenance, err := testfixtures.SealCatalog(source)
	if err != nil {
		t.Fatalf("seal fixture provenance: %v", err)
	}
	defaultAdapter := withProvenance.Adapters[0]
	withProvenance.MarketplaceDefaults = []contracts.MarketplacePackagePin{{ID: defaultAdapter.ID, Package: defaultAdapter.Package, Version: defaultAdapter.Version, PlatformVersion: "2.0.0", SHA256: defaultAdapter.SHA256, Integrity: "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64)), Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}}
	sealed, err := catalog.Seal(withProvenance)
	if err != nil {
		t.Fatalf("seal catalog: %v", err)
	}
	plan, err := PlanWith(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", ProviderPreferences: map[string]string{"storage": "custom"}}, sealed, Options{})
	if err != nil {
		t.Fatalf("PlanWith explicit provider: %v", err)
	}
	if len(plan.MarketplaceDefaults) != 1 || plan.MarketplaceDefaults[0].ID != "sqlite" {
		t.Fatalf("partial provider replacement dropped useful Marketplace default: %#v", plan.MarketplaceDefaults)
	}
	found := false
	defaultInPlatform := false
	for _, artifact := range plan.Artifacts {
		if artifact.Package == "@kb/adapters-custom" {
			found = true
		}
		if artifact.Package == "@kb/adapters-sqlite" {
			defaultInPlatform = true
		}
	}
	if !found {
		t.Fatalf("explicit provider artifact missing: %#v", plan.Artifacts)
	}
	if defaultInPlatform {
		t.Fatalf("Marketplace default leaked into sealed platform artifacts: %#v", plan.Artifacts)
	}
}
