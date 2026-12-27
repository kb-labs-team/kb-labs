package v2cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/internal/testfixtures"
	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/runtime"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/spf13/cobra"
)

type initialOrderBootstrap struct{ called bool }

func (b *initialOrderBootstrap) Bootstrap(_ context.Context, root string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
	b.called = true
	lock := marketplace.Lock{Schema: marketplace.Schema, Plugins: map[string]marketplace.Item{}, Adapters: map[string]marketplace.Item{}}
	var records []contracts.MarketplaceInstallRecord
	for _, pin := range pins {
		lock.Adapters[pin.ID] = marketplace.Item{Version: pin.Version, Package: pin.Package, Integrity: pin.Integrity, Source: "marketplace", MarketplaceSource: pin.Source.Kind, MarketplaceSourceURL: pin.Source.URL, ArtifactSHA256: pin.SHA256, SignatureStatus: "unsigned", ManagedBy: "release-default", Enabled: true, ResolvedPath: "node_modules/" + pin.Package}
		records = append(records, contracts.MarketplaceInstallRecord{ID: pin.ID, Package: pin.Package, Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity, Source: pin.Source.Kind, SourceURL: pin.Source.URL, PrimaryKind: "adapter", SignatureStatus: "unsigned"})
	}
	data, err := json.Marshal(lock)
	if err != nil {
		return nil, err
	}
	if err = os.WriteFile(filepath.Join(root, ".kb", "marketplace.lock"), data, 0600); err != nil {
		return nil, err
	}
	return records, nil
}

type initialOrderHost struct {
	t         *testing.T
	root      string
	pin       contracts.MarketplacePackagePin
	bootstrap *initialOrderBootstrap
	started   bool
}

