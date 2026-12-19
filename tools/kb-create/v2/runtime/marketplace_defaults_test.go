package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/marketplace"
	receiptpkg "github.com/kb-labs/create/v2/receipt"
)

type marketplaceBootstrapFunc func(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error)

func (fn marketplaceBootstrapFunc) Bootstrap(ctx context.Context, root string, pins []contracts.MarketplacePackagePin, preserved []marketplace.PreservedEntry, sealed, runtime []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
	return fn(ctx, root, pins, preserved, sealed, runtime)
}

type orderedArtifactInstaller struct{ events *[]string }

func (installer orderedArtifactInstaller) Prepare(items []contracts.Artifact) (contracts.PreparedArtifacts, error) {
	return preparedWithEvent{install: func() error {
		*installer.events = append(*installer.events, "artifacts")
		return nil
	}}, nil
}
func (installer orderedArtifactInstaller) Install(items []contracts.Artifact) error {
	*installer.events = append(*installer.events, "artifacts")
	return nil
}
func (installer orderedArtifactInstaller) Restore(contracts.ResolvedInstallPlan, contracts.ResolvedInstallPlan) error {
	*installer.events = append(*installer.events, "restore")
	return nil
}
func (installer orderedArtifactInstaller) Uninstall([]contracts.Artifact) error { return nil }

type preparedWithEvent struct{ install func() error }

func (prepared preparedWithEvent) Install(func(string, bool) error) error { return prepared.install() }
func (prepared preparedWithEvent) Close() error                           { return nil }

func TestApplyBootstrapsPinnedMarketplaceDefaultsBeforeHostStart(t *testing.T) {
	root := t.TempDir()
	events := []string{}
	plan := planIn(root, "marketplace-defaults")
	plan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "adapter-sha256", Integrity: "sha512-package",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}
	plan.Host = testHost()
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, gotRoot string, pins []contracts.MarketplacePackagePin, preserved []marketplace.PreservedEntry, sealed, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		if len(preserved) != 0 {
			t.Fatalf("unexpected preserved entries: %#v", preserved)
		}
		events = append(events, "marketplace")
		if gotRoot != root || len(pins) != 1 || pins[0].Package != "@kb-labs/adapters-fs" {
			t.Fatalf("bootstrap root/pins = %q / %#v", gotRoot, pins)
		}
		if len(sealed) != 1 || sealed[0].Package != "@kb/platform" {
			t.Fatalf("sealed platform expectations = %#v", sealed)
		}
		return []contracts.MarketplaceInstallRecord{{
			ID: "fs", Package: "@kb-labs/adapters-fs", Spec: "@kb-labs/adapters-fs@2.0.0", Version: "2.0.0",
			PrimaryKind: "adapter", Source: "npm", SourceURL: "https://registry.npmjs.org", Integrity: "sha512-package", SHA256: "adapter-sha256", SignatureStatus: "unsigned",
		}}, nil
	})
	host := &fakeHostStart{onStart: func() { events = append(events, "host") }}
	installed, err := Apply(context.Background(), plan, Dependencies{
		Artifacts: orderedArtifactInstaller{events: &events}, Host: host, MarketplaceBootstrap: bootstrap,
		Clock: fixedClock{Time: time.Unix(1, 0)},
	})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if len(events) != 3 || events[0] != "artifacts" || events[1] != "marketplace" || events[2] != "host" {
		t.Fatalf("lifecycle order = %#v", events)
	}
	if len(installed.MarketplaceInstalls) != 1 || installed.MarketplaceInstalls[0].Integrity != "sha512-package" {
		t.Fatalf("Marketplace receipt provenance = %#v", installed.MarketplaceInstalls)
	}
	for _, artifact := range installed.Plan.Artifacts {
		if artifact.Package == "@kb-labs/adapters-fs" {
			t.Fatalf("Marketplace adapter root entered platform receipt artifacts: %#v", artifact)
		}
	}
}

