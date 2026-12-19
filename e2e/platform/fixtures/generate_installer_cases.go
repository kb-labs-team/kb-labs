// Generate the small, sealed release indexes used by the installer journeys.
// From tools/kb-create/v2 run:
//
//	go run ../../../e2e/platform/fixtures/generate_installer_cases.go
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"github.com/kb-labs/create/v2/artifacts"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

const fixtureVersion = "3.2.0"

func label(id, kind, artifact, version string, requires ...string) catalog.CompatibilityLabel {
	value := catalog.CompatibilityLabel{ID: id, Kind: kind, ArtifactID: artifact, Version: version, Status: "prepared", ValidatedBy: []string{"installer-journey-fixture"}}
	for _, relation := range requires {
		value.Requires = append(value.Requires, catalog.CompatibilityRelation{Label: relation, Constraint: ">=3.0.0 <4.0.0"})
	}
	return value
}

func fixtureCatalog(hasRunnerBinary bool, runnerOS, runnerArch string) catalog.Catalog {
	platform := catalog.PlatformBundle{
		ID: "platform", Version: fixtureVersion, Package: "@kb/fixture-platform",
		Tarball: "https://example.test/fixture-platform.tgz", SHA256: "fixture-platform-sha256",
		SDKRange: ">=3.0.0 <4.0.0", Host: &contracts.HostSpec{Command: "node_modules/.bin/kb-host", HealthURL: "http://127.0.0.1:4000/health"},
		Profiles: map[string]contracts.ServiceGraph{"default": {
			PlatformVersion: fixtureVersion,
			Services: []contracts.Service{
				{ID: "gateway", Port: 4000, Required: true},
				{ID: "marketplace", Required: true},
				{ID: "marketplace-registry", Required: true},
				{ID: "rest", Required: true},
				{ID: "state-daemon", Required: true},
				{ID: "workflow", Required: true},
				{ID: "mcp-daemon", Required: true},
				{ID: "studio", Required: true},
			},
		}},
		ServiceSelection: &catalog.ServiceSelectionMetadata{
			BaselineServices: []string{"gateway", "marketplace", "marketplace-registry", "rest", "state-daemon"},
			OptionalComponents: map[string][]string{
				"mcp":      {"mcp-daemon"},
				"studio":   {"studio"},
				"workflow": {"workflow"},
			},
		},
		Config: []catalog.ConfigRequirement{{
			ID:      "platform.adapterOptions",
			Path:    "/platform/adapterOptions",
			Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4000"}}}}`,
		}},
		AdapterRefs: []catalog.AdapterRef{{ID: "fixture-adapter", Package: "@kb/fixture-adapter", Version: "1.0.0", SHA256: "fixture-adapter"}},
	}
	if hasRunnerBinary {
		platform.Binaries = []catalog.Binary{{ID: "kb-create", OS: runnerOS, Arch: runnerArch, URL: fmt.Sprintf("https://example.test/v%s/kb-create", fixtureVersion), SHA256: "fixture-binary-sha256", Filename: "kb-create"}}
	} else {
		foreignOS := "linux"
		if runnerOS == "linux" {
			foreignOS = "darwin"
		}
		platform.Binaries = []catalog.Binary{{ID: "kb-create", OS: foreignOS, Arch: runnerArch, URL: fmt.Sprintf("https://example.test/v%s/kb-create", fixtureVersion), SHA256: "fixture-binary-sha256", Filename: "kb-create"}}
	}
	labels := []catalog.CompatibilityLabel{
		label("platform@3.2.0", "platform", "platform", "3.2.0", "sdk@3.0.0"),
		label("sdk@3.0.0", "sdk", "sdk", "3.0.0"), label("sdk@3.2.0", "sdk", "sdk", "3.2.0"), label("sdk@4.0.0", "sdk", "sdk", "4.0.0"),
	}
	binary := platform.Binaries[0]
	labels = append(labels, catalog.CompatibilityLabel{
		ID: fmt.Sprintf("binary:kb-create@3.2.0:%s/%s", binary.OS, binary.Arch), Kind: "binary", ArtifactID: "kb-create", Version: fixtureVersion,
		Requires: []catalog.CompatibilityRelation{{Label: "platform@3.2.0"}, {Label: "sdk@3.0.0"}, {Label: "sdk@3.2.0"}}, Status: "prepared", ValidatedBy: []string{"installer-journey-fixture"},
	})
	return catalog.Catalog{
		Channels:      map[contracts.Channel]string{contracts.ChannelStable: fixtureVersion},
		Compatibility: &catalog.CompatibilityMatrix{Schema: catalog.CompatibilitySchema, Labels: labels},
		Platforms:     []catalog.PlatformBundle{platform},
		SDKs: []catalog.Component{
			{ID: "sdk", Version: "3.0.0", Package: "@kb/fixture-sdk", Tarball: "https://example.test/fixture-sdk-3.0.0.tgz", SHA256: "fixture-sdk-3.0.0"},
			{ID: "sdk", Version: "3.2.0", Package: "@kb/fixture-sdk", Tarball: "https://example.test/fixture-sdk-3.2.0.tgz", SHA256: "fixture-sdk-3.2.0"},
			{ID: "sdk", Version: "4.0.0", Package: "@kb/fixture-sdk", Tarball: "https://example.test/fixture-sdk-4.0.0.tgz", SHA256: "fixture-sdk-4.0.0"},
		},
		Plugins: []catalog.Component{
			{ID: "fixture-plugin", Version: "1.0.0", Package: "@kb/fixture-plugin", Tarball: "https://example.test/fixture-plugin-1.0.0.tgz", SHA256: "fixture-plugin", PlatformRange: "<3.2.0"},
			{ID: "fixture-compat", Version: "1.0.0", Package: "@kb/fixture-compat", Tarball: "https://example.test/fixture-compat-1.0.0.tgz", SHA256: "fixture-compat", PlatformRange: "<3.2.0"},
			{ID: "fixture-sdk-incompat", Version: "1.0.0", Package: "@kb/fixture-sdk-incompat", Tarball: "https://example.test/fixture-sdk-incompat-1.0.0.tgz", SHA256: "fixture-sdk-incompat", PlatformRange: ">=3.0.0", SDKRange: "<3.0.0"},
		},
		Adapters: []catalog.Adapter{{Component: catalog.Component{ID: "fixture-adapter", Version: "1.0.0", Package: "@kb/fixture-adapter", Tarball: "https://example.test/fixture-adapter-1.0.0.tgz", SHA256: "fixture-adapter", PlatformRange: "<3.2.0"}, Provides: []string{"fixtureCapability"}}},
	}
}

