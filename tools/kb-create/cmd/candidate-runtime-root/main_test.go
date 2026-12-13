package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"
)

func TestRenderFailureWritesDiagnosticAndSelectsFailureStatus(t *testing.T) {
	var stderr bytes.Buffer
	hint := "Correct the cause and rerun: " + invocationCommand()
	status := renderFailure(contracts.NewDiag(contracts.CodeApplyFailed, "Candidate install failed.", hint, errors.New("verified release index is required")), &stderr)
	if status.Code() == 0 {
		t.Fatal("expected a non-zero status")
	}
	if stderr.Len() == 0 {
		t.Fatal("expected a rendered diagnostic on stderr")
	}
	if !strings.Contains(stderr.String(), contracts.CodeApplyFailed) || !strings.Contains(stderr.String(), "verified release index is required") || !strings.Contains(stderr.String(), hint) {
		t.Fatalf("rendered diagnostic lacks code, cause or next step: %q", stderr.String())
	}
}

func TestRegistryReportsMetadataEncodingFailure(t *testing.T) {
	var output bytes.Buffer
	previousWriter := log.Writer()
	log.SetOutput(&output)
	t.Cleanup(func() { log.SetOutput(previousWriter) })

	registry := &packageRegistry{packages: map[string]map[string]candidatePackage{
		"@kb-labs/broken": {
			"1.0.0": {Manifest: map[string]any{"unsupported": make(chan int)}},
		},
	}}
	response := httptest.NewRecorder()
	request := httptest.NewRequest("GET", "/@kb-labs/broken", nil)
	registry.ServeHTTP(response, request)

	if response.Code != 500 {
		t.Fatalf("expected HTTP 500 for unencodable package metadata, got %d", response.Code)
	}
	if !strings.Contains(output.String(), "encode candidate package metadata") {
		t.Fatalf("expected encoding failure in server log, got %q", output.String())
	}
}

func TestCandidatePackageInstallerConsumesLoadedVerifiedCatalog(t *testing.T) {
	layout := versionroot.Layout{Root: t.TempDir()}
	stage := filepath.Join(layout.Root, "versions", "candidate")
	const registryURL = "http://127.0.0.1:49183"
	index, err := catalog.Seal(catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Compatibility: &catalog.CompatibilityMatrix{Schema: catalog.CompatibilitySchema, Labels: []catalog.CompatibilityLabel{
			{ID: "platform@2.0.0", Kind: "platform", ArtifactID: "platform", Version: "2.0.0", Requires: []catalog.CompatibilityRelation{{Label: "sdk@2.0.0"}}, Status: "prepared", ValidatedBy: []string{"candidate-runtime-root-test"}},
			{ID: "sdk@2.0.0", Kind: "sdk", ArtifactID: "sdk", Version: "2.0.0", Status: "prepared", ValidatedBy: []string{"candidate-runtime-root-test"}},
		}},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://example.test/platform.tgz", SHA256: "artifact",
			Host:     &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {}},
		}},
		SDKs: []catalog.Component{{ID: "sdk", Version: "2.0.0", Package: "@kb/sdk", Tarball: "https://example.test/sdk.tgz", SHA256: "sdk"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	contents, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, contents, 0o600); err != nil {
		t.Fatal(err)
	}
	source, err := catalog.LoadFile(indexPath)
	if err != nil {
		t.Fatal(err)
	}
	releaseCatalog, err := catalog.VerifyCatalog(source)
	if err != nil {
		t.Fatal(err)
	}
	installer, err := candidatePackageInstaller(layout, stage, registryURL, registryURL, releaseCatalog)
	if err != nil {
		t.Fatal(err)
	}
	if err := installer.Install(nil); err != nil {
		t.Fatalf("installer could not consume the verified candidate catalog: %v", err)
	}
}

