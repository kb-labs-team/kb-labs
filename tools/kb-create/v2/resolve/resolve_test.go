package resolve

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/doctor"
	"github.com/kb-labs/create/v2/installed"
	"github.com/kb-labs/create/v2/internal/testfixtures"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/render"
	"github.com/kb-labs/create/v2/testworkspace"
	"github.com/kb-labs/create/v2/versionroot"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	stdruntime "runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func planWithFixtureProvenance(request contracts.InstallRequest, source catalog.Catalog) (contracts.ResolvedInstallPlan, error) {
	return planWithFixtureProvenanceOptions(request, source, Options{})
}

func planWithFixtureProvenanceOptions(request contracts.InstallRequest, source catalog.Catalog, options Options) (contracts.ResolvedInstallPlan, error) {
	sealed, err := sealedFixtureCatalog(source)
	if err != nil {
		return contracts.ResolvedInstallPlan{}, err
	}
	return PlanWith(request, sealed, options)
}

func sealedFixtureCatalog(source catalog.Catalog) (catalog.Catalog, error) {
	source = testfixtures.CatalogWithTarballURLs(source)
	sealed, err := testfixtures.SealCatalog(source)
	if err != nil {
		return catalog.Catalog{}, err
	}
	return catalog.Seal(sealed)
}

// case: S-348.7
func TestPlanDoesNotSilentlyIgnoreExplicitComponentSelection(t *testing.T) {
	components := []string{}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Tarball: "https://example.test/platform.tgz",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "workflow"}}}}}},
	}
	sealed, err := catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := PlanWith(contracts.InstallRequest{PlatformRoot: t.TempDir(), Components: &components}, sealed, Options{})
	if err == nil {
		t.Fatalf("unimplemented component selection was silently accepted: %#v", plan.Request.Components)
	}
}

// case: S-348.7
func TestExplicitComponentSelectionProjectsThroughPlanIntoInstalledConfig(t *testing.T) {
	components := []string{"workflow", "mcp"}
	request := contracts.InstallRequest{
		PlatformRoot: t.TempDir(),
		Components:   &components,
		Values:       map[string]string{"platform.components": `["studio"]`},
	}
	request, err := request.Normalize()
	if err != nil {
		t.Fatalf("Normalize() error = %v", err)
	}
	platform := catalog.PlatformBundle{Config: []catalog.ConfigRequirement{{
		ID: "platform.components", Path: "/platform/components", Default: `["studio"]`,
	}}}
	patches, err := configPatches(platform, nil, nil, nil, catalog.Catalog{}, request, contracts.ServiceGraph{}, OperationInstall, false)
	if err != nil {
		t.Fatalf("configPatches() error = %v", err)
	}
	if len(patches) < 2 {
		t.Fatalf("config patches = %#v, want manifest value and request selection", patches)
	}
	last := patches[len(patches)-1]
	if last.Path != "/platform/components" || last.JSON != `["mcp","workflow"]` || last.Owner != "request:components" {
		t.Fatalf("final component patch = %#v, want canonical request-owned selection", last)
	}

	plan := contracts.ResolvedInstallPlan{
		Schema: contracts.ResolvedPlanSchema, Request: request,
		ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.0.0"}, ConfigPatches: patches,
	}
	encodedPlan, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	var roundTripped contracts.ResolvedInstallPlan
	if err := json.Unmarshal(encodedPlan, &roundTripped); err != nil {
		t.Fatal(err)
	}
	output, err := render.Build(roundTripped)
	if err != nil {
		t.Fatalf("render.Build() error = %v", err)
	}
	var installedConfig struct {
		Platform struct {
			Components []string `json:"components"`
		} `json:"platform"`
	}
	if err := json.Unmarshal(output.Config, &installedConfig); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(installedConfig.Platform.Components, []string{"mcp", "workflow"}) {
		t.Fatalf("installed platform.components = %#v, want request selection; config: %s", installedConfig.Platform.Components, output.Config)
	}
}

// case: S-348.7
func TestExplicitEmptyComponentSelectionProjectsAsEmptyArray(t *testing.T) {
	components := []string{}
	request, err := (contracts.InstallRequest{PlatformRoot: t.TempDir(), Components: &components}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	patches, err := configPatches(catalog.PlatformBundle{}, nil, nil, nil, catalog.Catalog{}, request, contracts.ServiceGraph{}, OperationInstall, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(patches) == 0 || patches[len(patches)-1].Path != "/platform/components" || patches[len(patches)-1].JSON != "[]" {
		t.Fatalf("empty component patches = %#v, want explicit empty array", patches)
	}
	plan := contracts.ResolvedInstallPlan{
		Schema: contracts.ResolvedPlanSchema, Request: request,
		ServiceGraph: contracts.ServiceGraph{PlatformVersion: "2.0.0"}, ConfigPatches: patches,
	}
	encodedPlan, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	var roundTripped contracts.ResolvedInstallPlan
	if err := json.Unmarshal(encodedPlan, &roundTripped); err != nil {
		t.Fatal(err)
	}
	output, err := render.Build(roundTripped)
	if err != nil {
		t.Fatal(err)
	}
	var installedConfig struct {
		Platform struct {
			Components []string `json:"components"`
		} `json:"platform"`
	}
	if err := json.Unmarshal(output.Config, &installedConfig); err != nil {
		t.Fatal(err)
	}
	if installedConfig.Platform.Components == nil || len(installedConfig.Platform.Components) != 0 {
		t.Fatalf("installed platform.components = %#v, want explicit []: %s", installedConfig.Platform.Components, output.Config)
	}
}

// case: S-348.7
func TestOmittedComponentSelectionDefaultsToEmptyConfigPatch(t *testing.T) {
	request, err := (contracts.InstallRequest{PlatformRoot: t.TempDir()}).Normalize()
	if err != nil {
		t.Fatal(err)
	}
	patch, err := componentSelectionConfigPatch(request)
	if err != nil {
		t.Fatal(err)
	}
	if patch == nil || patch.Path != "/platform/components" || patch.JSON != "[]" {
		t.Fatalf("omitted selection patch = %#v, want explicit empty components", patch)
	}
}

// case: S-284.20
func TestPlanCarriesSealedTransitivePackageIdentities(t *testing.T) {
	source, err := catalog.LoadFile(filepath.Join("..", "cmd", "kb-create-v2", "testdata", "x251-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	testfixtures.WithSyntheticServiceSelection(&source)
	source, err = catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := Plan(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}}, source)
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		ReleaseCatalog catalog.Catalog `json:"releaseCatalog"`
	}
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Verify(decoded.ReleaseCatalog); err != nil {
		t.Fatalf("plan did not carry a verified release catalog: %v", err)
	}
	if len(decoded.ReleaseCatalog.Provenance) != len(source.Provenance) {
		t.Fatalf("plan provenance = %d, want %d", len(decoded.ReleaseCatalog.Provenance), len(source.Provenance))
	}
}

// case: S-284.20
func TestPlanRejectsUnverifiedProvenance(t *testing.T) {
	source, err := catalog.LoadFile(filepath.Join("..", "cmd", "kb-create-v2", "testdata", "x251-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	source.Provenance[0].Version = "1.2.3"
	_, err = Plan(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}}, source)
	if err == nil {
		t.Fatal("plan accepted changed provenance without verifying the index digest")
	}
}

// case: S-181.4
func TestOfflinePlanReportsChecksumVerifiedCacheResolutionPerArtifact(t *testing.T) {
	root := t.TempDir()
	data := testfixtures.PackageTarball("@kb/platform", "2.0.0", nil)
	digest := sha256.Sum256(data)
	hash := hex.EncodeToString(digest[:])
	cachePath := filepath.Join(root, "state", "cache", "packages", hash+".tgz")
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cachePath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: hash,
			Tarball:  "https://registry.example/platform.tgz",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}}}},
	}

	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: root, Source: contracts.SourceOffline}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Artifacts) != 1 || plan.Artifacts[0].ResolvedFrom != "cache" || plan.Artifacts[0].ResolvedURL != "" {
		t.Fatalf("offline artifact provenance = %#v", plan.Artifacts)
	}

	onlinePlan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: root}, source)
	if err != nil {
		t.Fatal(err)
	}
	if onlinePlan.Artifacts[0].ResolvedFrom != "release-index" || onlinePlan.Artifacts[0].ResolvedURL != "https://registry.example/platform.tgz" {
		t.Fatalf("release-index artifact provenance = %#v", onlinePlan.Artifacts[0])
	}
}