func TestMarketplaceBootstrapResultsAreMatchedByIdentityAcrossMixedOwnership(t *testing.T) {
	root := t.TempDir()
	first := contracts.MarketplacePackagePin{ID: "default-fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: strings.Repeat("a", 64), Integrity: "sha512-first", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}
	second := contracts.MarketplacePackagePin{ID: "default-http", Package: "@kb-labs/adapters-http", Version: "2.0.0", SHA256: strings.Repeat("b", 64), Integrity: "sha512-second", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}
	plan := planIn(root, "mixed-marketplace-ownership")
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{first, second}
	bootstrap := marketplaceBootstrapFunc(func(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		// TS returns newly installed/replaced rows followed by preserved rows;
		// the result order is not the plan's ordering contract.
		return []contracts.MarketplaceInstallRecord{
			{ID: second.ID, Package: second.Package, Version: second.Version, SHA256: second.SHA256, Integrity: second.Integrity, Source: second.Source.Kind, SourceURL: second.Source.URL, PrimaryKind: "adapter", SignatureStatus: "unsigned"},
			{ID: first.ID, Package: first.Package, Version: first.Version, SHA256: first.SHA256, Integrity: first.Integrity, Source: first.Source.Kind, SourceURL: first.Source.URL, PrimaryKind: "adapter", SignatureStatus: "unsigned"},
		}, nil
	})
	if _, err := bootstrapMarketplaceDefaults(context.Background(), plan, bootstrap, nil); err != nil {
		t.Fatalf("bootstrapMarketplaceDefaults rejected valid mixed-ownership results: %v", err)
	}
}

// case: S-375.3
func TestApplyMarketplaceBootstrapFailurePreventsHostAndReceiptActivation(t *testing.T) {
	root := t.TempDir()
	events := []string{}
	plan := planIn(root, "missing-marketplace-default")
	plan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{{ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "expected", Integrity: "sha512-expected", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}}
	host := &fakeHostStart{onStart: func() { events = append(events, "host") }}
	wantFailure := errors.New("Marketplace package failed sealed digest verification")
	_, err := Apply(context.Background(), plan, Dependencies{
		Artifacts: orderedArtifactInstaller{events: &events}, Host: host,
		MarketplaceBootstrap: marketplaceBootstrapFunc(func(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
			events = append(events, "marketplace")
			return nil, wantFailure
		}),
	})
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeMarketplaceInstallFailed || !strings.Contains(diagnostic.Reason, wantFailure.Error()) {
		t.Fatalf("Apply error = %v, want bootstrap integrity failure", err)
	}
	if len(events) != 2 || events[0] != "artifacts" || events[1] != "marketplace" {
		t.Fatalf("lifecycle after Marketplace failure = %#v", events)
	}
	if len(host.specs) != 0 {
		t.Fatalf("host started after Marketplace failure: %#v", host.specs)
	}
	if _, err := receiptpkg.Read(root); err == nil {
		t.Fatal("receipt committed after Marketplace failure")
	}
}

// case: S-348.8
func TestApplyPreservesStagedSQLiteMarketplaceDiagnostic(t *testing.T) {
	root := t.TempDir()
	plan := planIn(root, "staged-sqlite-runtime")
	plan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{{ID: "sqlite", Package: "@kb-labs/adapters-sqlite", Version: "2.0.0", SHA256: "expected", Integrity: "sha512-expected", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}}
	want := contracts.MarketplaceInstallDiagnostic("@kb-labs/adapters-sqlite using better-sqlite3@13.0.3", "staged SQLite runtime", errors.New("the native compatibility probe failed (ERR_DLOPEN_FAILED)"))
	want.Message = "The staged SQLite adapter @kb-labs/adapters-sqlite could not load better-sqlite3@13.0.3."
	want.Hint = "Use a Node.js, OS, and libc runtime supported by better-sqlite3@13.0.3, or select a compatible adapter, then retry the install or rollback."
	_, err := Apply(context.Background(), plan, Dependencies{
		Artifacts: &fakeInstaller{},
		MarketplaceBootstrap: marketplaceBootstrapFunc(func(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
			return nil, want
		}),
	})
	var got *diag.Diag
	if !errors.As(err, &got) || got.Code != contracts.CodeMarketplaceInstallFailed || got.Message != want.Message || got.Hint != want.Hint || got.Reason != want.Reason {
		t.Fatalf("Apply diagnostic = %#v, want preserved Marketplace failure %#v", got, want)
	}
	if _, err := receiptpkg.Read(root); err == nil {
		t.Fatal("receipt committed after staged SQLite compatibility failure")
	}
}

func TestMarketplaceDefaultPinConflictsWithChangedPreservedIdentityBeforeExecutor(t *testing.T) {
	plan := contracts.ResolvedInstallPlan{MarketplaceDefaults: []contracts.MarketplacePackagePin{{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.1.0", SHA256: "new", Integrity: "sha512-new",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}}
	called := false
	bootstrap := marketplaceBootstrapFunc(func(context.Context, string, []contracts.MarketplacePackagePin, []marketplace.PreservedEntry, []contracts.Artifact, []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		called = true
		return nil, nil
	})
	preserved := []marketplace.PreservedEntry{{ID: "fs", Kind: "adapter", ArtifactSHA256: "old", Entry: marketplace.Item{
		Package: "@kb-labs/adapters-fs", Version: "2.0.0", Integrity: "sha512-old", Source: "marketplace",
		MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", Enabled: false,
	}}}
	if _, err := bootstrapMarketplaceDefaults(context.Background(), plan, bootstrap, preserved); err == nil {
		t.Fatal("bootstrap accepted a changed candidate pin over an active Marketplace entry")
	}
	if called {
		t.Fatal("Marketplace executor ran before detecting the conflicting preserved identity")
	}
}

func TestMarketplacePreservedEntriesBecomeReceiptProvenance(t *testing.T) {
	preserved := []marketplace.PreservedEntry{{ID: "commit", Kind: "plugin", Package: "@kb-labs/commit", ArtifactSHA256: strings.Repeat("a", 64), Entry: marketplace.Item{
		Version: "1.2.3", Integrity: "sha512-lock", Source: "marketplace", MarketplaceSource: "npm",
		MarketplaceSourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned", Enabled: true,
	}}}
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, _ string, pins []contracts.MarketplacePackagePin, got []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		if len(pins) != 0 || !reflect.DeepEqual(got, preserved) {
			t.Fatalf("bootstrap preserved entries = %#v; want %#v", got, preserved)
		}
		return nil, nil
	})
	records, err := bootstrapMarketplaceDefaults(context.Background(), contracts.ResolvedInstallPlan{}, bootstrap, preserved)
	if err != nil {
		t.Fatalf("bootstrapMarketplaceDefaults: %v", err)
	}
	if len(records) != 1 || records[0].ID != "commit" || records[0].Package != "@kb-labs/commit" || records[0].SHA256 != strings.Repeat("a", 64) || records[0].Integrity != "sha512-lock" {
		t.Fatalf("receipt Marketplace records = %#v", records)
	}
}

func TestExplicitProviderReplacementDropsObsoleteReleaseDefaultEntry(t *testing.T) {
	preserved := []marketplace.PreservedEntry{{ID: "fs", Kind: "adapter", Package: "@kb/adapters-fs", Entry: marketplace.Item{Version: "2.0.0", Integrity: "sha512-old", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned", ArtifactSHA256: strings.Repeat("a", 64), ManagedBy: "release-default", Enabled: false}}}
	plan := contracts.ResolvedInstallPlan{ProviderBindings: []contracts.ProviderBinding{{Capability: "storage", AdapterID: "sqlite", Package: "@kb/adapters-sqlite", Version: "1.0.0"}}}
	records, err := bootstrapMarketplaceDefaults(context.Background(), plan, nil, preserved)
	if err != nil {
		t.Fatalf("bootstrap replacement: %v", err)
	}
	if len(records) != 0 {
		t.Fatalf("obsolete release default remained in receipt: %#v", records)
	}
}

// case: S-375.4
func TestUpdateMarketplaceBootstrapFailureRestoresPriorInstall(t *testing.T) {
	root := t.TempDir()
	oldPin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "old-sha256", Integrity: "sha512-old",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}
	initial := planIn(root, "marketplace-defaults-old")
	initial.MarketplaceDefaults = []contracts.MarketplacePackagePin{oldPin}
	initial.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
	events := []string{}
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, stage string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		if len(pins) == 0 || pins[0].Package != oldPin.Package {
			return nil, errors.New("unexpected Marketplace pin")
		}
		if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0o700); err != nil {
			return nil, err
		}
		lock := []byte("{\"schema\":\"kb.marketplace/3\",\"plugins\":{},\"adapters\":{\"fs\":{\"version\":\"" + pins[0].Version + "\",\"integrity\":\"" + pins[0].Integrity + "\",\"source\":\"marketplace\",\"marketplaceSource\":\"npm\",\"marketplaceSourceUrl\":\"https://registry.npmjs.org\",\"signatureStatus\":\"unsigned\",\"enabled\":true}}}\n")
		return []contracts.MarketplaceInstallRecord{{
			ID: "fs", Package: pins[0].Package, Spec: pins[0].Package + "@" + pins[0].Version,
			Version: pins[0].Version, PrimaryKind: "adapter", Source: pins[0].Source.Kind, SourceURL: pins[0].Source.URL,
			SHA256: pins[0].SHA256, Integrity: pins[0].Integrity, SignatureStatus: "unsigned",
		}}, os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lock, 0o600)
	})
	oldReceipt, err := Apply(context.Background(), initial, Dependencies{
		Artifacts: &fakeInstaller{}, Host: &fakeHostStart{}, MarketplaceBootstrap: bootstrap,
		Clock: fixedClock{Time: time.Unix(1, 0)}})
	if err != nil {
		t.Fatalf("initial Apply: %v", err)
	}
	priorLock, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil {
		t.Fatal(err)
	}

	target := planIn(root, "marketplace-defaults-new")
	target.MarketplaceDefaults = []contracts.MarketplacePackagePin{{
		ID: "fs", Package: oldPin.Package, Version: "2.1.0", SHA256: "new-sha256", Integrity: "sha512-new",
		Source: oldPin.Source,
	}}
	target.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}}
	installer := &fakeInstaller{}
	probe := &fakeProbe{}
	wantFailure := errors.New("Marketplace default package failed integrity verification")
	_, snapshot, err := Update(context.Background(), target, Dependencies{
		Artifacts: installer, Probe: probe, MarketplaceBootstrap: marketplaceBootstrapFunc(func(_ context.Context, _ string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
			events = append(events, "update-marketplace")
			if len(pins) != 1 || pins[0].Version != "2.1.0" {
				t.Fatalf("update Marketplace pins = %#v", pins)
			}
			return nil, wantFailure
		}),
	})
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || !strings.Contains(diagnostic.Reason, wantFailure.Error()) || snapshot.ID == "" {
		t.Fatalf("Update error/snapshot ID = %v / %q", err, snapshot.ID)
	}
	if probe != nil && len(probe.specs) != 0 {
		t.Fatalf("candidate host was probed before Marketplace provisioning succeeded: %#v", probe.specs)
	}
	active, err := receiptpkg.Read(root)
	if err != nil || active.ID != oldReceipt.ID || active.Plan.PlanHash != oldReceipt.Plan.PlanHash {
		t.Fatalf("active receipt after failed update = %#v, %v; want prior %q", active, err, oldReceipt.ID)
	}
	lockAfter, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil || !strings.EqualFold(string(lockAfter), string(priorLock)) {
		t.Fatalf("Marketplace lock after failed update changed: %q, %v; prior %q", lockAfter, err, priorLock)
	}
}