func TestRunRoutesCandidateTransitivePackagesToTheirOwningRegistries(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	root := filepath.Join(t.TempDir(), "install")
	layout := versionroot.Layout{Root: root}
	if err := layout.PrepareInitialTarget(); err != nil {
		t.Fatalf("prepare isolated install root: %v", err)
	}
	_, pnpmScript, err := toolchain.PnpmExecutable()
	if err != nil {
		t.Fatalf("locate real pnpm for candidate seam: %v", err)
	}
	managerRoot := filepath.Join(layout.PackageManagerStateDir(), "corepack", "v1", "pnpm", toolchain.SupportedPnpm)
	if err := os.CopyFS(managerRoot, os.DirFS(filepath.Dir(filepath.Dir(pnpmScript)))); err != nil {
		t.Fatalf("seed the real pnpm package-manager cache: %v", err)
	}
	thirdTarball := candidateTestPackage(t, "third-party-fixture", "1.0.0", nil)
	thirdTarballDigest := sha512.Sum512(thirdTarball)
	thirdTarballIntegrity := "sha512-" + base64.StdEncoding.EncodeToString(thirdTarballDigest[:])
	thirdRegistry := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/third-party-fixture":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name": "third-party-fixture", "dist-tags": map[string]string{"latest": "1.0.0"},
				"time": map[string]string{"1.0.0": "2020-01-01T00:00:00.000Z"},
				"versions": map[string]any{"1.0.0": map[string]any{
					"name": "third-party-fixture", "version": "1.0.0",
					"dist": map[string]string{"tarball": "http://" + r.Host + "/fixture.tgz", "integrity": thirdTarballIntegrity},
				}},
			})
		case "/fixture.tgz":
			_, _ = w.Write(thirdTarball)
		default:
			http.NotFound(w, r)
		}
	}))
	defer thirdRegistry.Close()

	candidatePackages := t.TempDir()
	platformTarball := candidateTestPackage(t, "@kb/platform", "2.0.0", map[string]string{
		"@kb-labs/cli-commands":    "2.0.0",
		"@kb-labs/platform-helper": "2.0.1",
	})
	sdkTarball := candidateTestPackage(t, "@kb/sdk", "2.0.0", nil)
	commandsTarball := candidateTestPackage(t, "@kb-labs/cli-commands", "2.0.0", map[string]string{"third-party-fixture": "1.0.0"})
	helperTarball := candidateTestPackage(t, "@kb-labs/platform-helper", "2.0.1", nil)
	for name, data := range map[string][]byte{
		"platform.tgz": platformTarball, "sdk.tgz": sdkTarball, "cli-commands.tgz": commandsTarball, "platform-helper.tgz": helperTarball,
	} {
		if err := os.WriteFile(filepath.Join(candidatePackages, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	platformHash, sdkHash := fmt.Sprintf("%x", sha256.Sum256(platformTarball)), fmt.Sprintf("%x", sha256.Sum256(sdkTarball))
	helperHash := fmt.Sprintf("%x", sha256.Sum256(helperTarball))
	helperDigest := sha512.Sum512(helperTarball)
	helperSRI := "sha512-" + base64.StdEncoding.EncodeToString(helperDigest[:])
	adapterTarball := candidateTestPackage(t, "@kb-labs/adapters-fixture", "2.0.0", map[string]string{"@kb-labs/platform-helper": "2.0.1"})
	adapterHash := fmt.Sprintf("%x", sha256.Sum256(adapterTarball))
	adapterDigest := sha512.Sum512(adapterTarball)
	adapterSRI := "sha512-" + base64.StdEncoding.EncodeToString(adapterDigest[:])
	packageProvenance, err := artifacts.SealPackageProvenance(candidatePackages, []artifacts.PackageManifestInput{
		{Package: "@kb/platform", Version: "2.0.0", Tarball: "platform.tgz"},
		{Package: "@kb/sdk", Version: "2.0.0", Tarball: "sdk.tgz"},
		{Package: "@kb-labs/platform-helper", Version: "2.0.1", Tarball: "platform-helper.tgz"},
	}, "candidate-runtime-root-test")
	if err != nil {
		t.Fatal(err)
	}
	provenanceByPackage := make(map[string]contracts.ArtifactProvenance, len(packageProvenance))
	for _, item := range packageProvenance {
		provenanceByPackage[item.Package] = contracts.ArtifactProvenance{
			SourceRevision: item.SourceRevision, Integrity: item.Integrity, DistSHA256: item.DistSHA256,
			ContentScope: item.ContentScope, PackageSHA256: item.PackageSHA256,
		}
	}
	index, err := catalog.Seal(catalog.Catalog{
		Provenance: []catalog.ArtifactProvenance{
			{Package: "@kb/platform", Version: "2.0.0", ArtifactProvenance: provenanceByPackage["@kb/platform"]},
			{Package: "@kb/sdk", Version: "2.0.0", ArtifactProvenance: provenanceByPackage["@kb/sdk"]},
			{Package: "@kb-labs/platform-helper", Version: "2.0.1", ArtifactProvenance: provenanceByPackage["@kb-labs/platform-helper"]},
		},
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.0.0"},
		Compatibility: &catalog.CompatibilityMatrix{Schema: catalog.CompatibilitySchema, Labels: []catalog.CompatibilityLabel{
			{ID: "platform@2.0.0", Kind: "platform", ArtifactID: "platform", Version: "2.0.0", Requires: []catalog.CompatibilityRelation{{Label: "sdk@2.0.0"}}, Status: "prepared", ValidatedBy: []string{"candidate-runtime-root-test"}},
			{ID: "sdk@2.0.0", Kind: "sdk", ArtifactID: "sdk", Version: "2.0.0", Status: "prepared", ValidatedBy: []string{"candidate-runtime-root-test"}},
		}},
		Platforms: []catalog.PlatformBundle{{
			ID: "platform", Version: "2.0.0", Package: "@kb/platform", Tarball: "https://publisher.invalid/platform.tgz", SHA256: platformHash,
			RuntimeArtifacts: []contracts.PlatformRuntimeArtifact{
				{Package: "@kb/platform", Version: "2.0.0", Tarball: "https://publisher.invalid/platform.tgz", SHA256: platformHash, Integrity: provenanceByPackage["@kb/platform"].Integrity},
				{Package: "@kb/sdk", Version: "2.0.0", Tarball: "https://publisher.invalid/sdk.tgz", SHA256: sdkHash, Integrity: provenanceByPackage["@kb/sdk"].Integrity},
				{Package: "@kb-labs/platform-helper", Version: "2.0.1", Tarball: "https://publisher.invalid/platform-helper.tgz", SHA256: helperHash, Integrity: provenanceByPackage["@kb-labs/platform-helper"].Integrity},
			},
			AdapterRefs: []catalog.AdapterRef{{ID: "fixture", Package: "@kb-labs/adapters-fixture", Version: "2.0.0", SHA256: adapterHash}},
			Host:        &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles: map[string]contracts.ServiceGraph{"default": {Services: []contracts.Service{
				{ID: "gateway", Command: "gateway"},
				{ID: "workflow", Command: "workflow"},
				{ID: "mcp-daemon", Command: "mcp-daemon"},
				{ID: "studio", Command: "studio"},
			}}},
			ServiceSelection: &catalog.ServiceSelectionMetadata{
				BaselineServices: []string{"gateway"},
				OptionalComponents: map[string][]string{
					"workflow": {"workflow"}, "mcp": {"mcp-daemon"}, "studio": {"studio"},
				},
			},
		}},
		SDKs: []catalog.Component{{ID: "sdk", Version: "2.0.0", Package: "@kb/sdk", Tarball: "https://publisher.invalid/sdk.tgz", SHA256: sdkHash}},
		Adapters: []catalog.Adapter{{
			Component:           catalog.Component{ID: "fixture", Version: "2.0.0", Package: "@kb-labs/adapters-fixture", Tarball: "https://publisher.invalid/adapters-fixture.tgz", SHA256: adapterHash},
			Provides:            []string{"fixture"},
			DefaultFor:          []string{"fixture"},
			RuntimeDependencies: []contracts.RuntimeDependency{{From: "@kb-labs/adapters-fixture", Package: "@kb-labs/platform-helper", Range: "2.0.1", Version: "2.0.1", SHA256: helperHash, Integrity: helperSRI, DependencyType: "dependency", Owner: "platform"}},
		}},
		MarketplaceDefaults: []contracts.MarketplacePackagePin{{ID: "fixture", Package: "@kb-labs/adapters-fixture", Version: "2.0.0", PlatformVersion: "2.0.0", SHA256: adapterHash, Integrity: adapterSRI, Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	indexData, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	if err := os.WriteFile(indexPath, indexData, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := run(indexPath, candidatePackages, root, thirdRegistry.URL); err != nil {
		var causes []string
		for cause := err; cause != nil; cause = errors.Unwrap(cause) {
			causes = append(causes, cause.Error())
		}
		t.Fatalf("candidate runtime-root install failed: %v; cause chain: %s", err, strings.Join(causes, " <- "))
	}
	stages, err := filepath.Glob(filepath.Join(root, "versions", ".stage-*"))
	if err != nil || len(stages) != 1 {
		t.Fatalf("candidate stage roots = %v, err=%v; want one isolated stage", stages, err)
	}
	stageReceipt, err := receipt.Read(stages[0])
	if err != nil {
		t.Fatalf("read candidate stage receipt: %v", err)
	}
	sealedPlan := stageReceipt.Plan
	sealedPlan.PlanHash = ""
	sealedBytes, err := json.Marshal(sealedPlan)
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%x", sha256.Sum256(sealedBytes)); stageReceipt.Plan.PlanHash != got {
		t.Fatalf("receipt plan hash %q does not match the sealed plan contents %q", stageReceipt.Plan.PlanHash, got)
	}
	for _, artifact := range append(append([]contracts.Artifact(nil), stageReceipt.Plan.Artifacts...), stageReceipt.Plan.PlatformRuntimeArtifacts...) {
		if strings.Contains(artifact.Tarball, "127.0.0.1") || strings.Contains(artifact.ResolvedURL, "127.0.0.1") || artifact.ResolvedFrom == "candidate-registry" {
			t.Fatalf("receipt contains temporary candidate registry metadata for %s: %#v", artifact.Package, artifact)
		}
	}
	if len(stageReceipt.Plan.PlatformRuntimeArtifacts) != 1 || stageReceipt.Plan.PlatformRuntimeArtifacts[0].Package != "@kb-labs/platform-helper" {
		t.Fatalf("stage receipt runtime closure = %#v", stageReceipt.Plan.PlatformRuntimeArtifacts)
	}
	if got := stageReceipt.Plan.PlatformRuntimeArtifacts[0].Tarball; got != "https://publisher.invalid/platform-helper.tgz" {
		t.Fatalf("receipt runtime tarball = %q, want original sealed URL", got)
	}
	cacheRoot, err := layout.SharedRuntimePath(".kb/v2/cache")
	if err != nil {
		t.Fatal(err)
	}
	archivePath := filepath.Join(cacheRoot, "packages", helperHash+".tgz")
	if _, err := os.Stat(archivePath); err != nil {
		t.Fatalf("candidate runtime archive was not materialized in sealed cache: %v", err)
	}
	workspace, err := os.ReadFile(filepath.Join(stages[0], "pnpm-workspace.yaml"))
	if err != nil || !strings.Contains(string(workspace), helperHash+".tgz") {
		t.Fatalf("candidate stage workspace does not pin the runtime archive %s: err=%v", helperHash, err)
	}
	lockfile, err := os.ReadFile(filepath.Join(stages[0], "pnpm-lock.yaml"))
	if err != nil || !strings.Contains(string(lockfile), "@kb-labs/platform-helper@file:") || !strings.Contains(string(lockfile), "version: 2.0.1") {
		t.Fatalf("candidate stage lock does not include the exact runtime archive for @kb-labs/platform-helper@2.0.1: err=%v", err)
	}
	npmrc, err := os.ReadFile(filepath.Join(stages[0], ".npmrc"))
	if err != nil {
		t.Fatalf("read candidate stage registry configuration: %v", err)
	}
	if strings.Contains(string(npmrc), "@kb-labs:registry=") {
		t.Fatalf("candidate stage persisted a scoped registry endpoint that can expire with its temporary artifact server: %s", npmrc)
	}
	if !strings.Contains(string(npmrc), "registry="+thirdRegistry.URL) {
		t.Fatalf("candidate stage does not retain the durable shared registry for later Marketplace installs: %s", npmrc)
	}
	postInstallTarball := candidateTestPackage(t, "@kb-labs/after-bootstrap", "1.0.0", nil)
	postInstallDigest := sha512.Sum512(postInstallTarball)
	postInstallIntegrity := "sha512-" + base64.StdEncoding.EncodeToString(postInstallDigest[:])
	postInstallPackages, err := readCandidatePackages(candidatePackages)
	if err != nil {
		t.Fatalf("read candidate packages for post-bootstrap install: %v", err)
	}
	postInstallRegistry := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/@kb-labs/after-bootstrap":
			_ = json.NewEncoder(writer).Encode(map[string]any{
				"name":      "@kb-labs/after-bootstrap",
				"dist-tags": map[string]string{"latest": "1.0.0"},
				"time":      map[string]string{"1.0.0": "2020-01-01T00:00:00.000Z"},
				"versions": map[string]any{"1.0.0": map[string]any{
					"name": "@kb-labs/after-bootstrap", "version": "1.0.0",
					"dist": map[string]string{"tarball": "http://" + request.Host + "/@kb-labs/after-bootstrap/-/after-bootstrap-1.0.0.tgz", "integrity": postInstallIntegrity},
				}},
			})
		case "/@kb-labs/after-bootstrap/-/after-bootstrap-1.0.0.tgz":
			_, _ = writer.Write(postInstallTarball)
		default:
			packageName, decodeErr := url.PathUnescape(strings.TrimPrefix(request.URL.EscapedPath(), "/"))
			if decodeErr == nil && len(postInstallPackages.packages[packageName]) > 0 {
				postInstallPackages.ServeHTTP(writer, request)
				return
			}
			upstreamRequest, requestErr := http.NewRequestWithContext(request.Context(), request.Method, thirdRegistry.URL+request.URL.RequestURI(), nil)
			if requestErr != nil {
				http.Error(writer, "could not proxy fixture package request", http.StatusBadGateway)
				return
			}
			upstreamResponse, doErr := http.DefaultClient.Do(upstreamRequest)
			if doErr != nil {
				http.Error(writer, "fixture package proxy failed", http.StatusBadGateway)
				return
			}
			defer upstreamResponse.Body.Close()
			for key, values := range upstreamResponse.Header {
				for _, value := range values {
					writer.Header().Add(key, value)
				}
			}
			writer.WriteHeader(upstreamResponse.StatusCode)
			_, _ = io.Copy(writer, upstreamResponse.Body)
		}
	}))
	defer postInstallRegistry.Close()
	corepackHome := filepath.Join(layout.PackageManagerStateDir(), "corepack")
	nodePath, pnpmScript, err := toolchain.PnpmExecutableAt(corepackHome)
	if err != nil {
		t.Fatalf("resolve pinned pnpm for post-bootstrap install: %v", err)
	}
	storeDir := contracts.PackageManagerPnpmStoreDirectory(layout.PackageManagerStateDir())
	postInstall := exec.Command(nodePath, pnpmScript,
		"add", "--dir", stages[0], "@kb-labs/after-bootstrap@1.0.0", "--registry="+postInstallRegistry.URL,
		"--store-dir="+storeDir, "--ignore-workspace-root-check")
	postInstall.Env = append(os.Environ(),
		"COREPACK_HOME="+corepackHome,
		"npm_config_store_dir="+storeDir,
		"PNPM_STORE_DIR="+storeDir,
		"npm_config_cache="+contracts.PackageManagerPnpmCacheDirectory(layout.PackageManagerStateDir()),
	)
	if output, err := postInstall.CombinedOutput(); err != nil {
		t.Fatalf("pnpm add after the temporary candidate registry has closed: %v\n%s", err, output)
	}
}

func candidateTestPackage(t *testing.T, name, version string, dependencies map[string]string) []byte {
	t.Helper()
	manifest, err := json.Marshal(map[string]any{"name": name, "version": version, "main": "dist/index.js", "dependencies": dependencies})
	if err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	compressed := gzip.NewWriter(&archive)
	writer := tar.NewWriter(compressed)
	if err := writer.WriteHeader(&tar.Header{Name: "package/package.json", Mode: 0o600, Size: int64(len(manifest))}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(manifest); err != nil {
		t.Fatal(err)
	}
	contents := []byte("module.exports = {}\n")
	if err := writer.WriteHeader(&tar.Header{Name: "package/dist/index.js", Mode: 0o600, Size: int64(len(contents))}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(contents); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	return archive.Bytes()
}

func TestCandidateArtifactResolvesAgainstRuntimeRootRegistry(t *testing.T) {
	producer := httptest.NewServer(nil)
	defer producer.Close()
	archive := filepath.Join(t.TempDir(), "adapter.tgz")
	if err := os.WriteFile(archive, []byte("candidate package bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	registry := &packageRegistry{packages: map[string]map[string]candidatePackage{
		"@kb-labs/adapters-openai": {"2.120.1": {Path: archive}},
	}}
	consumer := httptest.NewServer(registry)
	defer consumer.Close()

	item := contracts.Artifact{Package: "@kb-labs/adapters-openai", Version: "2.120.1", Tarball: producer.URL + "/@kb-labs/adapters-openai/-/adapters-openai-2.120.1.tgz"}
	got := candidateArtifactURL(consumer.URL, item)
	want := consumer.URL + "/artifact?package=%40kb-labs%2Fadapters-openai&version=2.120.1"
	if got != want {
		t.Fatalf("candidate artifact URL = %q, want %q", got, want)
	}
	response, err := http.Get(got)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || string(data) != "candidate package bytes" || producer.URL == consumer.URL {
		t.Fatalf("consumer status=%d body=%q producer=%s consumer=%s", response.StatusCode, data, producer.URL, consumer.URL)
	}
}
