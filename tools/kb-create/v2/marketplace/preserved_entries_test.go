package marketplace

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSnapshotPreservedEntriesReadsExactDigestFromMarketplaceLock(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	writePackageJSON(t, root, "@example/fs", `{"name":"@example/fs","version":"2.0.0"}`)
	writePackageJSON(t, root, "@example/commit", `{"name":"@example/commit","version":"1.2.3"}`)
	writeRaw(t, root, Lock{Schema: Schema,
		Plugins:  map[string]Item{"commit": {Version: "1.2.3", Integrity: "sha512-plugin", Package: "@example/commit", ResolvedPath: "node_modules/@example/commit", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", MarketplaceSourceChannel: "ordered", SignatureStatus: "unsigned", ArtifactSHA256: strings.Repeat("a", 64), Enabled: true}},
		Adapters: map[string]Item{"fs": {Version: "2.0.0", Integrity: "sha512-adapter", ResolvedPath: "node_modules/@example/fs", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", MarketplaceSourceChannel: "ordered", SignatureStatus: "unsigned", ArtifactSHA256: strings.Repeat("b", 64), Enabled: false}},
	})
	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries: %v", err)
	}
	if len(entries) != 2 || entries[0].ID != "commit" || entries[0].Package != "@example/commit" || entries[0].ArtifactSHA256 != strings.Repeat("a", 64) || entries[0].Entry.Integrity != "sha512-plugin" || entries[1].ID != "fs" || entries[1].Package != "@example/fs" || entries[1].ArtifactSHA256 != strings.Repeat("b", 64) || entries[1].Entry.Enabled {
		t.Fatalf("preserved Marketplace entries = %#v", entries)
	}
}