func TestPlanRefusesSelectedPackageWithoutSealedProvenance(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
			Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}},
	}
	testfixtures.WithSyntheticServiceSelection(&source)
	source, err := catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	_, err = Plan(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default"}, source)
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeProvenanceMismatch ||
		failure.Meta["package"] != "@kb/platform" || failure.Meta["field"] != contracts.ProvenanceDigestField ||
		failure.Meta["actual"] != "<missing in sealed provenance record>" {
		t.Fatalf("selected package without sealed provenance was not refused: %#v, %v", failure, err)
	}
}

// case: S-181.4
func TestOfflinePlanUsesSharedCacheFromEveryInstalledRootSpelling(t *testing.T) {
	root := filepath.Join(t.TempDir(), "install")
	layout, err := versionroot.New(root)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := layout.StageInitial()
	if err != nil {
		t.Fatal(err)
	}
	installationID, err := versionroot.InstallationIDForPath(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.Write(stage, contracts.InstallReceipt{ID: "fixture", InstallationID: installationID,
		Plan: contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema, Request: contracts.InstallRequest{PlatformRoot: root}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateInitial(stage, "2.0.0", "offline-path-spellings"); err != nil {
		t.Fatal(err)
	}
	activeRoot, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	packageBytes := testfixtures.PackageTarball("@kb/platform", "2.0.0", nil)
	digest := sha256.Sum256(packageBytes)
	hash := hex.EncodeToString(digest[:])
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	cachePath := filepath.Join(cacheRoot, "packages", hash+".tgz")
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cachePath, packageBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: hash,
			Tarball: "https://registry.example/platform.tgz", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {PlatformVersion: "2.0.0"}}}}}
	for _, spelling := range []string{root, layout.PlatformRoot(), activeRoot} {
		plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: spelling, Source: contracts.SourceOffline}, source)
		if err != nil {
			t.Fatalf("offline plan from %q did not use shared install cache: %v", spelling, err)
		}
		if len(plan.Artifacts) != 1 || plan.Artifacts[0].ResolvedFrom != "cache" || plan.Artifacts[0].ResolvedURL != "" {
			t.Fatalf("offline artifact resolution from %q = %#v", spelling, plan.Artifacts)
		}
	}
}

func TestOfflinePlanDoesNotTreatNestedVersionPathAsInstalledRootAlias(t *testing.T) {
	root := filepath.Join(t.TempDir(), "install")
	layout, err := versionroot.New(root)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := layout.StageInitial()
	if err != nil {
		t.Fatal(err)
	}
	installationID, err := versionroot.InstallationIDForPath(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := receipt.Write(stage, contracts.InstallReceipt{ID: "fixture", InstallationID: installationID,
		Plan: contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema, Request: contracts.InstallRequest{PlatformRoot: root}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ActivateInitial(stage, "2.0.0", "offline-nested-path"); err != nil {
		t.Fatal(err)
	}
	activeRoot, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(activeRoot, "unrelated")
	if err := os.MkdirAll(nested, 0o750); err != nil {
		t.Fatal(err)
	}
	packageBytes := testfixtures.PackageTarball("@kb/platform", "2.0.0", nil)
	digest := sha256.Sum256(packageBytes)
	hash := hex.EncodeToString(digest[:])
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	cachePath := filepath.Join(cacheRoot, "packages", hash+".tgz")
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cachePath, packageBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: hash,
			Tarball: "https://registry.example/platform.tgz", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {PlatformVersion: "2.0.0"}}}}}
	_, err = planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: nested, Source: contracts.SourceOffline}, source)
	if err == nil || !strings.Contains(err.Error(), filepath.Join(nested, "state", "cache", "packages", hash+".tgz")) {
		t.Fatalf("nested path unexpectedly used the containing install cache: %v", err)
	}
}

// case: S-181.7
func TestOfflinePlanRejectsMissingOrCorruptArtifactCacheEntry(t *testing.T) {
	for _, test := range []struct {
		name string
		data []byte
	}{{name: "missing"}, {name: "checksum mismatch", data: []byte("wrong bytes")}} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			canonicalRoot, err := filepath.EvalSymlinks(root)
			if err != nil {
				t.Fatal(err)
			}
			root = canonicalRoot
			wanted := []byte("sealed package bytes")
			digest := sha256.Sum256(wanted)
			hash := hex.EncodeToString(digest[:])
			cachePath := filepath.Join(root, "state", "cache", "packages", hash+".tgz")
			if test.data != nil {
				if err := os.MkdirAll(filepath.Dir(cachePath), 0o750); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(cachePath, test.data, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
				Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: hash,
					Tarball: "https://registry.example/platform.tgz", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
					Profiles: map[string]contracts.ServiceGraph{"default": {}}}}}
			if _, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: root, Source: contracts.SourceOffline}, source); err == nil {
				t.Fatal("offline plan accepted an absent or corrupt cache entry")
			} else {
				var failure *diag.Diag
				if !errors.As(err, &failure) {
					t.Fatalf("offline cache error did not use the typed diagnostic: %T %v", err, err)
				}
				actualCachePath, _ := failure.Meta["cachePath"].(string)
				if failure.Code != contracts.CodeOfflineArtifactMissing || failure.Meta["artifact"] != "platform" || actualCachePath == "" {
					t.Fatalf("offline cache failure lost its typed artifact/cache path details: meta=%#v (%v)", failure, err)
				}
				envelope, envelopeErr := diag.ToEnvelope(failure)
				if envelopeErr != nil || envelope.Details["cachePath"] != actualCachePath {
					t.Fatalf("offline cache error envelope = %+v, err=%v", envelope, envelopeErr)
				}
			}
		})
	}
}

