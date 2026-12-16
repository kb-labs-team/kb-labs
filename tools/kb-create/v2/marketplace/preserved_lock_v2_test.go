package marketplace

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
)

func TestSnapshotPreservedEntriesUsesLockAsSourceAndRetainsFullRows(t *testing.T) {
	root := t.TempDir()
	lockDir := filepath.Join(root, ".kb")
	if err := os.MkdirAll(lockDir, 0700); err != nil {
		t.Fatal(err)
	}
	writePackageJSON(t, root, "@example/fs", `{"name":"@example/fs","version":"2.0.0"}`)
	writePackageJSON(t, root, "@example/commit", `{"name":"@example/commit","version":"1.2.3"}`)
	pluginDigest := strings.Repeat("a", 64)
	adapterDigest := strings.Repeat("b", 64)
	lock := `{"schema":"kb.marketplace/3","plugins":{"commit":{"version":"1.2.3","integrity":"sha512-plugin","package":"@example/commit","resolvedPath":"node_modules/@example/commit","source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://registry.npmjs.org","signatureStatus":"unsigned","artifactSha256":"` + pluginDigest + `","primaryKind":"plugin","provides":["cli-command"],"trust":"trusted","enabled":true}},"adapters":{"fs":{"version":"2.0.0","integrity":"sha512-adapter","package":"@example/fs","resolvedPath":"node_modules/@example/fs","source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://registry.npmjs.org","signatureStatus":"unsigned","artifactSha256":"` + adapterDigest + `","managedBy":"release-default","enabled":false},"local":{"source":"local","link":"../../workspace/adapters/local","enabled":true}}}`
	if err := os.WriteFile(filepath.Join(lockDir, "marketplace.lock"), []byte(lock), 0600); err != nil {
		t.Fatal(err)
	}

	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries should not require the platform receipt: %v", err)
	}
	if len(entries) != 3 || entries[0].ID != "commit" || entries[0].ArtifactSHA256 != pluginDigest || entries[1].ID != "fs" || entries[1].Package != "@example/fs" || entries[1].ArtifactSHA256 != adapterDigest || entries[1].Entry.Enabled || entries[2].ID != "local" || entries[2].Entry.Link != "../../workspace/adapters/local" || entries[2].ArtifactSHA256 != "" {
		t.Fatalf("preserved entries = %#v", entries)
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"managedBy":"release-default"`, `"primaryKind":"plugin"`, `"provides":["cli-command"]`, `"trust":"trusted"`, `"link":"../../workspace/adapters/local"`, `"artifactSha256":"` + pluginDigest + `"`} {
		if !strings.Contains(string(encoded), field) {
			t.Fatalf("preserved rows lost %s: %s", field, encoded)
		}
	}
}

func TestSnapshotPreservedEntriesRejectsMissingMarketplaceArchiveDigest(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	writeRaw(t, root, Lock{Schema: Schema, Plugins: map[string]Item{"commit": {Version: "1.2.3", Integrity: "sha512-plugin", Package: "@example/commit", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned", Enabled: true}}})
	if _, err := SnapshotPreservedEntries(root); err == nil {
		t.Fatal("preserved Marketplace lock row without artifactSha256 was accepted")
	} else if !strings.Contains(err.Error(), "Keep this root intact and migrate entries into a fresh root") {
		t.Fatalf("missing digest recovery diagnostic = %v", err)
	}
}

func TestEmptyRollbackMarketplaceSnapshotDoesNotInheritOutgoingEntries(t *testing.T) {
	outgoing := t.TempDir()
	target := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outgoing, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(target, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	writeRaw(t, outgoing, Lock{Schema: Schema, Plugins: map[string]Item{"commit": {
		Version: "1.2.3", Integrity: "sha512-sri", Package: "@example/commit", Source: "marketplace",
		MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned",
		ArtifactSHA256: strings.Repeat("a", 64), Enabled: true,
	}}})
	if err := EnsureMarketplaceLock(target); err != nil {
		t.Fatal(err)
	}
	if err := WriteLock(target, outgoing, nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	lock, err := readLock(target)
	if err != nil {
		t.Fatal(err)
	}
	if len(lock.Plugins) != 0 || len(lock.Adapters) != 0 {
		t.Fatalf("empty target snapshot inherited outgoing Marketplace entries: %#v", lock)
	}
}

func TestSnapshotMarketplacePluginFromExactExtensionStoreEntry(t *testing.T) {
	root := t.TempDir()
	kbHome := t.TempDir()
	t.Setenv(contracts.KBHomeEnv, kbHome)
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	plugin := "@kb-labs/commit"
	version := "1.2.3"
	digest := strings.Repeat("a", 64)
	entryDir := filepath.Join(kbHome, "store", "entries", "@kb-labs+commit@1.2.3")
	if err := os.MkdirAll(filepath.Join(entryDir, "node_modules", "@kb-labs", "commit"), 0700); err != nil {
		t.Fatal(err)
	}
	entry := `{"schema":"kb.store-entry/1","name":"` + plugin + `","version":"` + version + `","integrity":"sha512-sri","artifactSha256":"` + digest + `"}`
	if err := os.WriteFile(filepath.Join(entryDir, "entry.json"), []byte(entry), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(entryDir, "node_modules", "@kb-labs", "commit", "package.json"), []byte(`{"name":"`+plugin+`","version":"`+version+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	writeRaw(t, root, Lock{Schema: Schema, Plugins: map[string]Item{"commit": {
		Version: version, Integrity: "sha512-sri", Package: plugin, Source: "marketplace", MarketplaceSource: "npm",
		MarketplaceSourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned", ArtifactSHA256: digest, Enabled: true,
	}}})
	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries from extension store: %v", err)
	}
	if len(entries) != 1 || entries[0].Package != plugin || entries[0].ArchiveSHA256() != digest {
		t.Fatalf("extension-store Marketplace snapshot = %#v", entries)
	}
}

func TestReleaseDefaultMarkerMustMatchActiveSealedPin(t *testing.T) {
	entry := PreservedEntry{ID: "fs", Kind: "adapter", Package: "@example/fs", ArtifactSHA256: strings.Repeat("b", 64), Entry: Item{Source: "marketplace", Version: "2.0.0", Integrity: "sha512-sri", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", ManagedBy: "release-default"}}
	pin := contracts.MarketplacePackagePin{ID: "fs", Package: "@example/fs", Version: "2.0.0", SHA256: strings.Repeat("b", 64), Integrity: "sha512-sri", Source: contracts.MarketplaceSourcePin{Kind: "npm", URL: "https://registry.npmjs.org"}}
	if err := ValidateReleaseDefaultOwnership([]PreservedEntry{entry}, []contracts.MarketplacePackagePin{pin}); err != nil {
		t.Fatalf("valid release ownership: %v", err)
	}
	pin.SHA256 = strings.Repeat("c", 64)
	if err := ValidateReleaseDefaultOwnership([]PreservedEntry{entry}, []contracts.MarketplacePackagePin{pin}); err == nil {
		t.Fatal("forged release-default marker was accepted without a matching sealed pin")
	}
}
