package marketplace_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/resolve"
	"github.com/kb-labs/create/v2/versionroot"
	"gopkg.in/yaml.v3"
)

type journeyArchive struct {
	name, version, filename, sha256, integrity string
	bytes                                      []byte
	manifest                                   map[string]any
}

type journeyRegistry struct {
	server   *httptest.Server
	packages map[string]map[string]*journeyArchive
}

// TestMarketplaceBootstrapUsesPreparedCandidateLifecycle runs only in the
// Journey prepare job. The candidate-runtime-root command has already
// installed the real sealed platform package graph into contentRoot; this
// test then exercises the compiled Marketplace app from that stage, actual
// candidate adapter tarballs, version-root activation, update and offline
// rollback without linking to the checkout or copying node_modules.
func TestMarketplaceBootstrapUsesPreparedCandidateLifecycle(t *testing.T) {
	candidateDir := requiredJourneyEnv(t, "KB_MARKETPLACE_CANDIDATE_DIR")
	packagesDir := requiredJourneyEnv(t, "KB_MARKETPLACE_PACKAGES_DIR")
	installRoot := requiredJourneyEnv(t, "KB_MARKETPLACE_LIFECYCLE_ROOT")
	contentRoot := requiredJourneyEnv(t, "KB_MARKETPLACE_LIFECYCLE_CONTENT_ROOT")
	sharedRegistryURL := requiredJourneyEnv(t, "KB_MARKETPLACE_SHARED_REGISTRY_URL")

	initialIndex := filepath.Join(candidateDir, "release-index.json")
	updateIndex := filepath.Join(candidateDir, "release-index-update-healthy-host.json")
	updatePackages := filepath.Join(candidateDir, "healthy-host-packages")
	initialCatalog, err := catalog.LoadFile(initialIndex)
	if err != nil {
		t.Fatalf("load prepared candidate index: %v", err)
	}
	updateCatalog, err := catalog.LoadFile(updateIndex)
	if err != nil {
		t.Fatalf("load prepared healthy-host update index: %v", err)
	}
	if len(initialCatalog.MarketplaceDefaults) == 0 {
		t.Fatal("prepared candidate index has no Marketplace defaults")
	}
	if len(updateCatalog.MarketplaceDefaults) == 0 {
		t.Fatal("prepared update index has no Marketplace defaults")
	}

	registry := newJourneyRegistry(t, packagesDir, updatePackages)
	defer registry.server.Close()
	verifyJourneyDefaults(t, initialCatalog, registry)
	verifyJourneyDefaults(t, updateCatalog, registry)
	layout, err := versionroot.New(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	sharedCache, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	stage := filepath.Clean(contentRoot)
	if _, err := os.Stat(filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")); err != nil {
		t.Fatalf("candidate stage does not contain its Marketplace app artifact: %v", err)
	}

	initialReceipt, err := receipt.Read(stage)
	if err != nil {
		t.Fatalf("read candidate stage receipt: %v", err)
	}
	initialVersion := initialReceipt.Plan.ServiceGraph.PlatformVersion
	if initialCatalog.Channels[contracts.ChannelStable] != initialVersion {
		t.Fatalf("candidate stage platform=%s, release index stable=%s", initialVersion, initialCatalog.Channels[contracts.ChannelStable])
	}
	assertPlanDefaultsMatchCatalog(t, initialCatalog, initialReceipt.Plan.MarketplaceDefaults)
	assertMarketplaceRuntimeClosure(t, initialReceipt.Plan.MarketplaceDefaults)
	initialPins := localizeJourneyPins(initialReceipt.Plan.MarketplaceDefaults, registry.server.URL)
	sealedInitial := bootstrapArtifacts(initialReceipt.Plan.Artifacts)
	if len(sealedInitial) == 0 {
		t.Fatal("candidate stage receipt contains no sealed package artifacts")
	}
	writeJourneyMarketplaceConfig(t, stage, registry.server.URL)

	lease, err := marketplace.AcquireMutationLease(context.Background(), installRoot)
	if err != nil {
		t.Fatalf("acquire initial Marketplace mutation lease: %v", err)
	}
	defer func() {
		if err := lease.Release(); err != nil {
			t.Errorf("release Marketplace mutation lease: %v", err)
		}
	}()
	bootstrap := marketplace.MachineBootstrapper{MutationLock: lease.Token()}
	initialInstalls, err := bootstrap.Bootstrap(context.Background(), stage, initialPins, nil, sealedInitial, initialReceipt.Plan.PlatformRuntimeArtifacts)
	if err != nil {
		t.Fatalf("Go→Node bootstrap against prepared candidate: %v", err)
	}
	initialReceipt.MarketplaceInstalls = initialInstalls
	if err := receipt.Write(stage, initialReceipt); err != nil {
		t.Fatalf("write initial Marketplace provenance receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, stage, initialPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	if _, err := layout.ActivateInitial(stage, initialVersion, initialReceipt.Plan.PlanHash); err != nil {
		t.Fatalf("commit prepared StageInitial: %v", err)
	}
	activeV1, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, activeV1, initialPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	preservedV1, err := marketplace.SnapshotPreservedEntries(activeV1)
	if err != nil {
		t.Fatalf("snapshot initial Marketplace lock: %v", err)
	}

	updateStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage healthy-host update: %v", err)
	}
	assertStageHasNoSharedCacheProjection(t, updateStage)
	updateRequest := initialReceipt.Plan.Request
	updateVersion := updateCatalog.Channels[contracts.ChannelStable]
	updateRequest.Platform = contracts.VersionSelector{Version: updateVersion}
	if sdkVersion := catalog.PlatformSDKVersion(updateCatalog, updateVersion); sdkVersion != "" {
		updateRequest.SDK = contracts.VersionSelector{Version: sdkVersion}
	}
	updateRequest.PlatformRoot = updateStage
	updateRequest.Source = contracts.SourceRegistry
	updatePlan, err := resolve.PlanWith(updateRequest, updateCatalog, resolve.Options{
		Registry: registry.server.URL, MarketplaceNpmURL: registry.server.URL,
		Operation: resolve.OperationUpdate, OS: runtime.GOOS, Arch: runtime.GOARCH,
	})
	if err != nil {
		t.Fatalf("resolve prepared healthy-host update: %v", err)
	}
	if len(updatePlan.MarketplaceDefaults) == 0 {
		t.Fatal("healthy-host update plan lost Marketplace defaults")
	}
	assertPlanDefaultsMatchCatalog(t, updateCatalog, updatePlan.MarketplaceDefaults)
	assertMarketplaceDefaultsAdvanced(t, initialCatalog.MarketplaceDefaults, updatePlan.MarketplaceDefaults)
	updatePins := localizeJourneyPins(updatePlan.MarketplaceDefaults, registry.server.URL)
	if err := installJourneyPlan(t, layout, updateStage, updatePlan, updateCatalog, initialCatalog, registry, sharedRegistryURL, updatePackages); err != nil {
		t.Fatalf("install exact healthy-host candidate artifacts: %v", err)
	}
	writeJourneyMarketplaceConfig(t, updateStage, registry.server.URL)
	sealedUpdate := bootstrapArtifacts(updatePlan.Artifacts)
	updateInstalls, err := bootstrap.Bootstrap(context.Background(), updateStage, updatePins, preservedV1, sealedUpdate, updatePlan.PlatformRuntimeArtifacts)
	if err != nil {
		t.Fatalf("Go→Node bootstrap during candidate update: %v", err)
	}
	updateReceipt := initialReceipt
	updateReceipt.ID = "marketplace-lifecycle-healthy-host"
	updateReceipt.CreatedAt = time.Now().UTC()
	updateReceipt.Plan = updatePlan
	updateReceipt.MarketplaceInstalls = updateInstalls
	if err := receipt.Write(updateStage, updateReceipt); err != nil {
		t.Fatalf("write healthy-host update receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, updateStage, updatePins, updatePlan.PlatformRuntimeArtifacts, updatePlan.PlatformRuntimeProviders, sharedCache)
	if _, err := layout.ActivateUpdate(updateStage, updatePlan.ServiceGraph.PlatformVersion, updatePlan.PlanHash, activeV1, versionroot.UpdateMetadata{SnapshotID: "marketplace-lifecycle-update"}); err != nil {
		t.Fatalf("activate prepared healthy-host update: %v", err)
	}
	activeV2, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, activeV2, updatePins, updatePlan.PlatformRuntimeArtifacts, updatePlan.PlatformRuntimeProviders, sharedCache)

	rollbackStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage offline rollback: %v", err)
	}
	assertStageHasNoSharedCacheProjection(t, rollbackStage)
	rollbackPlan := initialReceipt.Plan
	rollbackPlan.Request.PlatformRoot = rollbackStage
	assertPlanDefaultsMatchCatalog(t, initialCatalog, rollbackPlan.MarketplaceDefaults)
	assertMarketplaceRuntimeClosure(t, rollbackPlan.MarketplaceDefaults)
	rollbackPins := localizeJourneyPins(initialReceipt.Plan.MarketplaceDefaults, registry.server.URL)
	assertMarketplaceDefaultsMatch(t, initialPins, rollbackPins)
	if err := installJourneyPlan(t, layout, rollbackStage, rollbackPlan, initialCatalog, catalog.Catalog{}, registry, sharedRegistryURL, packagesDir); err != nil {
		t.Fatalf("restore exact initial candidate artifacts for rollback: %v", err)
	}
	if err := copyJourneyFile(filepath.Join(activeV1, ".kb", "marketplace.lock"), filepath.Join(rollbackStage, ".kb", "marketplace.lock")); err != nil {
		t.Fatalf("restore target Marketplace lock: %v", err)
	}
	rollbackReceipt := initialReceipt
	rollbackReceipt.Plan.Request.PlatformRoot = rollbackStage
	registry.server.Close()
	bootstrap.Offline = true
	rollbackInstalls, err := bootstrap.Bootstrap(context.Background(), rollbackStage, rollbackPins, preservedV1, sealedInitial, initialReceipt.Plan.PlatformRuntimeArtifacts)
	if err != nil {
		t.Fatalf("Go→Node offline rollback bootstrap with registry stopped: %v", err)
	}
	rollbackReceipt.MarketplaceInstalls = rollbackInstalls
	if err := receipt.Write(rollbackStage, rollbackReceipt); err != nil {
		t.Fatalf("write rollback target receipt: %v", err)
	}
	assertMarketplaceProvisioning(t, rollbackStage, rollbackPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
	activation, err := layout.ActivateRollback(rollbackStage, activeV2, versionroot.UpdateMetadata{SnapshotID: "marketplace-lifecycle-rollback"})
	if err != nil {
		t.Fatalf("activate offline rollback: %v", err)
	}
	if err := activation.Commit(); err != nil {
		t.Fatalf("commit offline rollback: %v", err)
	}
	finalRoot, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	assertMarketplaceProvisioning(t, finalRoot, rollbackPins, initialReceipt.Plan.PlatformRuntimeArtifacts, initialReceipt.Plan.PlatformRuntimeProviders, sharedCache)
}

func assertStageHasNoSharedCacheProjection(t *testing.T, stage string) {
	t.Helper()
	cacheProjection := filepath.Join(stage, ".kb", "v2", "cache")
	if _, err := os.Lstat(cacheProjection); !os.IsNotExist(err) {
		t.Fatalf("update stage unexpectedly has a shared cache projection at %s: %v", cacheProjection, err)
	}
	layout, err := versionroot.ForPlatformPath(stage)
	if err != nil {
		t.Fatalf("resolve update stage layout: %v", err)
	}
	sharedCache, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatalf("resolve update shared cache root: %v", err)
	}
	if filepath.Clean(sharedCache) == filepath.Clean(cacheProjection) {
		t.Fatalf("trusted shared cache root unexpectedly resolves into stage: %s", sharedCache)
	}
}

func installJourneyPlan(t *testing.T, layout versionroot.Layout, root string, plan contracts.ResolvedInstallPlan, releaseIndex catalog.Catalog, previous catalog.Catalog, registry *journeyRegistry, sharedRegistryURL, archiveDirectory string) error {
	t.Helper()
	verified, err := catalog.VerifyCatalog(releaseIndex)
	if err != nil {
		return err
	}
	var previousVerified *catalog.Verified
	if previous.Schema != "" {
		value, err := catalog.VerifyCatalog(previous)
		if err != nil {
			return err
		}
		previousVerified = &value
	}
	for index := range plan.Artifacts {
		artifact := &plan.Artifacts[index]
		if artifact.Package == "" || artifact.Kind == "binary" {
			continue
		}
		item := registry.packages[artifact.Package][artifact.Version]
		if item == nil {
			return fmt.Errorf("candidate package %s@%s is absent from prepared tarballs", artifact.Package, artifact.Version)
		}
		artifact.Tarball = registry.archiveURL(item)
		artifact.ResolvedURL = artifact.Tarball
		artifact.ResolvedFrom = "candidate-registry"
	}
	for index := range plan.PlatformRuntimeArtifacts {
		artifact := &plan.PlatformRuntimeArtifacts[index]
		item := registry.packages[artifact.Package][artifact.Version]
		if item == nil || item.sha256 != artifact.SHA256 || item.integrity != artifact.Provenance.Integrity {
			return fmt.Errorf("candidate runtime package %s@%s is absent from exact prepared tarballs", artifact.Package, artifact.Version)
		}
		artifact.Tarball = registry.archiveURL(item)
		artifact.ResolvedURL = artifact.Tarball
		artifact.ResolvedFrom = "candidate-registry"
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		return err
	}
	installer, err := artifacts.NewPnpm(artifacts.PnpmConfig{
		Root: root, CacheRoot: cacheRoot, PackageManagerRoot: layout.PackageManagerStateDir(),
		Registry: registry.server.URL, DefaultRegistry: sharedRegistryURL, ReleaseCatalog: verified,
		PreviousReleaseCatalog: previousVerified, Log: io.Discard,
	})
	if err != nil {
		return err
	}
	return installer.InstallWithRuntime(plan.Artifacts, plan.PlatformRuntimeArtifacts, plan.PlatformRuntimeProviders)
}

func verifyJourneyDefaults(t *testing.T, releaseIndex catalog.Catalog, registry *journeyRegistry) {
	t.Helper()
	if len(releaseIndex.MarketplaceDefaults) == 0 {
		t.Fatal("prepared release index has no Marketplace defaults")
	}
	for _, pin := range releaseIndex.MarketplaceDefaults {
		if pin.Source.Kind != "npm" {
			t.Fatalf("candidate default source kind %q is unsupported by the fixture npm registry", pin.Source.Kind)
		}
		archive := registry.packages[pin.Package][pin.Version]
		if archive == nil {
			t.Fatalf("prepared candidate is missing Marketplace default tarball %s@%s", pin.Package, pin.Version)
		}
		assertJourneyPinBytes(t, pin, archive, registry)
	}
}

func assertJourneyPinBytes(t *testing.T, pin contracts.MarketplacePackagePin, archive *journeyArchive, registry *journeyRegistry) {
	t.Helper()
	if archive.sha256 != pin.SHA256 || archive.integrity != pin.Integrity {
		t.Fatalf("prepared Marketplace bytes for %s@%s do not match exact candidate SHA/SRI", pin.Package, pin.Version)
	}
	for _, dependency := range pin.RuntimeDependencies {
		if dependency.Owner != "marketplace" {
			continue
		}
		if dependency.Source == nil || dependency.Source.Kind != "npm" {
			t.Fatalf("candidate Marketplace dependency %s@%s does not use the fixture npm source", dependency.Package, dependency.Version)
		}
		item := registry.packages[dependency.Package][dependency.Version]
		if item == nil || item.sha256 != dependency.SHA256 || item.integrity != dependency.Integrity {
			t.Fatalf("prepared Marketplace runtime dependency %s@%s does not match exact candidate SHA/SRI", dependency.Package, dependency.Version)
		}
	}
}

func localizeJourneyPin(pin contracts.MarketplacePackagePin, sourceURL string) contracts.MarketplacePackagePin {
	pin.Source.URL = sourceURL
	pin.RuntimeDependencies = append([]contracts.RuntimeDependency(nil), pin.RuntimeDependencies...)
	for index := range pin.RuntimeDependencies {
		if pin.RuntimeDependencies[index].Source != nil {
			source := *pin.RuntimeDependencies[index].Source
			pin.RuntimeDependencies[index].Source = &source
			if pin.RuntimeDependencies[index].Owner == "marketplace" {
				pin.RuntimeDependencies[index].Source.URL = sourceURL
			}
		}
	}
	return pin
}

func localizeJourneyPins(pins []contracts.MarketplacePackagePin, sourceURL string) []contracts.MarketplacePackagePin {
	localized := make([]contracts.MarketplacePackagePin, len(pins))
	for index, pin := range pins {
		localized[index] = localizeJourneyPin(pin, sourceURL)
	}
	return localized
}

func assertMarketplaceProvisioning(t *testing.T, root string, pins []contracts.MarketplacePackagePin, runtimeArtifacts []contracts.Artifact, runtimeProviders []string, cacheRoot string) {
	t.Helper()
	lockBytes, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil {
		t.Fatalf("read Marketplace lock under %s: %v", root, err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(lockBytes, &lock); err != nil {
		t.Fatalf("decode Marketplace lock under %s: %v", root, err)
	}
	if lock.Schema != marketplace.Schema {
		t.Fatalf("Marketplace lock schema=%q, want %q", lock.Schema, marketplace.Schema)
	}
	receiptValue, err := receipt.Read(root)
	if err != nil {
		t.Fatalf("read Marketplace provenance receipt under %s: %v", root, err)
	}
	if len(receiptValue.MarketplaceInstalls) != len(pins) {
		t.Fatalf("Marketplace receipt has %d provenance records, want %d defaults", len(receiptValue.MarketplaceInstalls), len(pins))
	}
	records := make(map[string]contracts.MarketplaceInstallRecord, len(receiptValue.MarketplaceInstalls))
	for _, record := range receiptValue.MarketplaceInstalls {
		if _, duplicate := records[record.ID]; duplicate {
			t.Fatalf("duplicate Marketplace provenance record %q", record.ID)
		}
		records[record.ID] = record
	}
	for _, pin := range pins {
		item, ok := lock.Adapters[pin.ID]
		if !ok || item.Source != "marketplace" || item.Package != pin.Package || item.Version != pin.Version ||
			item.ArtifactSHA256 != pin.SHA256 || item.Integrity != pin.Integrity || item.MarketplaceSource != pin.Source.Kind ||
			item.MarketplaceSourceURL != pin.Source.URL || item.ManagedBy != "release-default" || !item.Enabled ||
			item.ResolvedPath == "" || item.SignatureStatus == "" {
			t.Fatalf("Marketplace lock row for default %q does not match exact pin/provenance: %#v", pin.ID, item)
		}
		record, ok := records[pin.ID]
		if !ok || record.Package != pin.Package || record.Version != pin.Version || record.SHA256 != pin.SHA256 ||
			record.Integrity != pin.Integrity || record.PrimaryKind != "adapter" || record.Source != pin.Source.Kind ||
			record.SourceURL != pin.Source.URL || record.SignatureStatus != item.SignatureStatus {
			t.Fatalf("receipt provenance for default %q does not match exact pin/lock: %#v", pin.ID, record)
		}
	}
	workspaceBytes, err := os.ReadFile(filepath.Join(root, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatalf("read sealed runtime overrides under %s: %v", root, err)
	}
	var workspace struct {
		Overrides map[string]string `yaml:"overrides"`
	}
	if err := yaml.Unmarshal(workspaceBytes, &workspace); err != nil {
		t.Fatalf("decode sealed runtime overrides under %s: %v", root, err)
	}
	for _, artifact := range runtimeArtifacts {
		archivePath := filepath.Join(cacheRoot, "packages", artifact.SHA256+".tgz")
		archive, err := os.ReadFile(archivePath)
		if err != nil {
			t.Fatalf("read exact platform runtime archive %s@%s: %v", artifact.Package, artifact.Version, err)
		}
		sha := sha256.Sum256(archive)
		sriDigest := sha512.Sum512(archive)
		integrity := "sha512-" + base64.StdEncoding.EncodeToString(sriDigest[:])
		if hex.EncodeToString(sha[:]) != artifact.SHA256 || integrity != artifact.Provenance.Integrity {
			t.Fatalf("platform runtime archive %s@%s differs from exact SHA/SRI pin", artifact.Package, artifact.Version)
		}
		expectedOverride := "file:" + filepath.ToSlash(filepath.Join(cacheRoot, "packages", artifact.SHA256+".tgz"))
		if workspace.Overrides[artifact.Package] != expectedOverride {
			t.Fatalf("platform runtime override for %s = %q, want %q", artifact.Package, workspace.Overrides[artifact.Package], expectedOverride)
		}
	}
	if len(runtimeProviders) > 0 {
		packageBytes, err := os.ReadFile(filepath.Join(root, "package.json"))
		if err != nil {
			t.Fatalf("read platform peer provider manifest under %s: %v", root, err)
		}
		var packageJSON struct {
			Dependencies map[string]string `json:"dependencies"`
		}
		if err := json.Unmarshal(packageBytes, &packageJSON); err != nil {
			t.Fatalf("decode platform peer provider manifest under %s: %v", root, err)
		}
		runtimeByPackage := make(map[string]contracts.Artifact, len(runtimeArtifacts))
		for _, artifact := range runtimeArtifacts {
			runtimeByPackage[artifact.Package] = artifact
		}
		for _, packageName := range runtimeProviders {
			artifact, ok := runtimeByPackage[packageName]
			if !ok || packageJSON.Dependencies[packageName] != "file:.kb/v2/cache/packages/"+artifact.SHA256+".tgz" {
				t.Fatalf("platform required peer %s is not explicitly provided from its exact sealed archive", packageName)
			}
		}
	}
}

func bootstrapArtifacts(artifacts []contracts.Artifact) []contracts.Artifact {
	result := make([]contracts.Artifact, 0, len(artifacts))
	for _, artifact := range artifacts {
		if artifact.Package == "" || artifact.SHA256 == "" || artifact.Kind == "binary" ||
			artifact.Kind == "plugin" || artifact.Kind == "adapter" ||
			artifact.Registry == "plugin" || artifact.Registry == "adapter" {
			continue
		}
		result = append(result, artifact)
	}
	return result
}

func assertPlanDefaultsMatchCatalog(t *testing.T, releaseIndex catalog.Catalog, planPins []contracts.MarketplacePackagePin) {
	t.Helper()
	catalogPins := releaseIndex.MarketplaceDefaults
	if len(planPins) != len(catalogPins) {
		t.Fatalf("resolved plan contains %d Marketplace defaults, release index contains %d", len(planPins), len(catalogPins))
	}
	byID := make(map[string]contracts.MarketplacePackagePin, len(planPins))
	for _, pin := range planPins {
		if _, duplicate := byID[pin.ID]; duplicate {
			t.Fatalf("resolved plan contains duplicate Marketplace default %q", pin.ID)
		}
		byID[pin.ID] = pin
	}
	for _, expected := range catalogPins {
		got, ok := byID[expected.ID]
		if !ok || got.Package != expected.Package || got.Version != expected.Version ||
			got.PlatformVersion != expected.PlatformVersion || got.SHA256 != expected.SHA256 ||
			got.Integrity != expected.Integrity || got.Source != expected.Source {
			t.Fatalf("resolved Marketplace default %q does not match release-index identity: got=%#v want=%#v", expected.ID, got, expected)
		}
		var adapter *catalog.Adapter
		for index := range releaseIndex.Adapters {
			candidate := &releaseIndex.Adapters[index]
			if candidate.ID == expected.ID && candidate.Package == expected.Package && candidate.Version == expected.Version && candidate.SHA256 == expected.SHA256 {
				adapter = candidate
				break
			}
		}
		if adapter == nil {
			t.Fatalf("release index has no matching adapter metadata for Marketplace default %q", expected.ID)
		}
		if !reflect.DeepEqual(got.RuntimeDependencies, adapter.RuntimeDependencies) {
			t.Fatalf("resolved Marketplace default %q runtime edges differ from adapter metadata: got=%#v want=%#v", expected.ID, got.RuntimeDependencies, adapter.RuntimeDependencies)
		}
	}
}

func assertMarketplaceRuntimeClosure(t *testing.T, pins []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(pins) == 0 {
		t.Fatal("Marketplace pins are empty; expected sealed runtime dependency closure")
	}
	edgeCount := 0
	for _, pin := range pins {
		edgeCount += len(pin.RuntimeDependencies)
	}
	if edgeCount == 0 {
		t.Fatal("Marketplace defaults contain no runtime dependency edges")
	}
}

func assertMarketplaceDefaultsAdvanced(t *testing.T, basePins, updatePins []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(basePins) != len(updatePins) {
		t.Fatalf("update has %d Marketplace defaults, base has %d", len(updatePins), len(basePins))
	}
	baseByID := make(map[string]contracts.MarketplacePackagePin, len(basePins))
	for _, pin := range basePins {
		baseByID[pin.ID] = pin
	}
	for _, pin := range updatePins {
		base, ok := baseByID[pin.ID]
		if !ok || pin.Package != base.Package {
			t.Fatalf("updated Marketplace default %q does not match its base package: update=%#v base=%#v", pin.ID, pin, base)
		}
		if pin.Version == base.Version || pin.SHA256 == base.SHA256 {
			t.Fatalf("updated Marketplace default %q did not resolve to a newly built candidate artifact: update=%#v base=%#v", pin.ID, pin, base)
		}
	}
}

func assertMarketplaceDefaultsMatch(t *testing.T, want, got []contracts.MarketplacePackagePin) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("Marketplace defaults have %d entries, want %d", len(got), len(want))
	}
	byID := make(map[string]contracts.MarketplacePackagePin, len(got))
	for _, pin := range got {
		byID[pin.ID] = pin
	}
	for _, expected := range want {
		actual, ok := byID[expected.ID]
		if !ok || actual.Package != expected.Package || actual.Version != expected.Version ||
			actual.PlatformVersion != expected.PlatformVersion || actual.SHA256 != expected.SHA256 ||
			actual.Integrity != expected.Integrity || actual.Source != expected.Source ||
			!reflect.DeepEqual(actual.RuntimeDependencies, expected.RuntimeDependencies) {
			t.Fatalf("Marketplace rollback target %q differs from base pin: got=%#v want=%#v", expected.ID, actual, expected)
		}
	}
}

func writeJourneyMarketplaceConfig(t *testing.T, stage, sourceURL string) {
	t.Helper()
	config, err := json.Marshal(map[string]any{"marketplace": map[string]any{"sources": []any{map[string]string{"kind": "npm", "url": sourceURL}}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, ".kb", "kb.config.jsonc"), config, 0o600); err != nil {
		t.Fatalf("write Marketplace test source config: %v", err)
	}
}

func newJourneyRegistry(t *testing.T, directories ...string) *journeyRegistry {
	t.Helper()
	registry := &journeyRegistry{packages: make(map[string]map[string]*journeyArchive)}
	for _, directory := range directories {
		entries, err := os.ReadDir(directory)
		if err != nil {
			t.Fatalf("read prepared candidate archives %s: %v", directory, err)
		}
		for _, entry := range entries {
			if entry.IsDir() || filepath.Ext(entry.Name()) != ".tgz" {
				continue
			}
			archive, err := readJourneyArchive(filepath.Join(directory, entry.Name()))
			if err != nil {
				t.Fatalf("read prepared archive %s: %v", entry.Name(), err)
			}
			if registry.packages[archive.name] == nil {
				registry.packages[archive.name] = make(map[string]*journeyArchive)
			}
			if old := registry.packages[archive.name][archive.version]; old != nil && old.sha256 != archive.sha256 {
				t.Fatalf("prepared candidate contains conflicting bytes for %s@%s", archive.name, archive.version)
			}
			registry.packages[archive.name][archive.version] = archive
		}
	}
	registry.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		decoded, err := url.PathUnescape(strings.TrimPrefix(request.URL.EscapedPath(), "/"))
		if err != nil {
			http.Error(writer, "invalid path", http.StatusBadRequest)
			return
		}
		if pair := strings.Split(decoded, "/-/"); len(pair) == 2 {
			name := strings.TrimPrefix(pair[0], "/")
			for version, archive := range registry.packages[name] {
				if strings.HasSuffix(pair[1], "-"+version+".tgz") {
					writer.Header().Set("content-type", "application/octet-stream")
					_, _ = writer.Write(archive.bytes)
					return
				}
			}
			http.NotFound(writer, request)
			return
		}
		name := strings.TrimPrefix(decoded, "/")
		versions := registry.packages[name]
		if len(versions) == 0 {
			http.NotFound(writer, request)
			return
		}
		versionEntries := make(map[string]any, len(versions))
		latest := ""
		for version, archive := range versions {
			dist := map[string]any{"integrity": archive.integrity, "tarball": registry.archiveURL(archive)}
			value := map[string]any{"name": archive.name, "version": archive.version, "dist": dist}
			if kb, ok := archive.manifest["kb"]; ok {
				value["kb"] = kb
			}
			for _, dependencyField := range []string{"dependencies", "optionalDependencies", "peerDependencies"} {
				if item, ok := archive.manifest[dependencyField]; ok {
					value[dependencyField] = item
				}
			}
			versionEntries[version] = value
			if latest == "" || version > latest {
				latest = version
			}
		}
		writer.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{"name": name, "dist-tags": map[string]string{"latest": latest}, "versions": versionEntries})
	}))
	return registry
}