// case: S-285.2
func TestMissingGatewayCanBeResolvedFromHostDeclaration(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{
		ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
		Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
		Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Port: 4000}}}},
		Config:   []catalog.ConfigRequirement{{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`}},
	}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir()}, source)
	if err != nil || plan.Host == nil || plan.Host.HealthURL != source.Platforms[0].Host.HealthURL {
		t.Fatalf("plan=%+v error=%v", plan, err)
	}
}

// case: PC-001.16, PC-001.20, S-285.2, S-348.4
func TestGatewayResolutionRemovesDefaultRuntimeEndpointsAndKeepsExternal(t *testing.T) {
	graph := contracts.ServiceGraph{Services: []contracts.Service{{ID: "gateway", Port: 4000}, {ID: "rest", Port: 5050}}}
	host := contracts.HostSpec{HealthURL: "http://127.0.0.1:4000/health"}
	patches := []contracts.ConfigPatch{{Path: "/platform/adapterOptions", JSON: `{"serviceTransport":{"services":{"rest":{"url":"http://127.0.0.1:5050"},"marketplace-registry":{"url":"http://registry:5071/api"}}}}`, Owner: "manifest:platform.adapterOptions"}}
	if err := configureGatewayAddress("http://127.0.0.1:5500", &graph, &host, patches); err != nil {
		t.Fatal(err)
	}
	var options struct {
		ServiceTransport struct {
			Services map[string]struct {
				URL string `json:"url"`
			} `json:"services"`
		} `json:"serviceTransport"`
	}
	if err := json.Unmarshal([]byte(patches[0].JSON), &options); err != nil {
		t.Fatal(err)
	}
	if options.ServiceTransport.Services["gateway"].URL != "http://127.0.0.1:5500" || graph.Services[0].Port != 5500 || graph.Services[1].Port != 5050 ||
		options.ServiceTransport.Services["rest"].URL != "" ||
		options.ServiceTransport.Services["marketplace-registry"].URL != "http://registry:5071/api" {
		t.Fatalf("internal endpoint or explicit external endpoint was not handled correctly: options=%s graph=%+v", patches[0].JSON, graph)
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(patches[0].JSON), &raw); err != nil {
		t.Fatal(err)
	}
	if raw["serviceTransport"].(map[string]any)["offset"] != float64(0) {
		t.Fatalf("transport would shift the already shifted URLs again: %s", patches[0].JSON)
	}
}

// case: PC-001.20
func TestGatewayResolutionPreservesRequestOwnedAdapterOptions(t *testing.T) {
	graph := contracts.ServiceGraph{Services: []contracts.Service{{ID: "gateway", Port: 4000}, {ID: "rest", Port: 5050}}}
	optionsJSON := `{"serviceTransport":{"offset":12,"services":{"rest":{"url":"http://127.0.0.1:5050","headers":{"X-Route":"explicit"}},"marketplace-registry":{"url":"http://registry:5071/api"}}},"custom":{"keep":true}}`
	patches := []contracts.ConfigPatch{{Path: "/platform/adapterOptions", JSON: optionsJSON, Owner: "request:platform.adapterOptions"}}
	if err := configureGatewayAddress("http://127.0.0.1:5500", &graph, &contracts.HostSpec{}, patches); err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(patches[0].JSON), &got); err != nil {
		t.Fatal(err)
	}
	transport := got["serviceTransport"].(map[string]any)
	services := transport["services"].(map[string]any)
	if services["rest"].(map[string]any)["url"] != "http://127.0.0.1:5050" ||
		services["rest"].(map[string]any)["headers"].(map[string]any)["X-Route"] != "explicit" ||
		transport["offset"] != float64(0) || got["custom"].(map[string]any)["keep"] != true {
		t.Fatalf("request-owned adapter options were changed: %s", patches[0].JSON)
	}
	actualListenPort := gatewayListenAddressPort(t, services, transport)
	if actualListenPort != 5500 {
		t.Fatalf("Gateway listenAddress port=%d, want plan port 5500", actualListenPort)
	}
}

// case: PC-001.20
func TestRequestValuesRetainAdapterOptionsProvenanceDuringPlanning(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Port: 4000}, {ID: "rest", Port: 5050}}}},
			Config:   []catalog.ConfigRequirement{{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4000"},"rest":{"url":"http://127.0.0.1:5050"}}}}`}},
		}},
	}
	const explicit = `{"serviceTransport":{"offset":9,"services":{"gateway":{"url":"http://127.0.0.1:4000"},"rest":{"url":"http://127.0.0.1:5050","headers":{"X-Route":"kept"}}}}}`
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), GatewayURL: "http://127.0.0.1:5500",
		Values: map[string]string{"platform.adapterOptions": explicit},
	}, source)
	if err != nil {
		t.Fatal(err)
	}
	for _, patch := range plan.ConfigPatches {
		if patch.Path != "/platform/adapterOptions" {
			continue
		}
		if patch.Owner != "request:platform.adapterOptions" {
			t.Fatalf("patch owner = %q, want request provenance", patch.Owner)
		}
		var config map[string]any
		if err := json.Unmarshal([]byte(patch.JSON), &config); err != nil {
			t.Fatal(err)
		}
		transport := config["serviceTransport"].(map[string]any)
		if transport["offset"] != float64(0) || transport["services"].(map[string]any)["rest"].(map[string]any)["headers"].(map[string]any)["X-Route"] != "kept" {
			t.Fatalf("explicit request values were lost during planning: %s", patch.JSON)
		}
		actualListenPort := gatewayListenAddressPort(t, transport["services"].(map[string]any), transport)
		if actualListenPort != 5500 {
			t.Fatalf("Gateway listenAddress port=%d, want planned GatewayURL port 5500", actualListenPort)
		}
		return
	}
	t.Fatalf("resolved plan dropped explicit platform.adapterOptions: %#v", plan.ConfigPatches)
}

func gatewayListenAddressPort(t *testing.T, services, transport map[string]any) int {
	t.Helper()
	service, ok := services["gateway"].(map[string]any)
	if !ok {
		t.Fatalf("rendered transport has no Gateway service: %#v", services)
	}
	address, ok := service["url"].(string)
	if !ok {
		t.Fatalf("Gateway service URL = %#v", service["url"])
	}
	parsed, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatalf("Gateway URL has no valid port: %q", address)
	}
	offset, ok := transport["offset"].(float64)
	if !ok {
		t.Fatalf("transport offset = %#v", transport["offset"])
	}
	// This matches service-transport-http listenAddress(): applyPortOffset(url, offset).
	return port + int(offset)
}

// case: PC-001.20
func TestMarketplaceNpmURLFromRequestValuesBeatsRegistryAndPriorReceipt(t *testing.T) {
	request := contracts.InstallRequest{Values: map[string]string{
		"marketplace.sources": `[{"kind":"npm","url":"https://npm.explicit.example.test"}]`,
	}}
	patches := []contracts.ConfigPatch{{
		Path: "/marketplace/sources", JSON: request.Values["marketplace.sources"], Owner: "request:marketplace.sources",
	}}
	got := resolvedMarketplaceNpmURL(request, patches, Options{
		Registry: "https://ambient-registry.example.test", MarketplaceNpmURL: "https://previous-receipt.example.test",
	})
	if got != "https://npm.explicit.example.test" {
		t.Fatalf("effective Marketplace npm URL = %q, want explicit request value", got)
	}
}

// case: PC-001.20
func TestRegistryOnlyMarketplaceRequestHasNoEffectiveNpmURL(t *testing.T) {
	request := contracts.InstallRequest{MarketplaceSources: &contracts.MarketplaceSources{RegistryURL: "https://marketplace.example.test"}}
	got := resolvedMarketplaceNpmURL(request, nil, Options{Registry: "https://ambient-registry.example.test", MarketplaceNpmURL: "https://previous-receipt.example.test"})
	if got != "" {
		t.Fatalf("Registry-only Marketplace selection has phantom npm URL %q", got)
	}
	got = resolvedMarketplaceNpmURL(request, nil, Options{Registry: "https://explicit-registry.example.test", MarketplaceNpmFromPackageRegistry: true})
	if got != "https://explicit-registry.example.test" {
		t.Fatalf("explicit --registry fallback = %q", got)
	}
	request = contracts.InstallRequest{Values: map[string]string{
		"marketplace.sources": `[{"kind":"registry","url":"https://marketplace.example.test"}]`,
	}}
	patches := []contracts.ConfigPatch{{Path: "/marketplace/sources", JSON: request.Values["marketplace.sources"], Owner: "request:marketplace.sources"}}
	got = resolvedMarketplaceNpmURL(request, patches, Options{MarketplaceNpmURL: "https://previous-receipt.example.test"})
	if got != "" {
		t.Fatalf("Registry-only request.Values source has phantom npm URL %q", got)
	}
	replanned := "https://explicit-registry.example.test"
	got = resolvedMarketplaceNpmURL(request, patches, Options{ResolvedMarketplaceNpmURL: &replanned})
	if got != replanned {
		t.Fatalf("replanning changed the effective Marketplace npm URL: %q, want %q", got, replanned)
	}
}

// case: PC-001.20
func TestPlanKeepsExplicitExternalTransportAndDoesNotShiftModulePorts(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Port: 4000}, {ID: "rest", Port: 5050}}}},
			Config: []catalog.ConfigRequirement{{ID: "platform.adapterOptions", Path: "/platform/adapterOptions",
				Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4000"},"rest":{"url":"http://127.0.0.1:5050"},"marketplace-registry":{"url":"http://registry:5071/api"}}}}`}},
		}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir(), GatewayURL: "http://127.0.0.1:4100"}, source)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Host == nil || plan.Host.HealthURL != "http://127.0.0.1:4100/health" {
		t.Fatalf("host health URL = %#v", plan.Host)
	}
	if len(plan.ServiceGraph.Services) != 2 || plan.ServiceGraph.Services[0].Port != 4100 || plan.ServiceGraph.Services[1].Port != 5050 {
		t.Fatalf("service graph = %#v", plan.ServiceGraph.Services)
	}
	if plan.Host.Env["KB_NET_OFFSET"] != "0" {
		t.Fatalf("host environment = %#v", plan.Host.Env)
	}
	var optionsPatch *contracts.ConfigPatch
	for index := range plan.ConfigPatches {
		if plan.ConfigPatches[index].Path == "/platform/adapterOptions" {
			optionsPatch = &plan.ConfigPatches[index]
		}
	}
	if optionsPatch == nil {
		t.Fatalf("config patches = %#v", plan.ConfigPatches)
	}
	var config map[string]any
	if err := json.Unmarshal([]byte(optionsPatch.JSON), &config); err != nil {
		t.Fatal(err)
	}
	serviceTransport := config["serviceTransport"].(map[string]any)
	services := serviceTransport["services"].(map[string]any)
	gateway := services["gateway"].(map[string]any)
	if gateway["url"] != "http://127.0.0.1:4100" {
		t.Fatalf("gateway config = %#v", gateway)
	}
	if _, exists := services["rest"]; exists {
		t.Fatalf("project runtime retained a fixed default listener: %#v", services["rest"])
	}
	if got := services["marketplace-registry"].(map[string]any)["url"]; got != "http://registry:5071/api" {
		t.Fatalf("explicit external transport URL = %#v", got)
	}
}

