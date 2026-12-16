package catalog

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/contracts"
)

func marketplaceDefaultsFixture() Catalog {
	marketplaceSHA256 := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	marketplaceIntegrity := "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 64)))
	return Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform-sha256",
			Host:        &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles:    map[string]contracts.ServiceGraph{"default": {}},
			AdapterRefs: []AdapterRef{{ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: marketplaceSHA256}},
		}},
		Adapters: []Adapter{{
			Component: Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://registry.npmjs.org/@kb-labs/adapters-fs/-/adapters-fs-2.0.0.tgz", SHA256: marketplaceSHA256},
			Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
		}},
		MarketplaceDefaults: []contracts.MarketplacePackagePin{{
			ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", PlatformVersion: "2.0.0",
			SHA256: marketplaceSHA256, Integrity: marketplaceIntegrity,
			Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
		}},
	}
}

func TestCatalogRejectsDuplicateGlobalAdapterIdentities(t *testing.T) {
	tests := []struct {
		name      string
		duplicate Adapter
		want      string
	}{
		{
			name: "adapter id and version with different runtime projection",
			duplicate: Adapter{Component: Component{
				ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://example.test/other.tgz", SHA256: strings.Repeat("c", 64),
			}},
			want: "repeats adapter identity",
		},
		{
			name: "package and version under another adapter id",
			duplicate: Adapter{Component: Component{
				ID: "renamed", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://example.test/other.tgz", SHA256: strings.Repeat("c", 64),
			}},
			want: "repeats adapter package identity",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			source := marketplaceDefaultsFixture()
			source.Adapters = append(source.Adapters, test.duplicate)
			if _, err := Seal(source); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Seal error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestCatalogRequiresPlatformMembershipForAdapterMetadataAndPins(t *testing.T) {
	t.Run("missing membership is not inferred from global metadata", func(t *testing.T) {
		source := marketplaceDefaultsFixture()
		source.Platforms[0].AdapterRefs = nil
		if _, err := Seal(source); err == nil || !strings.Contains(err.Error(), "adapterRefs must declare") {
			t.Fatalf("Seal error = %v, want explicit membership requirement", err)
		}
	})
	t.Run("default pin must reference membership", func(t *testing.T) {
		source := marketplaceDefaultsFixture()
		source.Platforms[0].AdapterRefs = []AdapterRef{}
		if _, err := Seal(source); err == nil || !strings.Contains(err.Error(), "does not reference an exact adapter row") {
			t.Fatalf("Seal error = %v, want pin membership rejection", err)
		}
	})
}

// case: S-353.1
func TestSealMarketplaceDefaultsRemainSeparateFromPlatformArtifacts(t *testing.T) {
	source := marketplaceDefaultsFixture()
	sealed, err := Seal(source)
	if err != nil {
		t.Fatalf("Seal rejected valid Marketplace defaults: %v", err)
	}
	if len(sealed.Platforms[0].Members) != 0 {
		t.Fatalf("Marketplace defaults leaked into platform members: %#v", sealed.Platforms[0].Members)
	}
	verified, err := VerifyCatalog(sealed)
	if err != nil {
		t.Fatalf("VerifyCatalog: %v", err)
	}
	loaded, err := verified.Catalog()
	if err != nil {
		t.Fatalf("read verified catalog: %v", err)
	}
	if len(loaded.MarketplaceDefaults) != 1 {
		t.Fatalf("Marketplace default pins = %#v, want one", loaded.MarketplaceDefaults)
	}
	pin := loaded.MarketplaceDefaults[0]
	if pin.ID != "fs" || pin.Package != "@kb-labs/adapters-fs" || pin.Version != "2.0.0" || pin.PlatformVersion != "2.0.0" || pin.SHA256 != source.Adapters[0].SHA256 || !strings.HasPrefix(pin.Integrity, "sha512-") || pin.Source.Kind != "npm" || pin.Source.URL != "https://registry.npmjs.org" {
		t.Fatalf("Marketplace default pin = %#v", pin)
	}
}

// case: S-353.1
func TestSealRejectsMarketplaceDefaultPinsWithoutMatchingVerifiedPackage(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*Catalog)
		want   string
	}{
		{
			name:   "missing digest",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].SHA256 = "" },
			want:   "digest",
		},
		{
			name:   "missing integrity",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].Integrity = "" },
			want:   "integrity",
		},
		{
			name:   "malformed integrity",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].Integrity = "sha512-not-base64" },
			want:   "integrity",
		},
		{
			name:   "digest differs from verified Marketplace adapter metadata",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].SHA256 = strings.Repeat("c", 64) },
			want:   "digest",
		},
		{
			name:   "platform version does not match a bundle",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].PlatformVersion = "3.0.0" },
			want:   "platform",
		},
		{
			name: "unsupported source",
			mutate: func(source *Catalog) {
				source.MarketplaceDefaults[0].Source = contracts.MarketplaceSourcePin{Kind: "ambient-registry", URL: "https://example.test"}
			},
			want: "source",
		},
		{
			name:   "unmatched adapter version",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].Version = "2.0.1" },
			want:   "adapter",
		},
		{
			name:   "unmatched adapter package",
			mutate: func(source *Catalog) { source.MarketplaceDefaults[0].Package = "@kb-labs/adapters-other" },
			want:   "adapter",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			source := marketplaceDefaultsFixture()
			test.mutate(&source)
			_, err := Seal(source)
			if err == nil || !strings.Contains(strings.ToLower(err.Error()), test.want) {
				t.Fatalf("Seal error = %v, want mention of %q", err, test.want)
			}
		})
	}
}

