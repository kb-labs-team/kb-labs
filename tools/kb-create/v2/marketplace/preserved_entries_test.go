package marketplace

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	receiptpkg "github.com/kb-labs/create/v2/receipt"
)

func TestSnapshotPreservedEntriesJoinsMarketplaceLockToExactReceiptPin(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0700); err != nil {
		t.Fatal(err)
	}
	writeRaw(t, root, Lock{Schema: Schema,
		Plugins:  map[string]Item{"commit": {Version: "1.2.3", Integrity: "sha512-plugin", Package: "@example/commit", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", MarketplaceSourceChannel: "ordered", SignatureStatus: "unsigned", Enabled: true}},
		Adapters: map[string]Item{"fs": {Version: "2.0.0", Integrity: "sha512-adapter", ResolvedPath: "node_modules/@example/fs", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", MarketplaceSourceChannel: "ordered", SignatureStatus: "unsigned", Enabled: false}},
	})
	active := contracts.InstallReceipt{Schema: contracts.ReceiptSchema, ID: "active", InstallationID: "installation", CreatedAt: time.Unix(1, 0),
		Plan: contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema},
		MarketplaceInstalls: []contracts.MarketplaceInstallRecord{
			{ID: "commit", Package: "@example/commit", Version: "1.2.3", SHA256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Integrity: "sha512-plugin", PrimaryKind: "plugin", Source: "npm", SourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned"},
			{ID: "fs", Package: "@example/fs", Version: "2.0.0", SHA256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Integrity: "sha512-adapter", PrimaryKind: "adapter", Source: "npm", SourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned"},
		},
	}
	if err := receiptpkg.Write(root, active); err != nil {
		t.Fatal(err)
	}
	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries: %v", err)
	}
	if len(entries) != 2 || entries[0].ID != "commit" || entries[0].Package != "@example/commit" || entries[0].ArtifactSHA256 != "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" || entries[0].Entry.Integrity != "sha512-plugin" || entries[1].ID != "fs" || entries[1].Package != "@example/fs" || entries[1].ArtifactSHA256 != "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" || entries[1].Entry.Enabled {
		t.Fatalf("preserved Marketplace entries = %#v", entries)
	}
}

func TestSnapshotPreservedEntriesFailsClosedOnMissingOrMismatchedReceiptPin(t *testing.T) {
	for name, record := range map[string]contracts.MarketplaceInstallRecord{
		"missing archive digest": {ID: "fs", Package: "@example/fs", Version: "2.0.0", Integrity: "sha512-adapter", PrimaryKind: "adapter", Source: "npm", SourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned"},
		"version mismatch":       {ID: "fs", Package: "@example/fs", Version: "2.1.0", SHA256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Integrity: "sha512-adapter", PrimaryKind: "adapter", Source: "npm", SourceURL: "https://registry.npmjs.org", SignatureStatus: "unsigned"},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			if err := os.MkdirAll(filepath.Join(root, ".kb"), 0700); err != nil {
				t.Fatal(err)
			}
			writeRaw(t, root, Lock{Schema: Schema, Plugins: map[string]Item{}, Adapters: map[string]Item{"fs": {Version: "2.0.0", Integrity: "sha512-adapter", Source: "marketplace", MarketplaceSource: "npm", MarketplaceSourceURL: "https://registry.npmjs.org", MarketplaceSourceChannel: "ordered", SignatureStatus: "unsigned", Enabled: true}}})
			active := contracts.InstallReceipt{Schema: contracts.ReceiptSchema, ID: "active", InstallationID: "installation", Plan: contracts.ResolvedInstallPlan{Schema: contracts.ResolvedPlanSchema}, MarketplaceInstalls: []contracts.MarketplaceInstallRecord{record}}
			if err := receiptpkg.Write(root, active); err != nil {
				t.Fatal(err)
			}
			if _, err := SnapshotPreservedEntries(root); err == nil {
				t.Fatal("SnapshotPreservedEntries accepted an incomplete or mismatched exact pin")
			}
		})
	}
}