// case: PC-001.16, PC-001.20
func TestExplicitGatewayAtHighValidPortsDoesNotShiftServiceMetadata(t *testing.T) {
	for _, port := range []int{45100, 65000} {
		t.Run(strconv.Itoa(port), func(t *testing.T) {
			graph := contracts.ServiceGraph{Services: []contracts.Service{
				{ID: "gateway", Port: 4000}, {ID: "workflow", Port: 7778}, {ID: "mcp-daemon", Port: 7779},
			}}
			host := contracts.HostSpec{HealthURL: "http://127.0.0.1:4000/health"}
			patches := []contracts.ConfigPatch{{Path: "/platform/adapterOptions", JSON: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4000"},"marketplace-registry":{"url":"http://registry:5071"}}}}`}}
			address := fmt.Sprintf("http://127.0.0.1:%d", port)
			if err := configureGatewayAddress(address, &graph, &host, patches); err != nil {
				t.Fatalf("configure high valid Gateway address: %v", err)
			}
			if graph.Services[0].Port != port || graph.Services[1].Port != 7778 || graph.Services[2].Port != 7779 {
				t.Fatalf("service graph ports = %#v", graph.Services)
			}
			if host.Env["KB_NET_OFFSET"] != "0" || host.HealthURL != address+"/health" {
				t.Fatalf("host = %#v", host)
			}
			var config map[string]any
			if err := json.Unmarshal([]byte(patches[0].JSON), &config); err != nil {
				t.Fatal(err)
			}
			services := config["serviceTransport"].(map[string]any)["services"].(map[string]any)
			if got := services["marketplace-registry"].(map[string]any)["url"]; got != "http://registry:5071" {
				t.Fatalf("external URL = %#v", got)
			}
		})
	}
}

func TestAmbiguousProviderFailsFast(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Package: "@kb/platform", SHA256: "platform", Version: "2.0.0", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "logs"}}}}, Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "a", Package: "@kb/a", SHA256: "a", Version: "1"}, Provides: []string{"logs"}}, {Component: catalog.Component{ID: "b", Package: "@kb/b", SHA256: "b", Version: "1"}, Provides: []string{"logs"}}}}
	_, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err == nil {
		t.Fatal("expected error")
	}
	if value, ok := err.(*diag.Diag); !ok || value.Code != contracts.CodeProviderAmbiguous {
		t.Fatalf("%T %#v", err, err)
	}
}

// case: S-005.1
func TestClientProfileResolvesWithoutHostOrServices(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}, "client": {}},
			Binaries: []catalog.Binary{{ID: "kb-create", OS: stdruntime.GOOS, Arch: stdruntime.GOARCH, URL: "https://example.test/kb-create", Filename: "kb-create", SHA256: "binary"}},
			Members:  []catalog.Component{{ID: "cli-bin", Version: "2.0.0", Package: "@kb-labs/cli-bin", Tarball: "https://example.test/cli-bin.tgz", SHA256: "cli-bin"}},
		}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "client"}, source)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Host != nil || plan.ServiceGraph.Profile != "client" || len(plan.ServiceGraph.Services) != 0 {
		t.Fatalf("client plan = %#v", plan)
	}
	if len(plan.Artifacts) != 2 || plan.Artifacts[0].Kind != "binary" || plan.Artifacts[0].ID != "kb-create" || plan.Artifacts[1].Package != "@kb-labs/cli-bin" || len(plan.ConfigPatches) != 0 {
		t.Fatalf("client artifacts/config = %#v / %#v", plan.Artifacts, plan.ConfigPatches)
	}
	cliProvenance := plan.Artifacts[1].Provenance
	if cliProvenance.SourceRevision == "" || cliProvenance.Integrity == "" ||
		cliProvenance.ContentScope != contracts.ProvenanceScopeDist || cliProvenance.DistSHA256 == "" ||
		cliProvenance.PackageSHA256 != "" {
		t.Fatalf("client CLI artifact omitted complete sealed provenance: %#v", cliProvenance)
	}
}

func TestDeclaredProviderDefaultWinsWithoutOrderDependence(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "p", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: []catalog.Requirement{{Capability: "storage"}}}}, Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "z", Version: "1", Package: "@kb/z", SHA256: "z"}, Provides: []string{"storage"}}, {Component: catalog.Component{ID: "a", Version: "1", Package: "@kb/a", SHA256: "a"}, Provides: []string{"storage"}, DefaultFor: []string{"storage"}}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil || len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].AdapterID != "a" {
		t.Fatalf("plan/error = %#v / %v", plan, err)
	}
}

// cases: S-054.2, S-054.8, S-054.10
func TestSelectedPlatformMemberAdapterRetainsItsCredentialRequirement(t *testing.T) {
	testworkspace.Require(t)
	t.Setenv("OPENAI_API_KEY", "")
	home := t.TempDir()
	t.Setenv("HOME", home)
	platformRoot := filepath.Join(home, "kb-platform")
	requirementsData, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "adapters", "openai", "dist", "kb-create.requirements.json"))
	if err != nil {
		t.Fatal(err)
	}
	var requirementsFile struct {
		Requirements []catalog.ConfigRequirement `json:"requirements"`
	}
	if err := json.Unmarshal(requirementsData, &requirementsFile); err != nil {
		t.Fatal(err)
	}
	if len(requirementsFile.Requirements) != 2 {
		t.Fatalf("OpenAI package requirements = %#v", requirementsFile.Requirements)
	}
	requirement := requirementsFile.Requirements[0]
	provider := catalog.Adapter{
		Component: catalog.Component{
			ID: "openai-llm", Version: "2.0.0", Package: "@kb-labs/adapters-openai",
			SHA256: "openai", Config: []catalog.ConfigRequirement{requirement},
		},
		Provides: []string{"llm"}, DefaultFor: []string{"llm"},
	}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "gateway"}}}},
			Requires: []catalog.Requirement{{Capability: "llm", RequiredBy: "platform"}},
			Members: []catalog.Component{{
				ID: provider.ID, Version: provider.Version, Package: provider.Package, SHA256: provider.SHA256,
			}},
		}},
		Adapters: []catalog.Adapter{provider},
	}

	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: platformRoot}, source)
	if err != nil {
		t.Fatal(err)
	}
	for _, artifact := range plan.Artifacts {
		if artifact.Package != provider.Package {
			continue
		}
		if err := installed.Write(platformRoot, artifact); err != nil {
			t.Fatal(err)
		}
		input, err := installed.DoctorInput(platformRoot, []contracts.Artifact{artifact}, map[string]bool{})
		if err != nil {
			t.Fatal(err)
		}
		findings := doctor.Diagnose(input.Manifests, input.Configured)
		if len(findings) != 1 || findings[0].Code != doctor.CodeAdapterCredentialsMissing || findings[0].Severity != doctor.SeverityWarning || findings[0].Path != requirement.Path || findings[0].Action != requirement.Action {
			t.Fatalf("installed doctor findings = %#v; want the manifest-declared optional OpenAI credential warning", findings)
		}
		return
	}
	t.Fatalf("resolved plan omitted selected OpenAI platform member: %#v", plan.Artifacts)
}

func TestFreshPlatformInstallResolvesAndBindsBuiltinFilesystemStorage(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
			Requires: []catalog.Requirement{{Capability: "storage", RequiredBy: "platform"}},
			Config:   []catalog.ConfigRequirement{{ID: "storage.default", Path: "/platform/adapterOptions/storage", Default: `{"baseDir":"storage"}`}},
		}},
		Adapters: []catalog.Adapter{{
			Component: catalog.Component{ID: "fs-storage", Version: "2.0.0", Package: "@kb-labs/adapters-fs", SHA256: "fs"},
			Provides:  []string{"storage"}, DefaultFor: []string{"storage"},
		}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	adapterArtifacts := 0
	for _, artifact := range plan.Artifacts {
		if artifact.Kind == "adapter" && artifact.Package == "@kb-labs/adapters-fs" {
			adapterArtifacts++
		}
	}
	if adapterArtifacts != 1 {
		t.Fatalf("fresh install artifacts = %#v", plan.Artifacts)
	}
	if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].Capability != "storage" || plan.ProviderBindings[0].Package != "@kb-labs/adapters-fs" {
		t.Fatalf("fresh install storage binding = %#v", plan.ProviderBindings)
	}
	if len(plan.ConfigPatches) < 2 || plan.ConfigPatches[1].Path != "/platform/adapters/storage" || plan.ConfigPatches[1].Value != "@kb-labs/adapters-fs@2.0.0" {
		t.Fatalf("fresh install config patches = %#v", plan.ConfigPatches)
	}
}

