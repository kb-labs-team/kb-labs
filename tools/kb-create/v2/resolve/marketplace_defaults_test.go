package resolve

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/internal/testfixtures"
)

// case: S-375.1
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

func TestHistoricalPlatformSelectsItsExactMarketplaceCapabilityPin(t *testing.T) {
	adapterPackage := "@kb-labs/adapters-service-transport-http"
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.1"},
		Platforms: []catalog.PlatformBundle{
			{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform-200", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "serviceTransport", RequiredBy: "platform"}}},
			{ID: "platform", Version: "2.0.1", Package: "@kb/platform", SHA256: "platform-201", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "serviceTransport", RequiredBy: "platform"}}},
		},
		Adapters: []catalog.Adapter{
			{Component: catalog.Component{ID: "service-transport-http", Version: "2.0.0", Package: adapterPackage}, Provides: []string{"serviceTransport"}},
			{Component: catalog.Component{ID: "secondary-transport", Version: "2.0.1", Package: "@custom/secondary-transport"}, Provides: []string{"serviceTransport"}, DefaultFor: []string{"serviceTransport"}},
			{Component: catalog.Component{ID: "tertiary-transport", Version: "2.0.1", Package: "@custom/tertiary-transport"}, Provides: []string{"serviceTransport"}},
			{Component: catalog.Component{ID: "archived-transport", Version: "2.0.0", Package: "@custom/archived-transport"}, Provides: []string{"serviceTransport"}},
			{Component: catalog.Component{ID: "explicit-transport", Version: "1.0.0", Package: "@custom/transport"}, Provides: []string{"serviceTransport"}},
		},
	}
	source = testfixtures.CatalogWithTarballURLs(source)
	sealed, err := testfixtures.SealCatalog(source)
	if err != nil {
		t.Fatalf("seal platform/adapter package fixtures: %v", err)
	}
	ref := func(id, version string) catalog.AdapterRef {
		for _, adapter := range sealed.Adapters {
			if adapter.ID == id && adapter.Version == version {
				return catalog.AdapterRef{ID: adapter.ID, Package: adapter.Package, Version: adapter.Version, SHA256: adapter.SHA256}
			}
		}
		t.Fatalf("fixture adapter %s@%s is missing", id, version)
		return catalog.AdapterRef{}
	}
	sealed.Platforms[0].AdapterRefs = []catalog.AdapterRef{ref("service-transport-http", "2.0.0"), ref("archived-transport", "2.0.0")}
	sealed.Platforms[1].AdapterRefs = []catalog.AdapterRef{
		ref("service-transport-http", "2.0.0"), ref("secondary-transport", "2.0.1"),
		ref("tertiary-transport", "2.0.1"), ref("explicit-transport", "1.0.0"),
	}
	integrity := "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64))
	for _, version := range []string{"2.0.0", "2.0.1"} {
		if version == "2.0.0" {
			var adapter catalog.Adapter
			for _, candidate := range sealed.Adapters {
				if candidate.ID == "service-transport-http" && candidate.Version == "2.0.0" {
					adapter = candidate
				}
			}
			sealed.MarketplaceDefaults = append(sealed.MarketplaceDefaults, contracts.MarketplacePackagePin{
				ID: adapter.ID, Package: adapter.Package, Version: adapter.Version, PlatformVersion: version,
				SHA256: adapter.SHA256, Integrity: integrity,
				Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
			})
		}
		if version == "2.0.1" {
			for _, candidate := range sealed.Adapters {
				if candidate.ID == "secondary-transport" || candidate.ID == "tertiary-transport" {
					sealed.MarketplaceDefaults = append(sealed.MarketplaceDefaults, contracts.MarketplacePackagePin{
						ID: candidate.ID, Package: candidate.Package, Version: candidate.Version, PlatformVersion: version,
						SHA256: candidate.SHA256, Integrity: integrity,
						Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
					})
				}
			}
		}
	}
	sealed, err = catalog.Seal(sealed)
	if err != nil {
		t.Fatalf("seal exact platform Marketplace pins: %v", err)
	}

	for _, version := range []string{"2.0.0", "2.0.1"} {
		plan, err := PlanWith(contracts.InstallRequest{PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Version: version}, ServiceProfile: "default"}, sealed, Options{})
		if err != nil {
			t.Fatalf("resolve platform %s: %v", version, err)
		}
		wantAdapter := "service-transport-http"
		if version == "2.0.1" {
			wantAdapter = "secondary-transport"
		}
		if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].AdapterID != wantAdapter {
			t.Fatalf("platform %s selected a Marketplace provider from another release: %#v", version, plan.ProviderBindings)
		}
	}

	if _, err := PlanWith(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Version: "2.0.1"}, ServiceProfile: "default",
		Adapters: []contracts.ComponentRequest{{ID: "archived-transport"}},
	}, sealed, Options{}); err == nil || !strings.Contains(err.Error(), "not a member of platform") {
		t.Fatalf("explicit adapter outside platform membership error = %v; want a visible membership conflict", err)
	}
	optionalPlan, err := PlanWith(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Version: "2.0.1"}, ServiceProfile: "default",
		Adapters: []contracts.ComponentRequest{{ID: "service-transport-http", Version: contracts.VersionSelector{Version: "2.0.0"}}},
	}, sealed, Options{})
	if err != nil {
		t.Fatalf("select identical adapter membership row that is optional in the current platform: %v", err)
	}
	if len(optionalPlan.ProviderBindings) != 1 || optionalPlan.ProviderBindings[0].Version != "2.0.0" {
		t.Fatalf("current optional adapter with identical historical pin identity was hidden: %#v", optionalPlan.ProviderBindings)
	}

	for _, request := range []contracts.InstallRequest{
		{ProviderPreferences: map[string]string{"serviceTransport": "secondary-transport"}},
		{Adapters: []contracts.ComponentRequest{{ID: "secondary-transport"}}},
		{ProviderPreferences: map[string]string{"serviceTransport": "tertiary-transport"}},
		{Adapters: []contracts.ComponentRequest{{ID: "tertiary-transport"}}},
	} {
		request.PlatformRoot = t.TempDir()
		request.Platform = contracts.VersionSelector{Version: "2.0.1"}
		request.ServiceProfile = "default"
		plan, err := PlanWith(request, sealed, Options{})
		if err != nil {
			t.Fatalf("explicitly select second pinned provider: %v", err)
		}
		wantAdapter := "secondary-transport"
		if len(request.ProviderPreferences) > 0 && request.ProviderPreferences["serviceTransport"] == "tertiary-transport" ||
			len(request.Adapters) > 0 && request.Adapters[0].ID == "tertiary-transport" {
			wantAdapter = "tertiary-transport"
		}
		if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].AdapterID != wantAdapter {
			t.Fatalf("explicit provider was lost among multiple Marketplace pins: %#v", plan.ProviderBindings)
		}
	}

	customPlan, err := PlanWith(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Version: "2.0.1"}, ServiceProfile: "default",
		ProviderPreferences: map[string]string{"serviceTransport": "explicit-transport"},
	}, sealed, Options{})
	if err != nil {
		t.Fatalf("explicit alternate provider should not be hidden by the Marketplace default pin: %v", err)
	}
	if len(customPlan.ProviderBindings) != 1 || customPlan.ProviderBindings[0].AdapterID != "explicit-transport" {
		t.Fatalf("explicit alternate provider was replaced by the release default: %#v", customPlan.ProviderBindings)
	}
}

func TestPartialProviderReplacementKeepsMultiCapabilityMarketplaceDefaultOutsidePlatformGraph(t *testing.T) {
	source := catalog.Catalog{
		Channels:  map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform-sha256", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "storage", RequiredBy: "platform"}, {Capability: "analytics", RequiredBy: "platform"}}}},
		Adapters: []catalog.Adapter{
			{Component: catalog.Component{ID: "sqlite", Version: "2.0.0", Package: "@kb/adapters-sqlite", Tarball: "https://example.test/sqlite.tgz", SHA256: strings.Repeat("a", 64)}, Provides: []string{"storage", "analytics"}, DefaultFor: []string{"analytics"}},
			{Component: catalog.Component{ID: "custom", Version: "2.0.0", Package: "@kb/adapters-custom", Tarball: "https://example.test/custom.tgz", SHA256: strings.Repeat("b", 64)}, Provides: []string{"storage"}},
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