func TestMarketplaceDefaultAllowsRequiredServiceTransportWithoutDefaultFor(t *testing.T) {
	source := marketplaceDefaultsFixture()
	source.Schema = Schema
	source.Adapters[0].ID = "service-transport-http"
	source.Adapters[0].Package = "@kb-labs/adapters-service-transport-http"
	source.Adapters[0].DefaultFor = nil
	source.Adapters[0].Provides = []string{"serviceTransport"}
	source.Platforms[0].Requires = []Requirement{{Capability: "serviceTransport", RequiredBy: "platform"}}
	source.Platforms[0].AdapterRefs[0].ID = source.Adapters[0].ID
	source.Platforms[0].AdapterRefs[0].Package = source.Adapters[0].Package
	source.MarketplaceDefaults[0].ID = source.Adapters[0].ID
	source.MarketplaceDefaults[0].Package = source.Adapters[0].Package
	if err := Validate(source); err != nil {
		t.Fatalf("Validate rejected required Marketplace service transport: %v", err)
	}
}

func TestMarketplaceRuntimeDependencyProjectionIsValidatedAndSealed(t *testing.T) {
	source := marketplaceDefaultsFixture()
	dependencySHA := strings.Repeat("d", 64)
	dependencyIntegrity := "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("y", 64)))
	source.Adapters[0].RuntimeDependencies = []contracts.RuntimeDependency{{
		From: source.Adapters[0].Package, Package: "@kb-labs/shared-contracts", Range: "^2.0.0", Version: "2.0.3", SHA256: dependencySHA,
		Integrity: dependencyIntegrity, DependencyType: "dependency", Owner: "marketplace",
		Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}
	sealed, err := Seal(source)
	if err != nil {
		t.Fatalf("Seal rejected valid Marketplace runtime closure: %v", err)
	}
	verified, err := VerifyCatalog(sealed)
	if err != nil {
		t.Fatalf("VerifyCatalog: %v", err)
	}
	loaded, err := verified.Catalog()
	if err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	got := loaded.Adapters[0].RuntimeDependencies
	if len(got) != 1 || got[0].Package != "@kb-labs/shared-contracts" || got[0].Version != "2.0.3" || got[0].Owner != "marketplace" || got[0].Source == nil || *got[0].Source != source.MarketplaceDefaults[0].Source {
		t.Fatalf("runtime dependency projection was lost or changed: %#v", got)
	}
}

// case: S-353.7
func TestMarketplaceRuntimeClosureAcceptsTransitiveSDKAndCorePackagesOutsideMemberRoots(t *testing.T) {
	source := marketplaceDefaultsFixture()
	source.Schema = Schema
	dependencyIntegrity := "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("z", 64)))
	platformSHA := strings.Repeat("3", 64)
	sdkSHA := strings.Repeat("c", 64)
	coreSHA := strings.Repeat("b", 64)
	source.Platforms[0].SHA256 = platformSHA
	source.SDKs = []Component{{ID: "sdk", Version: "2.0.0", Package: "@kb-labs/sdk", Tarball: "https://example.test/sdk.tgz", SHA256: sdkSHA}}
	source.Compatibility = &CompatibilityMatrix{Schema: CompatibilitySchema, Labels: []CompatibilityLabel{
		{ID: "platform@2.0.0", Kind: "platform", ArtifactID: "platform", Version: "2.0.0", Requires: []CompatibilityRelation{{Label: "sdk@2.0.0"}}, Status: "prepared", ValidatedBy: []string{"test"}},
		{ID: "sdk@2.0.0", Kind: "sdk", ArtifactID: "sdk", Version: "2.0.0", Status: "prepared", ValidatedBy: []string{"test"}},
	}}
	source.Platforms[0].RuntimeArtifacts = []contracts.PlatformRuntimeArtifact{
		{Package: "@kb/platform", Version: "2.0.0", Tarball: source.Platforms[0].Tarball, SHA256: platformSHA, Integrity: dependencyIntegrity},
		{Package: "@kb-labs/sdk", Version: "2.0.0", Tarball: source.SDKs[0].Tarball, SHA256: sdkSHA, Integrity: dependencyIntegrity},
		{Package: "@kb-labs/core-platform", Version: "2.0.1", Tarball: "https://example.test/core-platform.tgz", SHA256: coreSHA, Integrity: dependencyIntegrity},
	}
	source.Provenance = []ArtifactProvenance{
		{Package: "@kb/platform", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: dependencyIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: strings.Repeat("1", 64)}},
		{Package: "@kb-labs/sdk", Version: "2.0.0", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: dependencyIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: strings.Repeat("1", 64)}},
		{Package: "@kb-labs/core-platform", Version: "2.0.1", ArtifactProvenance: contracts.ArtifactProvenance{SourceRevision: "release", Integrity: dependencyIntegrity, ContentScope: contracts.ProvenanceScopePackage, PackageSHA256: strings.Repeat("2", 64)}},
	}
	source.Adapters[0].RuntimeDependencies = []contracts.RuntimeDependency{
		{From: source.Adapters[0].Package, Package: "@kb-labs/sdk", Range: "^2.0.0", Version: "2.0.0", SHA256: sdkSHA, Integrity: dependencyIntegrity, DependencyType: "dependency", Owner: "platform"},
		{From: "@kb-labs/sdk", Package: "@kb-labs/core-platform", Range: "^2.0.0", Version: "2.0.1", SHA256: strings.Repeat("b", 64), Integrity: dependencyIntegrity, DependencyType: "dependency", Owner: "platform"},
	}
	if err := Validate(source); err != nil {
		t.Fatalf("Validate rejected adapter → SDK → core platform closure: %v", err)
	}

	// An artifact from another platform generation can still satisfy the
	// semver edge. The selected platform bundle must reject it unless its
	// exact version and digest are in that generation's sealed inventory.
	foreignGeneration := source
	foreignGeneration.Adapters = append([]Adapter(nil), source.Adapters...)
	foreignGeneration.Adapters[0].RuntimeDependencies = append([]contracts.RuntimeDependency(nil), source.Adapters[0].RuntimeDependencies...)
	foreignGeneration.Adapters[0].RuntimeDependencies[1].Version = "2.0.0"
	foreignGeneration.Adapters[0].RuntimeDependencies[1].SHA256 = strings.Repeat("a", 64)
	if err := Validate(foreignGeneration); err == nil || !strings.Contains(err.Error(), "selected platform's exact sealed runtime inventory") {
		t.Fatalf("foreign-generation runtime artifact validation error = %v; want exact selected-platform inventory rejection", err)
	}

	source.Adapters[0].RuntimeDependencies[1].Integrity = "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("x", 64)))
	if err := Validate(source); err == nil || !strings.Contains(err.Error(), "exact sealed") {
		t.Fatalf("Validate error = %v; want mismatch with sealed provenance", err)
	}
}