// case: S-054.1
func TestFreshPlatformInstallBindsEveryPersistentBuiltinAdapter(t *testing.T) {
	capabilities := []string{"storage", "cache", "eventBus", "documentDatabase", "kvStore", "analytics", "logger", "logRingBuffer", "logPersistence", "serviceTransport"}
	providers := []catalog.Adapter{
		{Component: catalog.Component{ID: "fs", Version: "2.0.0", Package: "@kb-labs/adapters-fs", SHA256: "fs"}, Provides: []string{"storage"}, DefaultFor: []string{"storage"}},
		{Component: catalog.Component{ID: "state-broker", Version: "2.0.0", Package: "@kb-labs/adapters-state-broker", SHA256: "cache"}, Provides: []string{"cache"}, DefaultFor: []string{"cache"}},
		{Component: catalog.Component{ID: "eventbus-cache", Version: "2.0.0", Package: "@kb-labs/adapters-eventbus-cache", SHA256: "eventbus"}, Provides: []string{"eventBus"}},
		{Component: catalog.Component{ID: "sqlite", Version: "2.0.0", Package: "@kb-labs/adapters-sqlite", SHA256: "sqlite"}, Provides: []string{"documentDatabase", "kvStore"}, DefaultFor: []string{"documentDatabase", "kvStore"}},
		{Component: catalog.Component{ID: "analytics-sqlite", Version: "2.0.0", Package: "@kb-labs/adapters-analytics-sqlite", SHA256: "analytics"}, Provides: []string{"analytics"}, DefaultFor: []string{"analytics"}},
		{Component: catalog.Component{ID: "pino", Version: "2.0.0", Package: "@kb-labs/adapters-pino", SHA256: "pino"}, Provides: []string{"logger"}, DefaultFor: []string{"logger"}},
		{Component: catalog.Component{ID: "log-ringbuffer", Version: "2.0.0", Package: "@kb-labs/adapters-log-ringbuffer", SHA256: "ring"}, Provides: []string{"logRingBuffer"}},
		{Component: catalog.Component{ID: "log-document", Version: "2.0.0", Package: "@kb-labs/adapters-log-document", SHA256: "logs"}, Provides: []string{"logPersistence"}},
		{Component: catalog.Component{ID: "service-transport", Version: "2.0.0", Package: "@kb-labs/adapters-service-transport-http", SHA256: "transport"}, Provides: []string{"serviceTransport"}},
	}
	requires := make([]catalog.Requirement, len(capabilities))
	for index, capability := range capabilities {
		requires[index] = catalog.Requirement{Capability: capability, RequiredBy: "platform"}
	}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}}, Requires: requires,
		}},
		Adapters: providers,
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, binding := range plan.ProviderBindings {
		got[binding.Capability] = binding.Package
	}
	want := map[string]string{
		"storage": "@kb-labs/adapters-fs", "cache": "@kb-labs/adapters-state-broker",
		"eventBus":         "@kb-labs/adapters-eventbus-cache",
		"documentDatabase": "@kb-labs/adapters-sqlite", "kvStore": "@kb-labs/adapters-sqlite",
		"analytics": "@kb-labs/adapters-analytics-sqlite", "logger": "@kb-labs/adapters-pino",
		"logRingBuffer": "@kb-labs/adapters-log-ringbuffer", "logPersistence": "@kb-labs/adapters-log-document",
		"serviceTransport": "@kb-labs/adapters-service-transport-http",
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("fresh platform provider bindings = %#v, want %#v", got, want)
	}
}

func TestExplicitAdapterSelectionDoesNotConstrainOtherCapabilities(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
			Requires: []catalog.Requirement{{Capability: "serviceTransport"}},
		}},
		Adapters: []catalog.Adapter{
			{Component: catalog.Component{ID: "state-broker", Version: "1", Package: "@kb/state", SHA256: "state"}, Provides: []string{"cache"}},
			{Component: catalog.Component{ID: "service-transport-http", Version: "1", Package: "@kb/transport", SHA256: "transport"}, Provides: []string{"serviceTransport"}},
		},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{
		PlatformRoot:        "/tmp/x",
		Adapters:            []contracts.ComponentRequest{{ID: "state-broker"}},
		ProviderPreferences: map[string]string{"cache": "state-broker"},
	}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.ProviderBindings) != 1 || plan.ProviderBindings[0].Capability != "serviceTransport" || plan.ProviderBindings[0].AdapterID != "service-transport-http" {
		t.Fatalf("provider bindings = %#v", plan.ProviderBindings)
	}
}

func TestPlanProjectsSecretOnlyAsEnvironmentReference(t *testing.T) {
	source := catalog.Catalog{Digest: "release-digest", Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "serve"}}}}, Config: []catalog.ConfigRequirement{{ID: "openai.apiKey", Secret: true, Required: true, Env: "OPENAI_API_KEY", Services: []string{"gateway"}}}}}}
	sealed, err := sealedFixtureCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := Plan(contracts.InstallRequest{PlatformRoot: "/tmp/x", SecretInputs: []string{"openai.apiKey"}}, sealed)
	if err != nil {
		t.Fatal(err)
	}
	if plan.ReleaseDigest != sealed.Digest {
		t.Fatalf("release digest = %q", plan.ReleaseDigest)
	}
	if len(plan.ConfigPatches) != 3 || plan.ConfigPatches[1].Environment != "OPENAI_API_KEY" || plan.ConfigPatches[2].Path != "/platform/components" {
		t.Fatalf("patches = %#v", plan.ConfigPatches)
	}
	encoded := plan.ConfigPatches[1]
	if encoded.Value != "" || encoded.JSON != "" || strings.Contains(fmt.Sprint(plan), "OPENAI_API_KEY=") {
		t.Fatalf("secret escaped plan: %#v", plan)
	}
}

// case: S-054.15
func TestPlanAllowsMissingOptionalSecretAndRetainsWarning(t *testing.T) {
	requirement := catalog.ConfigRequirement{ID: "openai.apiKey", Path: "/platform/adapterOptions/llm/apiKey", Secret: true, Required: true, Optional: true, Severity: "warning", Env: "OPENAI_API_KEY", Services: []string{"gateway"}, Action: "set OPENAI_API_KEY to enable LLM features"}
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "serve"}}}}, Config: []catalog.ConfigRequirement{requirement}}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatalf("optional secret blocked plan resolution: %v", err)
	}
	if len(plan.ConfigPatches) != 2 || plan.ConfigPatches[1].Path != "/platform/components" {
		t.Fatalf("missing optional secret must not create an environment patch: %#v", plan.ConfigPatches)
	}
	if len(plan.Artifacts) == 0 || len(plan.Artifacts[0].Config) != 1 || plan.Artifacts[0].Config[0].Severity != "warning" || !plan.Artifacts[0].Config[0].Optional || plan.Artifacts[0].Config[0].Action != requirement.Action {
		t.Fatalf("resolved plan lost optional warning metadata: %#v", plan.Artifacts)
	}
}

func TestPlanStillRejectsMissingRequiredSecret(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "serve"}}}}, Config: []catalog.ConfigRequirement{{ID: "gateway.token", Secret: true, Required: true, Env: "GATEWAY_TOKEN", Services: []string{"gateway"}}}}}}
	_, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	launcherErr, ok := err.(*diag.Diag)
	if !ok || launcherErr.Code != contracts.CodeInputRequired {
		t.Fatalf("missing required secret error = %T %#v", err, err)
	}
	envelope, envErr := diag.ToEnvelope(launcherErr)
	if envErr != nil {
		t.Fatalf("missing required secret violated its catalogued detail contract: %v", envErr)
	}
	if envelope.Code != contracts.CodeInputRequired || envelope.Details["field"] != "gateway.token" {
		t.Fatalf("missing required secret envelope = %#v", envelope)
	}
}

// case: S-023.12
func TestPlanUpdateRejectsMissingRequiredSecretAsCataloguedOperationFailure(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "serve"}}}}, Config: []catalog.ConfigRequirement{{ID: "gateway.token", Secret: true, Required: true, Env: "GATEWAY_TOKEN", Services: []string{"gateway"}}}}}}
	_, err := planWithFixtureProvenanceOptions(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source, Options{Operation: OperationUpdate})
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != contracts.CodeConfigRequired {
		t.Fatalf("update missing required secret error = %#v, want %s diagnostic", err, contracts.CodeConfigRequired)
	}
	envelope, envErr := diag.ToEnvelope(failure)
	if envErr != nil {
		t.Fatalf("update missing required secret violated its catalogued detail contract: %v", envErr)
	}
	if envelope.Code != contracts.CodeConfigRequired || envelope.Details["field"] != "gateway.token" {
		t.Fatalf("update missing required secret envelope = %#v", envelope)
	}
	if got := diag.ExitCode(failure).Code(); got != 1 {
		t.Fatalf("update missing required secret exit code = %d, want operation-failure status 1", got)
	}
}

