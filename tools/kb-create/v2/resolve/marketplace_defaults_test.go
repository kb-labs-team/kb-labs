package resolve

import (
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
			Component: catalog.Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://example.test/adapters-fs.tgz", SHA256: "adapter-sha256"},
			Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
		}},
	}
	source = testfixtures.CatalogWithTarballURLs(source)
	withProvenance, err := testfixtures.SealCatalog(source)
	if err != nil {
		t.Fatalf("seal fixture package provenance: %v", err)
	}
	adapter := withProvenance.Adapters[0]
	provenance := withProvenance.Provenance[0]
	withProvenance.MarketplaceDefaults = []contracts.MarketplacePackagePin{{
		ID: adapter.ID, Package: adapter.Package, Version: adapter.Version,
		SHA256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Integrity: "sha512-bWFya2V0cGxhY2Utc291cmNl",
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
		plan.MarketplaceDefaults[0].Version != adapter.Version || plan.MarketplaceDefaults[0].SHA256 == adapter.SHA256 || plan.MarketplaceDefaults[0].Integrity == provenance.Integrity {
		t.Fatalf("resolved Marketplace defaults = %#v", plan.MarketplaceDefaults)
	}
	if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].AdapterID != adapter.ID {
		t.Fatalf("provider binding = %#v", plan.ProviderBindings)
	}
}