func (registry *journeyRegistry) archiveURL(archive *journeyArchive) string {
	return registry.server.URL + "/" + url.PathEscape(archive.name) + "/-/" + archive.filename
}

func readJourneyArchive(filename string) (*journeyArchive, error) {
	data, err := os.ReadFile(filename)
	if err != nil {
		return nil, err
	}
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	reader := tar.NewReader(gz)
	var manifest map[string]any
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if header.Name == "package/package.json" {
			if err := json.NewDecoder(reader).Decode(&manifest); err != nil {
				return nil, err
			}
			break
		}
	}
	name, _ := manifest["name"].(string)
	version, _ := manifest["version"].(string)
	if name == "" || version == "" {
		return nil, fmt.Errorf("%s has no package identity", filename)
	}
	sha := sha256.Sum256(data)
	sri := sha512.Sum512(data)
	return &journeyArchive{name: name, version: version, filename: filepath.Base(filename), sha256: hex.EncodeToString(sha[:]), integrity: "sha512-" + base64.StdEncoding.EncodeToString(sri[:]), bytes: data, manifest: manifest}, nil
}

func copyJourneyFile(source, target string) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	return os.WriteFile(target, data, 0o600)
}

func requiredJourneyEnv(t *testing.T, name string) string {
	t.Helper()
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		t.Skipf("%s is set only by reusable installer Journey candidate preparation", name)
	}
	return value
}