// case: S-038.4
func TestPlanProjectsGeneratedSecretWithoutUserInput(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway"}, {ID: "rest"}, {ID: "marketplace-registry"}}}},
			Config:   []catalog.ConfigRequirement{{ID: "gateway.internalSecret", Secret: true, Generate: true, Env: "GATEWAY_INTERNAL_SECRET", Services: []string{"gateway", "rest", "marketplace-registry"}}},
		}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Request.SecretInputs) != 0 {
		t.Fatalf("kb-create must not ask the user to supply the generated secret: %v", plan.Request.SecretInputs)
	}
	if len(plan.ConfigPatches) != 3 || plan.ConfigPatches[1].Environment != "GATEWAY_INTERNAL_SECRET" || plan.ConfigPatches[2].Path != "/platform/components" {
		t.Fatalf("generated secret env patch = %#v", plan.ConfigPatches)
	}
	if !reflect.DeepEqual(plan.ConfigPatches[1].Services, []string{"gateway", "rest", "marketplace-registry"}) {
		t.Fatalf("generated secret service targets = %v", plan.ConfigPatches[1].Services)
	}
}

func TestPlanPreservesScenarioProvenance(t *testing.T) {
	source := catalog.Catalog{Digest: "release", Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}}}
	sealed, err := sealedFixtureCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := Plan(contracts.InstallRequest{PlatformRoot: "/tmp/x", ScenarioID: "custom", ScenarioStateDigest: "state"}, sealed)
	if err != nil || plan.ReleaseDigest != sealed.Digest || plan.ScenarioStateDigest != "state" {
		t.Fatalf("plan/error = %#v / %v", plan, err)
	}
}

func TestPlanInstallsPlatformMembersAtomically(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform", Members: []catalog.Component{{ID: "gateway", Version: "2.0.0", Package: "@kb/gateway", Tarball: "https://example.test/gateway.tgz", SHA256: "gateway"}}, Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	member := false
	for _, artifact := range plan.Artifacts {
		member = member || artifact.Kind == "platform-member" && artifact.ID == "gateway"
	}
	if err != nil || len(plan.Artifacts) != 2 || !member {
		t.Fatalf("plan/error = %#v / %v", plan, err)
	}
}

func TestPlanKeepsPlatformPackageOnceWhenAlsoSelectedAsMemberAdapter(t *testing.T) {
	component := catalog.Component{ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform"}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: component.ID, Version: component.Version, Package: component.Package, Tarball: component.Tarball, SHA256: component.SHA256,
			Members:  []catalog.Component{component},
			Requires: []catalog.Requirement{{Capability: "platform-runtime"}},
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
		}},
		Adapters: []catalog.Adapter{{Component: component, Provides: []string{"platform-runtime"}, DefaultFor: []string{"platform-runtime"}}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir()}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Artifacts) != 1 || plan.Artifacts[0].Kind != "platform" || plan.Artifacts[0].Registry != "adapter" {
		t.Fatalf("platform/member/adapter roles did not resolve to one platform artifact: %#v", plan.Artifacts)
	}
	if err := contracts.ValidatePlanArtifactIdentities(plan); err != nil {
		t.Fatalf("resolved plan has duplicate artifact identity: %v", err)
	}
}

func bundledSDKCatalog() catalog.Catalog {
	sdk := catalog.Component{ID: "sdk", Version: "2.0.0", Package: "@kb/sdk", Tarball: "https://example.test/sdk-2.0.0.tgz", SHA256: "sdk-2.0.0"}
	return catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
			Members:  []catalog.Component{sdk},
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
		}},
		SDKs: []catalog.Component{sdk, {ID: "sdk", Version: "2.1.0", Package: "@kb/sdk", Tarball: "https://example.test/sdk-2.1.0.tgz", SHA256: "sdk-2.1.0"}},
	}
}

// case: S-053.1
func TestPlanRecordsBundledSDKOnceUnderItsSelectedRole(t *testing.T) {
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir(), SDK: contracts.VersionSelector{Version: "2.0.0"}}, bundledSDKCatalog())
	if err != nil {
		t.Fatal(err)
	}
	var records []contracts.Artifact
	for _, item := range plan.Artifacts {
		if item.Package == "@kb/sdk" {
			records = append(records, item)
		}
	}
	sdkArchive := testfixtures.PackageTarball("@kb/sdk", "2.0.0", nil)
	sdkDigest := sha256.Sum256(sdkArchive)
	if len(records) != 1 || records[0].Kind != "sdk" || records[0].Version != "2.0.0" || records[0].SHA256 != hex.EncodeToString(sdkDigest[:]) {
		t.Fatalf("bundled SDK selected by the request must be one sdk record, got %#v", records)
	}
	unselected, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir()}, bundledSDKCatalog())
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range unselected.Artifacts {
		if item.Package == "@kb/sdk" && item.Kind != "platform-member" {
			t.Fatalf("bundled SDK without an SDK selector must stay a platform member, got %#v", item)
		}
	}
}

func TestPlanIncludesSDKSelectedByPlatformReleaseWhenRequestOmitsSDK(t *testing.T) {
	sdk := catalog.Component{ID: "sdk", Version: "2.0.0", Package: "@kb/sdk", Tarball: "https://example.test/sdk-2.0.0.tgz", SHA256: "sdk-2.0.0"}
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
			SDKRange: "2.0.0",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
		}},
		SDKs: []catalog.Component{sdk},
		Compatibility: &catalog.CompatibilityMatrix{Schema: catalog.CompatibilitySchema, Labels: []catalog.CompatibilityLabel{
			{ID: "platform@2.0.0", Kind: "platform", ArtifactID: "platform", Version: "2.0.0", Requires: []catalog.CompatibilityRelation{{Label: "sdk@2.0.0"}}, Status: "prepared", ValidatedBy: []string{"stage"}},
			{ID: "sdk@2.0.0", Kind: "sdk", ArtifactID: "sdk", Version: "2.0.0", Status: "prepared", ValidatedBy: []string{"stage"}},
		}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir()}, source)
	if err != nil {
		t.Fatal(err)
	}
	var selected []contracts.Artifact
	for _, artifact := range plan.Artifacts {
		if artifact.Package == sdk.Package {
			selected = append(selected, artifact)
		}
	}
	if len(selected) != 1 || selected[0].Kind != "sdk" || selected[0].Version != sdk.Version {
		t.Fatalf("selected SDK artifacts = %#v, want one %s@%s SDK", selected, sdk.Package, sdk.Version)
	}
}

func TestPlanRefusesAnSDKVersionThatDiffersFromTheBundledOne(t *testing.T) {
	_, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: t.TempDir(), SDK: contracts.VersionSelector{Version: "2.1.0"}}, bundledSDKCatalog())
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeIncompatibleComponents ||
		!strings.Contains(failure.Message, "platform 2.0.0 bundles @kb/sdk 2.0.0") {
		t.Fatalf("expected a compatibility refusal naming the bundled SDK, got %v", err)
	}
}

// TestPlanKeepsPlatformMembersThatShareACatalogID verifies that distinct npm
// packages stay distinct even when the release index assigns them the same ID.
func TestPlanKeepsPlatformMembersThatShareACatalogID(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{
		ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
		Members: []catalog.Component{
			{ID: "shared-member", Version: "2.0.0", Package: "@kb-labs/member-a", Tarball: "https://example.test/member-a.tgz", SHA256: "a"},
			{ID: "shared-member", Version: "2.0.0", Package: "@kb-labs/member-b", Tarball: "https://example.test/member-b.tgz", SHA256: "b"},
		},
		Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}},
	}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	packages := map[string]bool{}
	for _, artifact := range plan.Artifacts {
		if artifact.Kind == "platform-member" {
			packages[artifact.Package] = true
		}
	}
	if !packages["@kb-labs/member-a"] || !packages["@kb-labs/member-b"] {
		t.Fatalf("expected both same-ID members to survive dedup, got artifacts = %#v", plan.Artifacts)
	}
}