func main() {
	outDir := filepath.Join("..", "..", "..", "e2e", "platform", "fixtures", "installer-cases")
	if len(os.Args) == 2 {
		outDir = os.Args[1]
	}
	if err := os.MkdirAll(outDir, 0o750); err != nil {
		fatal(err)
	}
	for _, target := range []struct{ os, arch string }{{"linux", "amd64"}, {"linux", "arm64"}, {"darwin", "amd64"}, {"darwin", "arm64"}} {
		for name, hasRunnerBinary := range map[string]bool{"compatibility-matrix": true, "missing-host-binary": false} {
			filename := fmt.Sprintf("%s-%s-%s.json", name, target.os, target.arch)
			withProvenance, err := sealProvenance(fixtureCatalog(hasRunnerBinary, target.os, target.arch))
			if err != nil {
				fatal(fmt.Errorf("seal provenance %s: %w", filename, err))
			}
			sealed, err := catalog.Seal(withProvenance)
			if err != nil {
				fatal(fmt.Errorf("seal %s: %w", filename, err))
			}
			data, err := json.MarshalIndent(sealed, "", "  ")
			if err != nil {
				fatal(err)
			}
			if err := os.WriteFile(filepath.Join(outDir, filename), append(data, '\n'), 0o600); err != nil {
				fatal(err)
			}
		}
	}
}

