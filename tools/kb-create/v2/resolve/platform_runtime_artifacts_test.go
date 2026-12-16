package resolve

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/internal/testfixtures"
)

// case: S-353.2
func TestPlanCarriesExactSelectedPlatformRuntimeClosureForMarketplaceBootstrap(t *testing.T) {
	platformIntegrity := testIntegrity('p')
	sdkIntegrity := testIntegrity('s')
	coreIntegrity := testIntegrity('c')
	platformSHA := strings.Repeat("1", 64)
	sdkSHA := strings.Repeat("2", 64)
	coreSHA := strings.Repeat("3", 64)
	adapterSHA := strings.Repeat("4", 64)
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb-labs/core-runtime", Tarball: "https://registry.test/core-runtime-2.0.0.tgz", SHA256: platformSHA,
			Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}},
			AdapterRefs: []catalog.AdapterRef{{ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: adapterSHA}},
			RuntimeArtifacts: []contracts.PlatformRuntimeArtifact{
				{Package: "@kb-labs/core-runtime", Version: "2.0.0", Tarball: "https://registry.test/core-runtime-2.0.0.tgz", SHA256: platformSHA, Integrity: platformIntegrity},
				{Package: "@kb-labs/sdk", Version: "2.0.0", Tarball: "https://registry.test/sdk-2.0.0.tgz", SHA256: sdkSHA, Integrity: sdkIntegrity},
				{Package: "@kb-labs/core-platform", Version: "2.0.1", Tarball: "https://registry.test/core-platform-2.0.1.tgz", SHA256: coreSHA, Integrity: coreIntegrity},
			},
		}},
		SDKs: []catalog.Component{{ID: "sdk", Version: "2.0.0", Package: "@kb-labs/sdk", Tarball: "https://registry.test/sdk-2.0.0.tgz", SHA256: sdkSHA}},
		Adapters: []catalog.Adapter{{
			Component: catalog.Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://registry.test/adapters-fs-2.0.0.tgz", SHA256: adapterSHA},
			Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
			RuntimeDependencies: []contracts.RuntimeDependency{
				{From: "@kb-labs/adapters-fs", Package: "@kb-labs/sdk", Range: "^2.0.0", Version: "2.0.0", SHA256: sdkSHA, Integrity: sdkIntegrity, DependencyType: "peer", Owner: "platform"},
				{From: "@kb-labs/sdk", Package: "@kb-labs/core-platform", Range: "^2.0.0", Version: "2.0.1", SHA256: coreSHA, Integrity: coreIntegrity, DependencyType: "peer", Owner: "platform"},
			},
		}},
		MarketplaceDefaults: []contracts.MarketplacePackagePin{{
			ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", PlatformVersion: "2.0.0", SHA256: adapterSHA,
			Integrity: testIntegrity('a'), Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.test"},
		}},
		Provenance: []catalog.ArtifactProvenance{
			{Package: "@kb-labs/core-runtime", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: platformIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: platformSHA}},
			{Package: "@kb-labs/sdk", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: sdkIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: sdkSHA}},
			{Package: "@kb-labs/core-platform", Version: "2.0.1", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: coreIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: coreSHA}},
			{Package: "@kb-labs/adapters-fs", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "marketplace", Integrity: testIntegrity('a'), ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: adapterSHA}},
		},
	}
	testfixtures.WithSyntheticServiceSelection(&source)
	sealed, err := catalog.Seal(source)
	if err != nil {
		t.Fatalf("seal platform/Marketplace candidate: %v", err)
	}
	plan, err := PlanWith(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), ServiceProfile: "default", Platform: contracts.VersionSelector{Version: "2.0.0"}, SDK: contracts.VersionSelector{Version: "2.0.0"},
	}, sealed, Options{})
	if err != nil {
		t.Fatalf("resolve selected candidate: %v", err)
	}
	if len(plan.MarketplaceDefaults) != 1 || len(plan.MarketplaceDefaults[0].RuntimeDependencies) != 2 {
		t.Fatalf("Marketplace runtime edges were not retained: %#v", plan.MarketplaceDefaults)
	}
	if len(plan.PlatformRuntimeArtifacts) != 1 {
		t.Fatalf("selected transitive platform runtime artifacts = %#v, want only absent core-platform package", plan.PlatformRuntimeArtifacts)
	}
	if len(plan.PlatformRuntimeProviders) != 1 || plan.PlatformRuntimeProviders[0] != "@kb-labs/core-platform" {
		t.Fatalf("required peer provider packages = %#v, want the sealed core-platform artifact", plan.PlatformRuntimeProviders)
	}
	missingProviderPlan := plan
	missingProviderPlan.PlatformRuntimeProviders = nil
	if err := contracts.ValidatePlanArtifactIdentities(missingProviderPlan); err == nil {
		t.Fatal("plan without the required platform peer provider passed identity validation")
	}
	got := plan.PlatformRuntimeArtifacts[0]
	if got.Package != "@kb-labs/core-platform" || got.Version != "2.0.1" || got.SHA256 != coreSHA || got.Provenance.Integrity != coreIntegrity || got.Tarball != "https://registry.test/core-platform-2.0.1.tgz" {
		t.Fatalf("resolved platform runtime artifact = %#v", got)
	}
	for _, artifact := range plan.Artifacts {
		if artifact.Package == got.Package {
			t.Fatalf("transitive runtime package %q was made a direct install root", got.Package)
		}
	}
}

func testIntegrity(value byte) string {
	return "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat(string(value), 64)))
}