// case: S-375.5
func TestRollbackRestoresTargetMarketplaceLockAndDefaultEntries(t *testing.T) {
	root := t.TempDir()
	oldPin := contracts.MarketplacePackagePin{ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: strings.Repeat("a", 64), Integrity: "sha512-old", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}
	newPin := contracts.MarketplacePackagePin{ID: "fs", Package: oldPin.Package, Version: "2.1.0", SHA256: strings.Repeat("b", 64), Integrity: "sha512-new", Source: oldPin.Source}
	bootstrap := func(want contracts.MarketplacePackagePin, expectPreserved bool) MarketplaceBootstrapper {
		return marketplaceBootstrapFunc(func(_ context.Context, stage string, pins []contracts.MarketplacePackagePin, preserved []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
			if len(pins) != 1 || !reflect.DeepEqual(pins[0], want) {
				t.Fatalf("bootstrap pins = %#v, want %#v", pins, want)
			}
			if expectPreserved && (len(preserved) != 1 || preserved[0].ID != oldPin.ID || preserved[0].Entry.Version != oldPin.Version || preserved[0].ArchiveSHA256() != oldPin.SHA256) {
				t.Fatalf("rollback preserved target entries = %#v", preserved)
			}
			item := marketplace.Item{Version: want.Version, Package: want.Package, Integrity: want.Integrity, ResolvedPath: "node_modules/" + want.Package, Source: "marketplace", MarketplaceSource: want.Source.Kind, MarketplaceSourceURL: want.Source.URL, SignatureStatus: "unsigned", ArtifactSHA256: want.SHA256, ManagedBy: "release-default", Enabled: true}
			lockData, err := json.Marshal(marketplace.Lock{Schema: marketplace.Schema, Adapters: map[string]marketplace.Item{want.ID: item}})
			if err != nil {
				return nil, err
			}
			if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0700); err != nil {
				return nil, err
			}
			packageJSON := filepath.Join(stage, "node_modules", filepath.FromSlash(want.Package), "package.json")
			if err := os.MkdirAll(filepath.Dir(packageJSON), 0700); err != nil {
				return nil, err
			}
			if err := os.WriteFile(packageJSON, []byte(fmt.Sprintf(`{"name":%q,"version":%q}`, want.Package, want.Version)), 0600); err != nil {
				return nil, err
			}
			if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lockData, 0600); err != nil {
				return nil, err
			}
			return []contracts.MarketplaceInstallRecord{{ID: want.ID, Package: want.Package, Spec: want.Package + "@" + want.Version, Version: want.Version, SHA256: want.SHA256, Integrity: want.Integrity, PrimaryKind: "adapter", Source: want.Source.Kind, SourceURL: want.Source.URL, SignatureStatus: "unsigned"}}, nil
		})
	}
	initial := planIn(root, "rollback-marketplace-old")
	initial.MarketplaceDefaults = []contracts.MarketplacePackagePin{oldPin}
	initial.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
	if _, err := Apply(context.Background(), initial, Dependencies{Artifacts: &fakeInstaller{}, Host: &fakeHostStart{}, MarketplaceBootstrap: bootstrap(oldPin, false), Clock: fixedClock{Time: time.Unix(1, 0)}}); err != nil {
		t.Fatalf("initial apply: %v", err)
	}
	target := planIn(root, "rollback-marketplace-new")
	target.MarketplaceDefaults = []contracts.MarketplacePackagePin{newPin}
	target.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}}
	if _, _, err := Update(context.Background(), target, Dependencies{Artifacts: &fakeInstaller{}, Probe: &fakeProbe{}, MarketplaceBootstrap: bootstrap(newPin, false), Clock: fixedClock{Time: time.Unix(2, 0)}}); err != nil {
		t.Fatalf("update: %v", err)
	}
	active, err := receiptpkg.Read(root)
	if err != nil {
		t.Fatal(err)
	}
	snapshot := active.SnapshotID
	if snapshot == "" {
		t.Fatal("update did not create an outgoing snapshot")
	}
	snapshotDir, err := installerSnapshots(root)
	if err != nil {
		t.Fatal(err)
	}
	snapshotDoc, err := receiptpkg.ReadSnapshot(snapshotDir, snapshot)
	if err != nil {
		t.Fatalf("read rollback target snapshot: %v", err)
	}
	if _, ok := snapshotDoc.Files[".kb/marketplace.lock"]; !ok {
		t.Fatalf("snapshot omitted target Marketplace lock: %#v", snapshotDoc.Files)
	}
	if _, err := Rollback(root, snapshot, Dependencies{Artifacts: &fakeInstaller{restorePackageRoot: root}, MarketplaceBootstrap: bootstrap(oldPin, true), MarketplaceLockSourceRoot: root, Clock: fixedClock{Time: time.Unix(3, 0)}}); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	lockData, err := os.ReadFile(filepath.Join(root, ".kb", "marketplace.lock"))
	if err != nil {
		t.Fatal(err)
	}
	var lock marketplace.Lock
	if err := json.Unmarshal(lockData, &lock); err != nil {
		t.Fatal(err)
	}
	if got := lock.Adapters[oldPin.ID]; got.Version != oldPin.Version || got.ArtifactSHA256 != oldPin.SHA256 {
		t.Fatalf("rollback Marketplace lock = %#v", got)
	}
}