func (h *initialOrderHost) Start(_ context.Context, _ contracts.HostSpec) (func() error, error) {
	h.started = true
	if !h.bootstrap.called {
		h.t.Fatal("host started before Marketplace bootstrap")
	}
	layout, err := versionroot.New(h.root)
	if err != nil {
		h.t.Fatal(err)
	}
	root, err := layout.Active()
	if err != nil {
		h.t.Fatal(err)
	}
	installed, err := receipt.Read(root)
	if err != nil {
		h.t.Fatalf("receipt at host start: %v", err)
	}
	if installed.ID == "" || installed.InstallationID == "" || installed.Plan.Request.PlatformRoot != h.root || installed.Verification.ConfigSHA256 == "" || len(installed.Plan.MarketplaceDefaults) != 1 || !reflect.DeepEqual(installed.Plan.MarketplaceDefaults[0], h.pin) || len(installed.MarketplaceInstalls) != 1 || !reflect.DeepEqual(installed.MarketplaceInstalls[0], contracts.MarketplaceInstallRecord{
		ID: h.pin.ID, Package: h.pin.Package, Spec: h.pin.Package + "@" + h.pin.Version, Version: h.pin.Version, SHA256: h.pin.SHA256, Integrity: h.pin.Integrity, PrimaryKind: "adapter", Source: h.pin.Source.Kind, SourceURL: h.pin.Source.URL, SignatureStatus: "unsigned",
	}) {
		h.t.Fatalf("receipt at host start does not match sealed default: %#v", installed)
	}
	data, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil {
		h.t.Fatal(err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(data, &lock); err != nil {
		h.t.Fatal(err)
	}
	item, ok := lock.Adapters[h.pin.ID]
	if !ok || lock.Schema != marketplace.Schema || item.Source != "marketplace" || item.SignatureStatus != "unsigned" || item.ResolvedPath != "node_modules/"+h.pin.Package || item.Package != h.pin.Package || item.Version != h.pin.Version || item.Integrity != h.pin.Integrity || item.ArtifactSHA256 != h.pin.SHA256 || item.MarketplaceSource != h.pin.Source.Kind || item.MarketplaceSourceURL != h.pin.Source.URL || !item.Enabled || item.ManagedBy != "release-default" {
		h.t.Fatalf("lock at host start does not match sealed default: %#v", lock)
	}
	return func() error { return nil }, nil
}

// case: S-375.8
func TestInitialInstallPublishesVerifiedReceiptAndExactLockBeforeHostStart(t *testing.T) {
	// Match the installer's canonical root even when TMPDIR is a symlink.
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("KB_HOME", filepath.Join(home, ".kb"))
	root := filepath.Join(home, "platform")
	source := testReleaseCatalog(t, "2.0.0")
	archive := testfixtures.PackageTarball("@kb-labs/adapters-fs", "2.0.0", nil)
	digest := sha256.Sum256(archive)
	integrity := sha512.Sum512(archive)
	pin := contracts.MarketplacePackagePin{ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", PlatformVersion: "2.0.0", SHA256: hex.EncodeToString(digest[:]), Integrity: "sha512-" + base64.StdEncoding.EncodeToString(integrity[:]), Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}
	source.Adapters = []catalog.Adapter{{Component: catalog.Component{ID: pin.ID, Package: pin.Package, Version: pin.Version, Tarball: "https://example.test/fs.tgz", SHA256: pin.SHA256}, Provides: []string{"storage"}, DefaultFor: []string{"storage"}}}
	source.Platforms[0].AdapterRefs = []catalog.AdapterRef{{ID: pin.ID, Package: pin.Package, Version: pin.Version, SHA256: pin.SHA256}}
	source.MarketplaceDefaults = []contracts.MarketplacePackagePin{pin}
	source.Platforms[0].Host = &contracts.HostSpec{Command: "test-host", HealthURL: "http://127.0.0.1:4000/health", ReadyTimeoutSeconds: 10, StopGraceSeconds: 5}
	source.Platforms[0].Config = []catalog.ConfigRequirement{
		{ID: "gateway.access.mode", Path: "/gateway/access/mode", Default: `"local"`},
		{ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{"gateway":{"url":"http://127.0.0.1:4000"}}}}`},
	}
	release, err := sealTestCatalog(t, source)
	if err != nil {
		t.Fatal(err)
	}
	index := filepath.Join(home, "index.json")
	data, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}
	writeSignedTestIndex(t, index, data)
	verified, err := catalog.VerifyCatalog(release)
	if err != nil {
		t.Fatal(err)
	}
	bootstrap := &initialOrderBootstrap{}
	starter := &initialOrderHost{t: t, root: root, pin: pin, bootstrap: bootstrap}
	launcher := filepath.Join(home, "bin", "kb-create")
	if err := os.MkdirAll(filepath.Dir(launcher), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(launcher, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	factory := func(cmd *cobra.Command) commandDependencies {
		return commandDependencies{Command: cmd, NodeCheck: func() error { return nil }, Executable: launcher,
			Runtime: &runtime.Dependencies{Artifacts: installArtifacts{root: root, release: verified, runner: systemPnpmRunner{}}, Host: starter, MarketplaceBootstrap: bootstrap}}
	}
	var stdout, stderr bytes.Buffer
	code := clikitcommand.Execute(newRootCommandWithDependencyFactory(factory), []string{"install", "--json", "--index", index, "--platform-root", root, "--service-profile", "default"}, &stdout, &stderr)
	if code.Code() != 0 || !starter.started {
		t.Fatalf("initial install exit %d, started %v: %s %s", code.Code(), starter.started, stdout.String(), stderr.String())
	}
	// The stream must report the completed render before the first host start.
	rendered, started := -1, -1
	for i, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		var event struct {
			Data struct {
				Phase string `json:"phase"`
				State string `json:"state"`
			} `json:"data"`
		}
		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatal(err)
		}
		if event.Data.Phase == "Render config" && event.Data.State == "completed" {
			rendered = i
		}
		if event.Data.Phase == "Start host" && event.Data.State == "started" && started < 0 {
			started = i
		}
	}
	if rendered < 0 || started <= rendered {
		t.Fatalf("render/start ordering missing: %s", stdout.String())
	}

}
