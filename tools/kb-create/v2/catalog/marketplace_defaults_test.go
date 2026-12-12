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
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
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
	source.MarketplaceDefaults[0].ID = source.Adapters[0].ID
	source.MarketplaceDefaults[0].Package = source.Adapters[0].Package
	if err := Validate(source); err != nil {
		t.Fatalf("Validate rejected required Marketplace service transport: %v", err)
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