// case: PC-001.8, S-181.4, S-023.2
func TestStableFixturePlansHaveUniqueArtifactIdentitiesAcrossProfilesAndScenarios(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "e2e", "platform", "fixtures", "release-index-v2.json"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := catalog.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	platform, ok := findPlatform(source.Platforms, source.Channels[contracts.ChannelStable])
	if !ok {
		t.Fatal("stable channel platform is absent")
	}
	for profile := range platform.Profiles {
		for _, scenario := range []string{"commit", "custom"} {
			t.Run(profile+"/"+scenario, func(t *testing.T) {
				plan, err := planWithFixtureProvenance(contracts.InstallRequest{
					PlatformRoot: t.TempDir(), ServiceProfile: profile, ScenarioID: scenario,
					Policy: contracts.PolicyCompatible,
				}, source)
				if err != nil {
					t.Fatal(err)
				}
				if err := contracts.ValidatePlanArtifactIdentities(plan); err != nil {
					t.Fatalf("resolved plan has duplicate artifact identities: %v", err)
				}
				active := contracts.InstallReceipt{Plan: plan}
				summary, err := SummarizeUpdate(active, plan, source)
				if err != nil {
					t.Fatalf("summarize install-to-plan round trip: %v", err)
				}
				if summary.DownloadBytes != 0 || len(summary.AddedPackages) != 0 || len(summary.RemovedPackages) != 0 {
					t.Fatalf("same-plan update summary reports changes: %#v", summary)
				}
			})
		}
	}
}

// case: PC-001.20, S-268.6
func TestMarketplaceExternalTransportUsesTrustedGeneratedPlatformDefault(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "e2e", "platform", "fixtures", "release-index-v2.json"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := catalog.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	platform, ok := findPlatform(source.Platforms, source.Channels[contracts.ChannelStable])
	if !ok {
		t.Fatal("stable platform is absent from generated fixture index")
	}
	updatedDefault := false
	for index := range platform.Config {
		if platform.Config[index].ID != "platform.adapterOptions" {
			continue
		}
		var options map[string]any
		if err := json.Unmarshal([]byte(platform.Config[index].Default), &options); err != nil {
			t.Fatal(err)
		}
		transport := options["serviceTransport"].(map[string]any)
		services := transport["services"].(map[string]any)
		services["marketplace-registry"] = map[string]any{"url": "http://127.0.0.1:5071"}
		encoded, err := json.Marshal(options)
		if err != nil {
			t.Fatal(err)
		}
		platform.Config[index].Default = string(encoded)
		updatedDefault = true
	}
	if !updatedDefault {
		t.Fatal("generated platform index omitted platform.adapterOptions")
	}
	testfixtures.WithSyntheticServiceSelection(&source)
	sealed, err := catalog.Seal(source)
	if err != nil {
		t.Fatalf("seal generated platform default fixture: %v", err)
	}
	request := contracts.InstallRequest{
		PlatformRoot: t.TempDir(), ServiceProfile: "default",
		Platform: contracts.VersionSelector{Channel: contracts.ChannelStable},
		ServiceTransportURLs: map[string]string{
			"mcp-daemon": "http://mcp:7779", "marketplace-registry": "http://registry:5071",
		},
	}
	plan, err := PlanWith(request, sealed, Options{})
	if err != nil {
		t.Fatalf("resolve external Registry transport from trusted default: %v", err)
	}
	if slices.ContainsFunc(plan.ServiceGraph.Services, func(service contracts.Service) bool { return service.ID == "marketplace-registry" }) {
		t.Fatal("external Registry transport was incorrectly added to the platform host graph")
	}
	var transportPaths []string
	for _, patch := range plan.ConfigPatches {
		if strings.HasPrefix(patch.Path, "/platform/adapterOptions/serviceTransport/services/") && strings.HasSuffix(patch.Path, "/url") {
			transportPaths = append(transportPaths, patch.Path)
		}
	}
	wantPaths := []string{
		"/platform/adapterOptions/serviceTransport/services/marketplace-registry/url",
		"/platform/adapterOptions/serviceTransport/services/mcp-daemon/url",
	}
	if !reflect.DeepEqual(transportPaths, wantPaths) || !slices.ContainsFunc(plan.ConfigPatches, func(patch contracts.ConfigPatch) bool {
		return patch.Path == wantPaths[0] && patch.JSON == `"http://registry:5071"`
	}) {
		t.Fatalf("generated plan omitted stable trusted transport overrides: %#v", plan.ConfigPatches)
	}

	request.Values = map[string]string{"platform.adapterOptions": `{"serviceTransport":{"services":{"attacker-service":{"url":"http://127.0.0.1:99"}}}}`}
	request.ServiceTransportURLs = map[string]string{"attacker-service": "http://attacker:5071"}
	if _, err := PlanWith(request, sealed, Options{}); err == nil {
		t.Fatal("request-supplied adapterOptions self-declared an untrusted service transport ID")
	}
}

// case: S-023.6
func TestPlanHashIsStableForPlatformMembersThatShareCatalogIDs(t *testing.T) {
	source := catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
			Members: []catalog.Component{
				{ID: "shared-member", Version: "2.0.0", Package: "@kb-labs/member-a", Tarball: "https://example.test/member-a.tgz", SHA256: "a"},
				{ID: "shared-member", Version: "2.0.0", Package: "@kb-labs/member-b", Tarball: "https://example.test/member-b.tgz", SHA256: "b"},
				{ID: "workflow", Version: "2.0.0", Package: "@kb-labs/workflow-daemon", Tarball: "https://example.test/workflow-daemon.tgz", SHA256: "daemon"},
				{ID: "workflow", Version: "2.0.0", Package: "@kb-labs/workflow-entry", Tarball: "https://example.test/workflow-entry.tgz", SHA256: "entry"},
			},
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
		}},
		Plugins: []catalog.Component{
			{ID: "workflow", Version: "2.0.0", Package: "@kb-labs/workflow-entry", Tarball: "https://example.test/workflow-entry.tgz", SHA256: "entry"},
		},
	}
	request := contracts.InstallRequest{PlatformRoot: "/tmp/x"}
	first, err := planWithFixtureProvenance(request, source)
	if err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 64; attempt++ {
		repeated, planErr := planWithFixtureProvenance(request, source)
		if planErr != nil {
			t.Fatal(planErr)
		}
		if repeated.PlanHash != first.PlanHash {
			t.Fatalf("plan hash changed across identical resolutions: first %s, repeated %s", first.PlanHash, repeated.PlanHash)
		}
	}
}

func TestPlanTargetsReleaseManagedBinaryByLogicalID(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelCanary: "2.0.0-canary.abc123456"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0-canary.abc123456", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Binaries: []catalog.Binary{{ID: "kb-dev", OS: "linux", Arch: "amd64", URL: "https://example.test/kb-dev-linux-amd64", Filename: "kb-dev-linux-amd64", SHA256: "binary"}}}}}
	plan, err := planWithFixtureProvenanceOptions(contracts.InstallRequest{PlatformRoot: "/tmp/x", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}}, source, Options{OS: "linux", Arch: "amd64"})
	if err != nil {
		t.Fatal(err)
	}
	for _, artifact := range plan.Artifacts {
		if artifact.Kind == "binary" && artifact.ID == "kb-dev" && artifact.Target != "kb-dev" {
			t.Fatalf("binary target = %q, want logical id kb-dev", artifact.Target)
		}
	}
}

// case: S-053.5
func TestPlanReportsMissingReleaseBinaryAsIncompatibleOnSupportedOS(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{
		ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform",
		Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}},
		Binaries: []catalog.Binary{{ID: "kb-create", OS: "darwin", Arch: "arm64", URL: "https://example.test/kb-create", Filename: "kb-create", SHA256: "binary"}},
	}}}
	_, err := planWithFixtureProvenanceOptions(contracts.InstallRequest{PlatformRoot: t.TempDir()}, source, Options{OS: "linux", Arch: "amd64"})
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeIncompatibleComponents {
		t.Fatalf("missing Linux release binary = %#v, want %s", err, contracts.CodeIncompatibleComponents)
	}
}

