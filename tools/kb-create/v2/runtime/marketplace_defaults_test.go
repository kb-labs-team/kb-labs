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
	"github.com/kb-labs/create/v2/installed"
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

// case: S-375.2
func TestApplyRematerializesManifestProjectionsAfterMarketplaceBootstrap(t *testing.T) {
	root := t.TempDir()
	daemon := contracts.Artifact{ID: "workflow", Kind: "platform-member", Package: "@kb-labs/workflow-daemon", Version: "2.122.0"}
	entry := contracts.Artifact{ID: "workflow", Kind: "platform-member", Package: "@kb-labs/workflow-entry", Version: "2.122.0"}
	plan := planIn(root, "marketplace-relink")
	plan.Artifacts = []contracts.Artifact{daemon, entry}
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: "adapter-sha256", Integrity: "sha512-package",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}}
	plan.Host = testHost()
	events := []string{}
	installer := orderedArtifactInstaller{events: &events}
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, gotRoot string, _ []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		for _, artifact := range []contracts.Artifact{daemon, entry} {
			dir := filepath.Join(gotRoot, "node_modules", filepath.FromSlash(artifact.Package))
			if err := os.MkdirAll(dir, 0o750); err != nil {
				return nil, err
			}
			pkgJSON := fmt.Sprintf(`{"name":%q,"version":%q}`, artifact.Package, artifact.Version)
			if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(pkgJSON), 0o600); err != nil {
				return nil, err
			}
		}
		// Simulate pnpm relinking workflow-entry to a store entry without kb-create.manifest.json.
		if err := installed.Write(gotRoot, daemon); err != nil {
			return nil, err
		}
		return []contracts.MarketplaceInstallRecord{{
			ID: "fs", Package: "@kb-labs/adapters-fs", Spec: "@kb-labs/adapters-fs@2.0.0", Version: "2.0.0",
			PrimaryKind: "adapter", Source: "npm", SourceURL: "https://registry.npmjs.org", Integrity: "sha512-package", SHA256: "adapter-sha256", SignatureStatus: "unsigned",
		}}, nil
	})
	if _, err := Apply(context.Background(), plan, Dependencies{
		Artifacts: installer, Host: &fakeHostStart{}, MarketplaceBootstrap: bootstrap,
		Clock: fixedClock{Time: time.Unix(1, 0)},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, err := installed.Load(root, entry); err != nil {
		t.Fatalf("expected workflow-entry manifest projection after Marketplace bootstrap relink: %v", err)
	}
	if _, err := installed.Load(root, daemon); err != nil {
		t.Fatalf("expected workflow-daemon manifest projection to remain valid: %v", err)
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

// case: S-023.23
func TestBootstrapMarketplaceDefaultsLocalizesNpmPinsAtExecutionBoundary(t *testing.T) {
	const (
		catalogNpmURL  = "https://registry.npmjs.org"
		mirrorNpmURL   = "https://mirror.example.test/npm"
		registrySrcURL = "https://marketplace.example.test"
	)
	npmSHA := strings.Repeat("a", 64)
	depSHA := strings.Repeat("b", 64)
	platDepSHA := strings.Repeat("c", 64)
	regSHA := strings.Repeat("d", 64)
	npmPin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0", SHA256: npmSHA, Integrity: "sha512-npm",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: catalogNpmURL},
		RuntimeDependencies: []contracts.RuntimeDependency{
			{
				From: "@kb-labs/adapters-fs", Package: "@kb-labs/shared-contracts", Version: "2.0.0",
				SHA256: depSHA, Integrity: "sha512-dep", DependencyType: "dependency", Owner: "marketplace",
				Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: catalogNpmURL},
			},
			{
				From: "@kb-labs/adapters-fs", Package: "@kb-labs/core-platform", Version: "2.0.0",
				SHA256: platDepSHA, Integrity: "sha512-plat", DependencyType: "peer", Owner: "platform",
				Source: &contracts.MarketplaceSourcePin{Kind: "npm", URL: catalogNpmURL},
			},
			{
				From: "@kb-labs/adapters-fs", Package: "@kb-labs/signed-helper", Version: "2.0.0",
				SHA256: regSHA, Integrity: "sha256-reg", DependencyType: "dependency", Owner: "marketplace",
				Source: &contracts.MarketplaceSourcePin{Kind: "registry", URL: registrySrcURL},
			},
		},
	}
	regPin := contracts.MarketplacePackagePin{
		ID: "kb-labs/adapter-signed", Package: "@kb-labs/adapter-signed", Version: "2.0.0", SHA256: regSHA, Integrity: "sha256-signed",
		Source: contracts.MarketplaceSourcePin{Kind: "registry", URL: registrySrcURL},
	}

	plan := contracts.ResolvedInstallPlan{
		MarketplaceNpmURL:   mirrorNpmURL,
		MarketplaceDefaults: []contracts.MarketplacePackagePin{npmPin, regPin},
	}
	preserved := []marketplace.PreservedEntry{{
		ID: npmPin.ID, Kind: "adapter", Package: npmPin.Package, ArtifactSHA256: npmPin.SHA256,
		Entry: marketplace.Item{
			Package: npmPin.Package, Version: npmPin.Version, Integrity: npmPin.Integrity, Source: "marketplace",
			MarketplaceSource: "npm", MarketplaceSourceURL: mirrorNpmURL, ArtifactSHA256: npmPin.SHA256,
			SignatureStatus: "unsigned", ManagedBy: "release-default", Enabled: true,
		},
	}}

	var captured []contracts.MarketplacePackagePin
	bootstrap := marketplaceBootstrapFunc(func(_ context.Context, _ string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		captured = pins
		records := make([]contracts.MarketplaceInstallRecord, 0, len(pins))
		for _, pin := range pins {
			records = append(records, contracts.MarketplaceInstallRecord{
				ID: pin.ID, Package: pin.Package, Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity,
				Source: pin.Source.Kind, SourceURL: pin.Source.URL, PrimaryKind: "adapter", SignatureStatus: "unsigned",
			})
		}
		return records, nil
	})
	records, err := bootstrapMarketplaceDefaults(context.Background(), plan, bootstrap, preserved)
	if err != nil {
		t.Fatalf("bootstrapMarketplaceDefaults with localized npm URL: %v", err)
	}
	if len(captured) != 2 || len(records) != 2 {
		t.Fatalf("captured=%d records=%d, want 2/2", len(captured), len(records))
	}
	if captured[0].Source.URL != mirrorNpmURL || captured[0].SHA256 != npmSHA || captured[0].Integrity != "sha512-npm" {
		t.Fatalf("npm pin not localized cleanly: %#v", captured[0])
	}
	if captured[0].RuntimeDependencies[0].Source.URL != mirrorNpmURL {
		t.Fatalf("marketplace npm runtime dep URL = %q, want %q", captured[0].RuntimeDependencies[0].Source.URL, mirrorNpmURL)
	}
	if captured[0].RuntimeDependencies[1].Source.URL != catalogNpmURL {
		t.Fatalf("platform-owned runtime dep URL unexpectedly rewritten: %q", captured[0].RuntimeDependencies[1].Source.URL)
	}
	if captured[0].RuntimeDependencies[2].Source.URL != registrySrcURL {
		t.Fatalf("registry runtime dep URL unexpectedly rewritten: %q", captured[0].RuntimeDependencies[2].Source.URL)
	}
	if captured[1].Source.URL != registrySrcURL || captured[1].SHA256 != regSHA || captured[1].Integrity != "sha256-signed" {
		t.Fatalf("registry pin unexpectedly mutated: %#v", captured[1])
	}
	// Sealed plan.MarketplaceDefaults must remain untouched for provenance validation.
	if plan.MarketplaceDefaults[0].Source.URL != catalogNpmURL || plan.MarketplaceDefaults[0].RuntimeDependencies[0].Source.URL != catalogNpmURL {
		t.Fatalf("plan.MarketplaceDefaults was mutated in place: %#v", plan.MarketplaceDefaults[0])
	}

	// Empty MarketplaceNpmURL keeps catalog URLs intact.
	planUnlocalized := contracts.ResolvedInstallPlan{
		MarketplaceDefaults: []contracts.MarketplacePackagePin{npmPin},
	}
	var unlocalized []contracts.MarketplacePackagePin
	if _, err := bootstrapMarketplaceDefaults(context.Background(), planUnlocalized, marketplaceBootstrapFunc(func(_ context.Context, _ string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		unlocalized = pins
		return []contracts.MarketplaceInstallRecord{{
			ID: pins[0].ID, Package: pins[0].Package, Version: pins[0].Version, SHA256: pins[0].SHA256, Integrity: pins[0].Integrity,
			Source: pins[0].Source.Kind, SourceURL: pins[0].Source.URL, PrimaryKind: "adapter", SignatureStatus: "unsigned",
		}}, nil
	}), nil); err != nil {
		t.Fatalf("bootstrapMarketplaceDefaults without npm URL override: %v", err)
	}
	if unlocalized[0].Source.URL != catalogNpmURL || unlocalized[0].RuntimeDependencies[0].Source.URL != catalogNpmURL {
		t.Fatalf("empty MarketplaceNpmURL modified catalog URLs: %#v", unlocalized[0])
	}
}

// case: S-023.23
func TestRollbackValidatesLocalizedReleaseDefaultOwnership(t *testing.T) {
	const (
		catalogNpmURL = "https://registry.npmjs.org"
		localNpmURL   = "http://127.0.0.1:51508"
		spoofedURL    = "https://evil.example.test"
	)
	oldPin := contracts.MarketplacePackagePin{
		ID: "analytics-sqlite", Package: "@kb-labs/adapters-analytics-sqlite", Version: "1.0.0",
		SHA256: strings.Repeat("1", 64), Integrity: "sha512-old",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: catalogNpmURL},
	}
	newPin := contracts.MarketplacePackagePin{
		ID: "analytics-sqlite", Package: "@kb-labs/adapters-analytics-sqlite", Version: "1.1.0",
		SHA256: strings.Repeat("2", 64), Integrity: "sha512-new",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: catalogNpmURL},
	}
	bootstrapFor := func(want contracts.MarketplacePackagePin) MarketplaceBootstrapper {
		return marketplaceBootstrapFunc(func(_ context.Context, stage string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
			if len(pins) != 1 || !reflect.DeepEqual(pins[0], want) {
				t.Fatalf("bootstrap pins = %#v, want %#v", pins, want)
			}
			item := marketplace.Item{
				Version: want.Version, Package: want.Package, Integrity: want.Integrity,
				ResolvedPath: "node_modules/" + want.Package, Source: "marketplace",
				MarketplaceSource: want.Source.Kind, MarketplaceSourceURL: want.Source.URL,
				SignatureStatus: "unsigned", ArtifactSHA256: want.SHA256,
				ManagedBy: "release-default", Enabled: true,
			}
			lockData, err := json.Marshal(marketplace.Lock{Schema: marketplace.Schema, Adapters: map[string]marketplace.Item{want.ID: item}})
			if err != nil {
				return nil, err
			}
			if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0o700); err != nil {
				return nil, err
			}
			packageJSON := filepath.Join(stage, "node_modules", filepath.FromSlash(want.Package), "package.json")
			if err := os.MkdirAll(filepath.Dir(packageJSON), 0o700); err != nil {
				return nil, err
			}
			if err := os.WriteFile(packageJSON, []byte(fmt.Sprintf(`{"name":%q,"version":%q}`, want.Package, want.Version)), 0o600); err != nil {
				return nil, err
			}
			if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lockData, 0o600); err != nil {
				return nil, err
			}
			return []contracts.MarketplaceInstallRecord{{
				ID: want.ID, Package: want.Package, Spec: want.Package + "@" + want.Version,
				Version: want.Version, SHA256: want.SHA256, Integrity: want.Integrity,
				PrimaryKind: "adapter", Source: want.Source.Kind, SourceURL: want.Source.URL, SignatureStatus: "unsigned",
			}}, nil
		})
	}
	localizedOld := LocalizeMarketplaceNpmPins([]contracts.MarketplacePackagePin{oldPin}, localNpmURL)[0]
	localizedNew := LocalizeMarketplaceNpmPins([]contracts.MarketplacePackagePin{newPin}, localNpmURL)[0]

	setupSnapshot := func(t *testing.T) (string, string, string) {
		t.Helper()
		root := t.TempDir()
		initial := planIn(root, "rollback-localized-old")
		initial.MarketplaceNpmURL = localNpmURL
		initial.MarketplaceDefaults = []contracts.MarketplacePackagePin{oldPin}
		initial.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
		if _, err := Apply(context.Background(), initial, Dependencies{
			Artifacts: &fakeInstaller{}, Host: &fakeHostStart{},
			MarketplaceBootstrap: bootstrapFor(localizedOld), Clock: fixedClock{Time: time.Unix(1, 0)},
		}); err != nil {
			t.Fatalf("initial apply: %v", err)
		}
		target := planIn(root, "rollback-localized-new")
		target.MarketplaceNpmURL = localNpmURL
		target.MarketplaceDefaults = []contracts.MarketplacePackagePin{newPin}
		target.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}}
		if _, _, err := Update(context.Background(), target, Dependencies{
			Artifacts: &fakeInstaller{}, Probe: &fakeProbe{},
			MarketplaceBootstrap: bootstrapFor(localizedNew), Clock: fixedClock{Time: time.Unix(2, 0)},
		}); err != nil {
			t.Fatalf("update: %v", err)
		}
		active, err := receiptpkg.Read(root)
		if err != nil {
			t.Fatal(err)
		}
		snapshotDir, err := installerSnapshots(root)
		if err != nil {
			t.Fatal(err)
		}
		return root, active.SnapshotID, snapshotDir
	}

	// Happy path: unlocalized MarketplaceOwnershipPins keeps ValidateMarketplacePinSubset
	// sealed-catalog-exact while ValidateReleaseDefaultOwnership accepts active.Plan.MarketplaceNpmURL.
	t.Run("accepts localized lock entry matching active MarketplaceNpmURL", func(t *testing.T) {
		root, snapshot, _ := setupSnapshot(t)
		if _, err := Rollback(root, snapshot, Dependencies{
			Artifacts:                &fakeInstaller{restorePackageRoot: root},
			MarketplaceBootstrap:     bootstrapFor(localizedOld),
			MarketplaceOwnershipPins: []contracts.MarketplacePackagePin{oldPin},
			MarketplaceLockSourceRoot: root,
			Clock:                    fixedClock{Time: time.Unix(3, 0)},
		}); err != nil {
			t.Fatalf("rollback with localized release-default marker failed: %v", err)
		}
		restored, err := receiptpkg.Read(root)
		if err != nil {
			t.Fatal(err)
		}
		if restored.Plan.MarketplaceDefaults[0].Source.URL != catalogNpmURL {
			t.Fatalf("restored receipt MarketplaceDefaults URL = %q, want sealed %q", restored.Plan.MarketplaceDefaults[0].Source.URL, catalogNpmURL)
		}
	})

	// Negative cases: spoofed URL, mismatched sha256/integrity, or unsealed pin URL must still fail closed.
	rewriteSnapshotLock := func(t *testing.T, snapshotDir, snapshotID string, mutate func(*marketplace.Item)) {
		t.Helper()
		snap, err := receiptpkg.ReadSnapshot(snapshotDir, snapshotID)
		if err != nil {
			t.Fatal(err)
		}
		var lock marketplace.Lock
		if err := json.Unmarshal(snap.Files[".kb/marketplace.lock"], &lock); err != nil {
			t.Fatal(err)
		}
		item := lock.Adapters[oldPin.ID]
		mutate(&item)
		lock.Adapters[oldPin.ID] = item
		encoded, err := json.Marshal(lock)
		if err != nil {
			t.Fatal(err)
		}
		snap.Files[".kb/marketplace.lock"] = encoded
		raw, err := json.MarshalIndent(snap, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(snapshotDir, snapshotID+".json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("rejects spoofed marketplaceSourceUrl", func(t *testing.T) {
		root, snapshot, snapshotDir := setupSnapshot(t)
		rewriteSnapshotLock(t, snapshotDir, snapshot, func(item *marketplace.Item) {
			item.MarketplaceSourceURL = spoofedURL
		})
		_, err := Rollback(root, snapshot, Dependencies{
			Artifacts:                &fakeInstaller{restorePackageRoot: root},
			MarketplaceBootstrap:     bootstrapFor(localizedOld),
			MarketplaceOwnershipPins: []contracts.MarketplacePackagePin{oldPin},
			Clock:                    fixedClock{Time: time.Unix(3, 0)},
		})
		if err == nil || !strings.Contains(err.Error(), "release-default marker") {
			t.Fatalf("rollback error = %v, want release-default ownership rejection", err)
		}
	})

	t.Run("rejects mismatched sha256 and integrity", func(t *testing.T) {
		root, snapshot, snapshotDir := setupSnapshot(t)
		rewriteSnapshotLock(t, snapshotDir, snapshot, func(item *marketplace.Item) {
			item.ArtifactSHA256 = strings.Repeat("f", 64)
			item.Integrity = "sha512-tampered"
		})
		_, err := Rollback(root, snapshot, Dependencies{
			Artifacts:                &fakeInstaller{restorePackageRoot: root},
			MarketplaceBootstrap:     bootstrapFor(localizedOld),
			MarketplaceOwnershipPins: []contracts.MarketplacePackagePin{oldPin},
			Clock:                    fixedClock{Time: time.Unix(3, 0)},
		})
		if err == nil || !strings.Contains(err.Error(), "release-default marker") {
			t.Fatalf("rollback error = %v, want release-default ownership rejection", err)
		}
	})

	t.Run("ValidateMarketplacePinSubset stays sealed-catalog-exact", func(t *testing.T) {
		root, snapshot, _ := setupSnapshot(t)
		_, err := Rollback(root, snapshot, Dependencies{
			Artifacts:                &fakeInstaller{restorePackageRoot: root},
			MarketplaceBootstrap:     bootstrapFor(localizedOld),
			MarketplaceOwnershipPins: []contracts.MarketplacePackagePin{localizedOld},
			Clock:                    fixedClock{Time: time.Unix(3, 0)},
		})
		if err == nil || !strings.Contains(err.Error(), "do not match the verified target release") {
			t.Fatalf("rollback error = %v, want sealed pin subset rejection", err)
		}
	})
}