func sealProvenance(source catalog.Catalog) (catalog.Catalog, error) {
	packages := make(map[string]artifacts.PackageManifestInput)
	add := func(name, version string) {
		if name == "" || version == "" {
			return
		}
		packages[name+"@"+version] = artifacts.PackageManifestInput{Package: name, Version: version}
	}
	for _, platform := range source.Platforms {
		add(platform.Package, platform.Version)
		for _, member := range platform.Members {
			add(member.Package, member.Version)
		}
	}
	for _, component := range append(append([]catalog.Component(nil), source.SDKs...), source.Plugins...) {
		add(component.Package, component.Version)
	}
	for _, adapter := range source.Adapters {
		add(adapter.Package, adapter.Version)
	}
	for _, existing := range source.Provenance {
		delete(packages, existing.Package+"@"+existing.Version)
	}
	if len(packages) == 0 {
		return source, nil
	}
	root, err := os.MkdirTemp("", "kb-create-installer-fixture-")
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("create fixture package directory: %w", err)
	}
	defer os.RemoveAll(root)
	keys := make([]string, 0, len(packages))
	for key := range packages {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	inputs := make([]artifacts.PackageManifestInput, 0, len(keys))
	archiveByIdentity := make(map[string][]byte, len(keys))
	for index, key := range keys {
		input := packages[key]
		input.Tarball = fmt.Sprintf("package-%d.tgz", index)
		archive := packageTarball(input.Package, input.Version)
		if err := os.WriteFile(filepath.Join(root, input.Tarball), archive, 0o600); err != nil {
			return catalog.Catalog{}, fmt.Errorf("write fixture package %s: %w", key, err)
		}
		archiveByIdentity[key] = archive
		inputs = append(inputs, input)
	}
	sealed, err := artifacts.SealPackageProvenance(root, inputs, "installer-journey-fixture")
	if err != nil {
		return catalog.Catalog{}, fmt.Errorf("derive fixture provenance: %w", err)
	}
	for _, item := range sealed {
		archiveDigest := sha256.Sum256(archiveByIdentity[item.Package+"@"+item.Version])
		setPackageSHA256(&source, item.Package, item.Version, hex.EncodeToString(archiveDigest[:]))
		source.Provenance = append(source.Provenance, catalog.ArtifactProvenance{
			Package: item.Package, Version: item.Version,
			ArtifactProvenance: contracts.ArtifactProvenance{
				SourceRevision: item.SourceRevision,
				Integrity:      item.Integrity,
				DistSHA256:     item.DistSHA256,
				ContentScope:   item.ContentScope,
				PackageSHA256:  item.PackageSHA256,
			},
		})
	}
	return source, nil
}

func setPackageSHA256(source *catalog.Catalog, name, version, digest string) {
	set := func(component *catalog.Component) {
		if component.Package == name && component.Version == version {
			component.SHA256 = digest
		}
	}
	for index := range source.Platforms {
		platform := &source.Platforms[index]
		if platform.Package == name && platform.Version == version {
			platform.SHA256 = digest
		}
		for memberIndex := range platform.Members {
			set(&platform.Members[memberIndex])
		}
		for refIndex := range platform.AdapterRefs {
			ref := &platform.AdapterRefs[refIndex]
			if ref.Package == name && ref.Version == version {
				ref.SHA256 = digest
			}
		}
	}
	for index := range source.SDKs {
		set(&source.SDKs[index])
	}
	for index := range source.Plugins {
		set(&source.Plugins[index])
	}
	for index := range source.Adapters {
		set(&source.Adapters[index].Component)
	}
}

func packageTarball(name, version string) []byte {
	manifest, err := json.Marshal(map[string]string{"name": name, "version": version})
	if err != nil {
		fatal(err)
	}
	entries := map[string][]byte{
		"package/package.json":  manifest,
		"package/dist/index.js": []byte("// sealed package fixture\\n"),
		"package/dist/bin.js":   []byte("export {};\n"),
	}
	paths := make([]string, 0, len(entries))
	for path := range entries {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	var data bytes.Buffer
	compressed := gzip.NewWriter(&data)
	archive := tar.NewWriter(compressed)
	for _, path := range paths {
		contents := entries[path]
		if err := archive.WriteHeader(&tar.Header{Name: path, Mode: 0o644, Size: int64(len(contents))}); err != nil {
			fatal(err)
		}
		if _, err := archive.Write(contents); err != nil {
			fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		fatal(err)
	}
	if err := compressed.Close(); err != nil {
		fatal(err)
	}
	return data.Bytes()
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}
