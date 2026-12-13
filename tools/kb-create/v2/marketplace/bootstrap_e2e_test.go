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
	"runtime"
	"sort"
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
	initialPin := selectJourneyDefault(t, initialCatalog, registry)
	initialPin = localizeJourneyPin(initialPin, registry.server.URL)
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
	if _, err := bootstrap.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{initialPin}, nil, sealedInitial); err != nil {
		t.Fatalf("Go→Node bootstrap against prepared candidate: %v", err)
	}
	if _, err := layout.ActivateInitial(stage, initialVersion, initialReceipt.Plan.PlanHash); err != nil {
		t.Fatalf("commit prepared StageInitial: %v", err)
	}
	activeV1, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}
	preservedV1, err := marketplace.SnapshotPreservedEntries(activeV1)
	if err != nil {
		t.Fatalf("snapshot initial Marketplace lock: %v", err)
	}

	updateStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage healthy-host update: %v", err)
	}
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
	updatePin := findJourneyDefault(t, updatePlan.MarketplaceDefaults, initialPin.ID, registry)
	updatePin = localizeJourneyPin(updatePin, registry.server.URL)
	if err := installJourneyPlan(t, layout, updateStage, updatePlan, updateCatalog, initialCatalog, registry, sharedRegistryURL, updatePackages); err != nil {
		t.Fatalf("install exact healthy-host candidate artifacts: %v", err)
	}
	writeJourneyMarketplaceConfig(t, updateStage, registry.server.URL)
	sealedUpdate := bootstrapArtifacts(updatePlan.Artifacts)
	if _, err := bootstrap.Bootstrap(context.Background(), updateStage, []contracts.MarketplacePackagePin{updatePin}, preservedV1, sealedUpdate); err != nil {
		t.Fatalf("Go→Node bootstrap during candidate update: %v", err)
	}
	updateReceipt := initialReceipt
	updateReceipt.ID = "marketplace-lifecycle-healthy-host"
	updateReceipt.CreatedAt = time.Now().UTC()
	updateReceipt.Plan = updatePlan
	if err := receipt.Write(updateStage, updateReceipt); err != nil {
		t.Fatalf("write healthy-host update receipt: %v", err)
	}
	if _, err := layout.ActivateUpdate(updateStage, updatePlan.ServiceGraph.PlatformVersion, updatePlan.PlanHash, activeV1, versionroot.UpdateMetadata{SnapshotID: "marketplace-lifecycle-update"}); err != nil {
		t.Fatalf("activate prepared healthy-host update: %v", err)
	}
	activeV2, err := layout.Active()
	if err != nil {
		t.Fatal(err)
	}

	rollbackStage, err := layout.Stage()
	if err != nil {
		t.Fatalf("stage offline rollback: %v", err)
	}
	rollbackPlan := initialReceipt.Plan
	rollbackPlan.Request.PlatformRoot = rollbackStage
	if err := installJourneyPlan(t, layout, rollbackStage, rollbackPlan, initialCatalog, catalog.Catalog{}, registry, sharedRegistryURL, packagesDir); err != nil {
		t.Fatalf("restore exact initial candidate artifacts for rollback: %v", err)
	}
	if err := copyJourneyFile(filepath.Join(activeV1, ".kb", "marketplace.lock"), filepath.Join(rollbackStage, ".kb", "marketplace.lock")); err != nil {
		t.Fatalf("restore target Marketplace lock: %v", err)
	}
	rollbackReceipt := initialReceipt
	rollbackReceipt.Plan.Request.PlatformRoot = rollbackStage
	if err := receipt.Write(rollbackStage, rollbackReceipt); err != nil {
		t.Fatalf("write rollback target receipt: %v", err)
	}
	registry.server.Close()
	bootstrap.Offline = true
	if _, err := bootstrap.Bootstrap(context.Background(), rollbackStage, []contracts.MarketplacePackagePin{initialPin}, preservedV1, sealedInitial); err != nil {
		t.Fatalf("Go→Node offline rollback bootstrap with registry stopped: %v", err)
	}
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
	lockBytes, err := os.ReadFile(filepath.Join(finalRoot, ".kb", "marketplace.lock"))
	if err != nil {
		t.Fatal(err)
	}
	var finalLock marketplace.Lock
	if err := json.Unmarshal(lockBytes, &finalLock); err != nil {
		t.Fatalf("decode final Marketplace lock: %v", err)
	}
	if got := finalLock.Adapters[initialPin.ID]; got.Version != initialPin.Version || got.ArtifactSHA256 != initialPin.SHA256 || got.ManagedBy != "release-default" {
		t.Fatalf("offline rollback restored Marketplace entry=%#v, want exact candidate pin %s@%s", got, initialPin.Package, initialPin.Version)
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
	return installer.Install(plan.Artifacts)
}

func selectJourneyDefault(t *testing.T, releaseIndex catalog.Catalog, registry *journeyRegistry) contracts.MarketplacePackagePin {
	t.Helper()
	pins := append([]contracts.MarketplacePackagePin(nil), releaseIndex.MarketplaceDefaults...)
	sort.Slice(pins, func(i, j int) bool { return pins[i].ID < pins[j].ID })
	if len(pins) == 0 {
		t.Fatal("prepared candidate index has no Marketplace defaults")
	}
	return pins[0]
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

func findJourneyDefault(t *testing.T, pins []contracts.MarketplacePackagePin, id string, registry *journeyRegistry) contracts.MarketplacePackagePin {
	t.Helper()
	for _, pin := range pins {
		if pin.ID == id {
			archive := registry.packages[pin.Package][pin.Version]
			if archive == nil {
				t.Fatalf("update default %s@%s has no prepared package tarball", pin.Package, pin.Version)
			}
			assertJourneyPinBytes(t, pin, archive, registry)
			return pin
		}
	}
	t.Fatalf("healthy-host candidate does not carry Marketplace default %s", id)
	return contracts.MarketplacePackagePin{}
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
	for index := range pin.RuntimeDependencies {
		if pin.RuntimeDependencies[index].Owner == "marketplace" && pin.RuntimeDependencies[index].Source != nil {
			pin.RuntimeDependencies[index].Source.URL = sourceURL
		}
	}
	return pin
}

func bootstrapArtifacts(artifacts []contracts.Artifact) []contracts.Artifact {
	result := make([]contracts.Artifact, 0, len(artifacts))
	for _, artifact := range artifacts {
		if artifact.Package != "" && artifact.SHA256 != "" && artifact.Kind != "binary" {
			result = append(result, artifact)
		}
	}
	return result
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