func TestMarketplaceRuntimeDependenciesFailClosedOnInvalidIdentityOrOwnership(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*contracts.RuntimeDependency)
		want   string
	}{
		{name: "range mismatch", mutate: func(dep *contracts.RuntimeDependency) { dep.Range = "^3.0.0" }, want: "satisfy"},
		{name: "unsupported owner", mutate: func(dep *contracts.RuntimeDependency) { dep.Owner = "unknown" }, want: "owner"},
		{name: "platform source", mutate: func(dep *contracts.RuntimeDependency) { dep.Owner = "platform" }, want: "must not declare"},
		{name: "missing marketplace source", mutate: func(dep *contracts.RuntimeDependency) { dep.Source = nil }, want: "valid source"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			source := marketplaceDefaultsFixture()
			dependency := contracts.RuntimeDependency{
				From: source.Adapters[0].Package, Package: "@kb-labs/shared-contracts", Range: "^2.0.0", Version: "2.0.3", SHA256: strings.Repeat("d", 64),
				Integrity: "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("y", 64))), DependencyType: "dependency", Owner: "marketplace",
				Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
			}
			test.mutate(&dependency)
			source.Adapters[0].RuntimeDependencies = []contracts.RuntimeDependency{dependency}
			_, err := Seal(source)
			if err == nil || !strings.Contains(strings.ToLower(err.Error()), test.want) {
				t.Fatalf("Seal error = %v; want mention of %q", err, test.want)
			}
		})
	}
}