func TestApplyAndRollbackRestoreManifestsAndStageRootForMarketplaceBootstrap(t *testing.T) {
	root := t.TempDir()
	stage := t.TempDir()
	artifact := contracts.Artifact{ID: "workflow", Kind: "platform-member", Package: "@kb-labs/workflow-entry", Version: "2.121.0"}
	pin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.121.0",
		SHA256: strings.Repeat("c", 64), Integrity: "sha512-fs",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}
	writePkg := func(base string) {
		dir := filepath.Join(base, "node_modules", "@kb-labs", "workflow-entry")
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"name":"@kb-labs/workflow-entry","version":"2.121.0"}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writePkg(root)
	writePkg(stage)
	var gotBootstrapRoots []string
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, gotRoot string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		gotBootstrapRoots = append(gotBootstrapRoots, gotRoot)
		// Simulate pnpm add relinking node_modules and dropping kb-create.manifest.json
		_ = os.Remove(filepath.Join(gotRoot, "node_modules", "@kb-labs", "workflow-entry", "kb-create.manifest.json"))
		return []contracts.MarketplaceInstallRecord{{
			ID: pin.ID, Package: pin.Package, Spec: pin.Package + "@" + pin.Version, Version: pin.Version,
			SHA256: pin.SHA256, Integrity: pin.Integrity, PrimaryKind: "adapter",
			Source: pin.Source.Kind, SourceURL: pin.Source.URL, SignatureStatus: "unsigned",
		}}, nil
	})
	plan := planIn(root, "manifest-reconcile")
	plan.Artifacts = []contracts.Artifact{artifact}
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{pin}
	if _, err := Apply(context.Background(), plan, Dependencies{
		Artifacts: &fakeInstaller{}, Host: &fakeHostStart{}, MarketplaceBootstrap: bootstrap,
		Clock: fixedClock{Time: time.Unix(10, 0)},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "node_modules", "@kb-labs", "workflow-entry", "kb-create.manifest.json")); err != nil {
		t.Fatalf("Apply did not restore kb-create.manifest.json after bootstrap: %v", err)
	}
	applied, err := receiptpkg.Read(root)
	if err != nil {
		t.Fatalf("read applied receipt: %v", err)
	}
	if err := receiptpkg.Write(stage, applied); err != nil {
		t.Fatalf("seed stage outgoing receipt: %v", err)
	}
	snapshotDir, err := installerSnapshots(stage)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := receiptpkg.CreateSnapshot(root, snapshotDir, time.Unix(11, 0))
	if err != nil {
		t.Fatal(err)
	}
	gotBootstrapRoots = nil
	if _, err := Rollback(stage, snapshot.ID, Dependencies{
		Artifacts: &fakeInstaller{}, MarketplaceBootstrap: bootstrap,
		Clock: fixedClock{Time: time.Unix(12, 0)},
	}); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if len(gotBootstrapRoots) != 1 || gotBootstrapRoots[0] != stage {
		t.Fatalf("Rollback passed bootstrap root(s) %#v, want [%q]", gotBootstrapRoots, stage)
	}
	if _, err := os.Stat(filepath.Join(stage, "node_modules", "@kb-labs", "workflow-entry", "kb-create.manifest.json")); err != nil {
		t.Fatalf("Rollback did not restore kb-create.manifest.json after bootstrap: %v", err)
	}
}