// case: S-375.5
func TestRollbackBootstrapsMarketplaceAgainstStagedVersionRoot(t *testing.T) {
	installRoot := t.TempDir()
	activeVersionRoot := filepath.Join(installRoot, "versions", "2.1.0-active")
	stageRoot := filepath.Join(installRoot, "versions", "2.0.0-rollback")
	if err := os.MkdirAll(activeVersionRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stageRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(activeVersionRoot, filepath.Join(installRoot, "current")); err != nil {
		t.Fatal(err)
	}

	pin := contracts.MarketplacePackagePin{
		ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0",
		SHA256: strings.Repeat("a", 64), Integrity: "sha512-old",
		Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
	}

	// Receipt recorded installRoot as Request.PlatformRoot (real versioned install behavior).
	plan := planIn(installRoot, "versioned-rollback-target")
	plan.MarketplaceDefaults = []contracts.MarketplacePackagePin{pin}
	plan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}

	initialBootstrap := marketplaceBootstrapFunc(func(_ context.Context, targetRoot string, pins []contracts.MarketplacePackagePin, _ []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		item := marketplace.Item{
			Version: pin.Version, Package: pin.Package, Integrity: pin.Integrity,
			ResolvedPath: "node_modules/" + pin.Package, Source: "marketplace",
			MarketplaceSource: pin.Source.Kind, MarketplaceSourceURL: pin.Source.URL,
			SignatureStatus: "unsigned", ArtifactSHA256: pin.SHA256,
			ManagedBy: "release-default", Enabled: true,
		}
		lockData, err := json.Marshal(marketplace.Lock{Schema: marketplace.Schema, Adapters: map[string]marketplace.Item{pin.ID: item}})
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Join(targetRoot, ".kb"), 0o700); err != nil {
			return nil, err
		}
		pkgJSON := filepath.Join(targetRoot, "node_modules", filepath.FromSlash(pin.Package), "package.json")
		if err := os.MkdirAll(filepath.Dir(pkgJSON), 0o700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(pkgJSON, []byte(fmt.Sprintf(`{"name":%q,"version":%q}`, pin.Package, pin.Version)), 0o600); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(targetRoot, ".kb", "marketplace.lock"), lockData, 0o600); err != nil {
			return nil, err
		}
		return []contracts.MarketplaceInstallRecord{{
			ID: pin.ID, Package: pin.Package, Spec: pin.Package + "@" + pin.Version,
			Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity,
			PrimaryKind: "adapter", Source: pin.Source.Kind, SourceURL: pin.Source.URL,
			SignatureStatus: "unsigned",
		}}, nil
	})

	if _, err := Apply(context.Background(), plan, Dependencies{
		Artifacts:            &fakeInstaller{},
		Host:                 &fakeHostStart{},
		MarketplaceBootstrap: initialBootstrap,
		Clock:                fixedClock{Time: time.Unix(1, 0)},
	}); err != nil {
		t.Fatalf("seed target install in installRoot: %v", err)
	}

	// Build snapshot from the target receipt stored at installRoot (whose Request.PlatformRoot is installRoot, not stageRoot).
	snapshotDir, err := installerSnapshots(stageRoot)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := receiptpkg.CreateSnapshot(installRoot, snapshotDir, time.Unix(2, 0))
	if err != nil {
		t.Fatalf("create snapshot: %v", err)
	}
	// Mirror recovery_command.go: stageRoot starts with the outgoing receipt carrying the same InstallationID.
	targetReceipt, err := receiptpkg.Read(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := receiptpkg.Write(stageRoot, targetReceipt); err != nil {
		t.Fatal(err)
	}

	var bootstrapRoot string
	rollbackBootstrap := marketplaceBootstrapFunc(func(ctx context.Context, targetRoot string, pins []contracts.MarketplacePackagePin, preserved []marketplace.PreservedEntry, sealed, platformRuntime []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
		bootstrapRoot = targetRoot
		if targetRoot != stageRoot {
			return nil, fmt.Errorf("bootstrap called with %q, want stageRoot %q", targetRoot, stageRoot)
		}
		return initialBootstrap.Bootstrap(ctx, targetRoot, pins, preserved, sealed, platformRuntime)
	})

	if _, err := Rollback(stageRoot, snapshot.ID, Dependencies{
		Artifacts:                 &fakeInstaller{restorePackageRoot: stageRoot},
		MarketplaceBootstrap:      rollbackBootstrap,
		MarketplaceLockSourceRoot: activeVersionRoot,
		Clock:                     fixedClock{Time: time.Unix(3, 0)},
	}); err != nil {
		t.Fatalf("rollback into stageRoot failed: %v", err)
	}
	if bootstrapRoot != stageRoot {
		t.Fatalf("rollback bootstrap root = %q, want %q", bootstrapRoot, stageRoot)
	}
	restored, err := receiptpkg.Read(stageRoot)
	if err != nil {
		t.Fatalf("read restored stage receipt: %v", err)
	}
	if restored.Plan.Request.PlatformRoot != installRoot {
		t.Fatalf("restored receipt Request.PlatformRoot = %q, want preserved installRoot %q", restored.Plan.Request.PlatformRoot, installRoot)
	}
}