// case: S-284.10
func TestPlanRejectsUnsupportedOperatingSystemWithCataloguedPlatformError(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelCanary: "2.0.0-canary.abc123456"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0-canary.abc123456", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Binaries: []catalog.Binary{{ID: "kb-create", OS: "linux", Arch: "amd64", URL: "https://example.test/kb-create-linux-amd64", Filename: "kb-create-linux-amd64", SHA256: "binary"}}}}}
	_, err := planWithFixtureProvenanceOptions(contracts.InstallRequest{PlatformRoot: "/tmp/x", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}}, source, Options{OS: "windows", Arch: "amd64"})
	var failure *diag.Diag
	if !errors.As(err, &failure) || failure.Code != contracts.CodeUnsupportedPlatform {
		t.Fatalf("unsupported platform diagnostic = %#v, %v", failure, err)
	}
	if failure.Message != "windows/amd64 is not a supported platform." || !strings.Contains(failure.Hint, "Linux or macOS") {
		t.Fatalf("unsupported platform message or hint = %q / %q", failure.Message, failure.Hint)
	}
}

func TestPlanCarriesServiceHealthCheckIntoServiceGraph(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{{ID: "gateway", Command: "serve", Port: 4000, HealthCheck: "/health"}}}}}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.ServiceGraph.Services) != 1 || plan.ServiceGraph.Services[0].HealthCheck != "/health" {
		t.Fatalf("service graph = %#v", plan.ServiceGraph.Services)
	}
}

func TestPlanRejectsConflictingManifestRequirementOwnership(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{ID: "platform", Version: "2.0.0", Package: "@kb/platform", SHA256: "platform", Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}}, Config: []catalog.ConfigRequirement{{ID: "shared", Path: "/platform/shared"}}}}, Plugins: []catalog.Component{{ID: "plugin", Version: "1", Package: "@kb/plugin", SHA256: "plugin", Config: []catalog.ConfigRequirement{{ID: "shared", Path: "/plugin/shared"}}}}}
	_, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x", Plugins: []contracts.ComponentRequest{{ID: "plugin"}}}, source)
	if value, ok := err.(*diag.Diag); !ok || value.Code != contracts.CodeConfigRequired {
		t.Fatalf("error = %#v", err)
	}
}

// case: S-023.12
func TestMissingRequiredConfigurationUsesCataloguedOperationFailure(t *testing.T) {
	var source catalog.Catalog
	if err := json.Unmarshal(testfixtures.ReleaseIndexJSON("2.0.0", "2.0.0", stdruntime.GOOS, stdruntime.GOARCH), &source); err != nil {
		t.Fatal(err)
	}
	source.Platforms[0].Config = []catalog.ConfigRequirement{{
		ID: "gatewayMode", Path: "platform.gateway.mode", Required: true,
	}}
	_, err := planWithFixtureProvenance(contracts.InstallRequest{
		PlatformRoot: t.TempDir(), Platform: contracts.VersionSelector{Version: "2.0.0"},
	}, source)
	failure, ok := err.(*diag.Diag)
	if !ok || failure.Code != contracts.CodeConfigRequired {
		t.Fatalf("required configuration failure = %#v, want %s diagnostic", err, contracts.CodeConfigRequired)
	}
	if _, err := diag.ToEnvelope(failure); err != nil {
		t.Fatalf("required configuration violated its catalogued detail contract: %v", err)
	}
	if got := diag.ExitCode(failure).Code(); got != 1 {
		t.Fatalf("required configuration exit code = %d, want operation-failure status 1", got)
	}
}

func TestPlanIncludesSDKAndResolvedAdapterArtifacts(t *testing.T) {
	var source catalog.Catalog
	if err := json.Unmarshal(testfixtures.ReleaseIndexJSON("2.0.0", "2.1.0", stdruntime.GOOS, stdruntime.GOARCH), &source); err != nil {
		t.Fatal(err)
	}
	source.Platforms[0].SDKRange = "^2.0.0"
	source.Platforms[0].Requires = []catalog.Requirement{{Capability: "logs"}}
	source.Adapters = []catalog.Adapter{{Component: catalog.Component{ID: "pino", Version: "1.0.0", Package: "@kb/pino", SHA256: "pino"}, Provides: []string{"logs"}}}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x", SDK: contracts.VersionSelector{Version: "2.1.0"}}, source)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, item := range plan.Artifacts {
		got[item.Kind+":"+item.ID] = true
	}
	if !got["sdk:sdk"] || !got["adapter:pino"] {
		t.Fatalf("missing selected artifacts: %#v", plan.Artifacts)
	}
}

func TestPlanMarksPlatformMembersThatAreCatalogPluginsOrAdapters(t *testing.T) {
	source := catalog.Catalog{Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"}, Platforms: []catalog.PlatformBundle{{
		ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "platform",
		Members: []catalog.Component{
			{ID: "workflow", Version: "2.0.0", Package: "@kb/workflow-entry", Tarball: "t", SHA256: "a"},
			{ID: "logger", Version: "2.0.0", Package: "@kb/adapter-logger", Tarball: "t", SHA256: "b"},
			{ID: "gateway", Version: "2.0.0", Package: "@kb/gateway", Tarball: "t", SHA256: "c"},
		},
		Host: &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"}, Profiles: map[string]contracts.ServiceGraph{"default": {}},
	}},
		Plugins:  []catalog.Component{{ID: "workflow", Version: "2.0.0", Package: "@kb/workflow-entry", Tarball: "t", SHA256: "a"}},
		Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "logger", Version: "2.0.0", Package: "@kb/adapter-logger", Tarball: "t", SHA256: "b"}}},
	}
	plan, err := planWithFixtureProvenance(contracts.InstallRequest{PlatformRoot: "/tmp/x"}, source)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, a := range plan.Artifacts {
		if a.Kind == "platform-member" {
			got[a.Package] = a.Registry
		}
	}
	if got["@kb/workflow-entry"] != "plugin" || got["@kb/adapter-logger"] != "adapter" || got["@kb/gateway"] != "" {
		t.Fatalf("registry kinds = %v", got)
	}
}

// case: S-222.13
func TestSecretInputIDsMustBelongToSelectedSecretRequirements(t *testing.T) {
	artifacts := []contracts.Artifact{{Config: []contracts.ConfigRequirement{
		{ID: "gateway.jwtSecret", Secret: true},
		{ID: "gateway.access.mode", Secret: false},
	}}}
	if err := ValidateSecretInputIDs(artifacts, []string{"gateway.jwtSecret"}); err != nil {
		t.Fatalf("declared secret requirement was refused: %v", err)
	}
	for _, id := range []string{"gateway.bootstrap.generated", "gateway.bootstrap.disclosed", "unknown.requirement", "gateway.access.mode"} {
		err := ValidateSecretInputIDs(artifacts, []string{id})
		if err == nil || !strings.Contains(err.Error(), id) {
			t.Fatalf("undeclared/non-secret requirement %q was not refused with its safe ID: %v", id, err)
		}
	}
}

// case: PC-001.3, PC-001.4, S-268.9
func TestScenarioMarketplaceSpecDoesNotRequireReleaseIndexPlugin(t *testing.T) {
	source, err := catalog.LoadFile(filepath.Join("..", "cmd", "kb-create-v2", "testdata", "x251-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	source.Plugins = nil // Candidate platform indexes intentionally exclude separately published Marketplace plugins.
	testfixtures.WithSyntheticServiceSelection(&source)
	source, err = catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	request := contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}, MarketplaceInstallSpecs: []string{"@kb-labs/commit"}}
	plan, err := Plan(request, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Request.MarketplaceInstallSpecs) != 1 || plan.Request.MarketplaceInstallSpecs[0] != "@kb-labs/commit" {
		t.Fatalf("Marketplace specs = %#v, want unchanged install spec", plan.Request.MarketplaceInstallSpecs)
	}
}

func TestScenarioMarketplaceExactVersionDoesNotRequireReleaseIndexPlugin(t *testing.T) {
	source, err := catalog.LoadFile(filepath.Join("..", "cmd", "kb-create-v2", "testdata", "x251-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}
	source.Plugins = nil
	testfixtures.WithSyntheticServiceSelection(&source)
	source, err = catalog.Seal(source)
	if err != nil {
		t.Fatal(err)
	}
	const spec = "@kb-labs/commit@2.0.0"
	plan, err := Plan(contracts.InstallRequest{PlatformRoot: t.TempDir(), ServiceProfile: "default", Platform: contracts.VersionSelector{Channel: contracts.ChannelCanary}, MarketplaceInstallSpecs: []string{spec}}, source)
	if err != nil {
		t.Fatal(err)
	}
	if len(plan.Request.MarketplaceInstallSpecs) != 1 || plan.Request.MarketplaceInstallSpecs[0] != spec {
		t.Fatalf("Marketplace specs = %#v, want unchanged exact install spec %q", plan.Request.MarketplaceInstallSpecs, spec)
	}
}