func TestResolvedRuntimeDependencyPinsMustMatchVerifiedAdapterMetadata(t *testing.T) {
	source := marketplaceDefaultsFixture()
	dependency := contracts.RuntimeDependency{
		From: source.Adapters[0].Package, Package: "@kb-labs/shared-contracts", Range: "^2.0.0", Version: "2.0.1", SHA256: strings.Repeat("d", 64),
		Integrity: "sha512-" + base64.StdEncoding.EncodeToString([]byte(strings.Repeat("y", 64))), DependencyType: "dependency", Owner: "marketplace",
		Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}
	source.Adapters[0].RuntimeDependencies = []contracts.RuntimeDependency{dependency}
	selected := []contracts.MarketplacePackagePin{source.MarketplaceDefaults[0]}
	selected[0].RuntimeDependencies = []contracts.RuntimeDependency{dependency}
	if err := ValidateMarketplaceRuntimeDependencyPins(selected, source.Adapters); err != nil {
		t.Fatalf("valid plan pin rejected: %v", err)
	}
	selected[0].RuntimeDependencies[0].SHA256 = strings.Repeat("e", 64)
	if err := ValidateMarketplaceRuntimeDependencyPins(selected, source.Adapters); err == nil {
		t.Fatal("tampered runtime dependency pin was accepted")
	}
}

func TestReleaseSelectionRejectsDefaultWithoutAuthoritativeMarketplacePin(t *testing.T) {
	source := validSelectionCatalog()
	source.Adapters = []Adapter{{
		Component: Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", Tarball: "https://example.test/adapter.tgz", SHA256: "local-development-value"},
		Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
	}}
	if err := ValidateReleaseSelection(source); err == nil || !strings.Contains(err.Error(), "authoritative Marketplace pin") {
		t.Fatalf("ValidateReleaseSelection error = %v; want missing pin rejection", err)
	}
}