// case: S-343.3
func TestUpdateDropsMissingLocalLinkWithAndWithoutBootstrapCandidates(t *testing.T) {
	for _, tc := range []struct {
		name          string
		withBootstrap bool
	}{
		{name: "with bootstrap candidate", withBootstrap: true},
		{name: "without bootstrap candidate", withBootstrap: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			container := t.TempDir()
			activeRoot := filepath.Join(container, "active")
			stageRoot := filepath.Join(container, "stage")
			liveLocal := filepath.Join(container, "live-local")
			if err := os.MkdirAll(filepath.Join(activeRoot, ".kb"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(stageRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(liveLocal, 0o700); err != nil {
				t.Fatal(err)
			}

			pin := contracts.MarketplacePackagePin{
				ID: "fs", Package: "@kb-labs/adapters-fs", Version: "2.0.0",
				SHA256: strings.Repeat("a", 64), Integrity: "sha512-old",
				Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"},
			}
			initialPlan := planIn(activeRoot, "initial")
			initialPlan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.0.0"}}
			if _, err := Apply(context.Background(), initialPlan, Dependencies{Artifacts: &fakeInstaller{}, Clock: fixedClock{Time: time.Unix(1, 0)}}); err != nil {
				t.Fatalf("seed active install: %v", err)
			}
			activeLock := marketplace.Lock{
				Schema: marketplace.Schema,
				Plugins: map[string]marketplace.Item{
					"present": {Source: "local", Link: liveLocal, Enabled: true},
					"missing": {Source: "local", Link: filepath.Join(container, "deleted-local"), Enabled: true},
				},
			}
			data, err := json.Marshal(activeLock)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(activeRoot, ".kb", "marketplace.lock"), data, 0o600); err != nil {
				t.Fatal(err)
			}

			preserved, err := marketplace.SnapshotPreservedEntries(activeRoot)
			if err != nil {
				t.Fatalf("SnapshotPreservedEntries: %v", err)
			}
			if len(preserved) != 1 || preserved[0].ID != "present" {
				t.Fatalf("preserved = %#v, want only present", preserved)
			}

			nextPlan := planIn(stageRoot, "next")
			nextPlan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb/platform", Version: "2.1.0"}}
			deps := Dependencies{
				Artifacts:                   &fakeInstaller{},
				SnapshotSourceRoot:          activeRoot,
				MarketplaceLockSourceRoot:   activeRoot,
				MarketplacePreservedEntries: preserved,
				Clock:                       fixedClock{Time: time.Unix(2, 0)},
			}
			if tc.withBootstrap {
				nextPlan.MarketplaceDefaults = []contracts.MarketplacePackagePin{pin}
				deps.MarketplaceBootstrap = marketplaceBootstrapFunc(func(_ context.Context, targetRoot string, pins []contracts.MarketplacePackagePin, gotPreserved []marketplace.PreservedEntry, _ []contracts.Artifact, _ []contracts.Artifact) ([]contracts.MarketplaceInstallRecord, error) {
					lockBytes, readErr := os.ReadFile(filepath.Join(targetRoot, ".kb", "marketplace.lock"))
					if readErr != nil {
						return nil, readErr
					}
					var staged marketplace.Lock
					if err := json.Unmarshal(lockBytes, &staged); err != nil {
						return nil, err
					}
					if _, leaked := staged.Plugins["missing"]; leaked {
						return nil, fmt.Errorf("missing local link leaked into staged lock before bootstrap: %#v", staged.Plugins)
					}
					if len(gotPreserved) != 1 || gotPreserved[0].ID != "present" {
						return nil, fmt.Errorf("unexpected preserved entries: %#v", gotPreserved)
					}
					staged.Adapters = map[string]marketplace.Item{
						pin.ID: {
							Version: pin.Version, Package: pin.Package, Integrity: pin.Integrity,
							ResolvedPath: "node_modules/" + pin.Package, Source: "marketplace",
							MarketplaceSource: pin.Source.Kind, MarketplaceSourceURL: pin.Source.URL,
							SignatureStatus: "unsigned", ArtifactSHA256: pin.SHA256,
							ManagedBy: "release-default", Enabled: true,
						},
					}
					pkgJSON := filepath.Join(targetRoot, "node_modules", filepath.FromSlash(pin.Package), "package.json")
					if err := os.MkdirAll(filepath.Dir(pkgJSON), 0o700); err != nil {
						return nil, err
					}
					if err := os.WriteFile(pkgJSON, []byte(fmt.Sprintf(`{"name":%q,"version":%q}`, pin.Package, pin.Version)), 0o600); err != nil {
						return nil, err
					}
					out, err := json.Marshal(staged)
					if err != nil {
						return nil, err
					}
					if err := os.WriteFile(filepath.Join(targetRoot, ".kb", "marketplace.lock"), out, 0o600); err != nil {
						return nil, err
					}
					return []contracts.MarketplaceInstallRecord{{
						ID: pin.ID, Package: pin.Package, Spec: pin.Package + "@" + pin.Version,
						Version: pin.Version, SHA256: pin.SHA256, Integrity: pin.Integrity,
						PrimaryKind: "adapter", Source: pin.Source.Kind, SourceURL: pin.Source.URL,
						SignatureStatus: "unsigned",
					}}, nil
				})
			} else {
				deps.MarketplacePreservedEntries = nil
			}

			if _, _, err := Update(context.Background(), nextPlan, deps); err != nil {
				t.Fatalf("update failed: %v", err)
			}
			resultBytes, err := os.ReadFile(filepath.Join(stageRoot, ".kb", "marketplace.lock"))
			if err != nil {
				t.Fatal(err)
			}
			var result marketplace.Lock
			if err := json.Unmarshal(resultBytes, &result); err != nil {
				t.Fatal(err)
			}
			if _, stillThere := result.Plugins["missing"]; stillThere {
				t.Fatalf("missing local link survived in resulting lock: %#v", result.Plugins)
			}
			if _, ok := result.Plugins["present"]; !ok {
				t.Fatalf("live local link was dropped from resulting lock: %#v", result.Plugins)
			}
		})
	}
}
