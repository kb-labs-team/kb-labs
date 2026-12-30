package marketplace

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

func TestSnapshotPreservedEntriesUsesLockAsSourceAndRetainsFullRows(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "platform")
	lockDir := filepath.Join(root, ".kb")
	localDir := filepath.Join(base, "local-adapter")
	if err := os.MkdirAll(lockDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(localDir, 0700); err != nil {
		t.Fatal(err)
	}
	writePackageJSON(t, root, "@example/fs", `{"name":"@example/fs","version":"2.0.0"}`)
	writePackageJSON(t, root, "@example/commit", `{"name":"@example/commit","version":"1.2.3"}`)
	pluginDigest := strings.Repeat("a", 64)
	adapterDigest := strings.Repeat("b", 64)
	lock := `{"schema":"kb.marketplace/3","plugins":{"commit":{"version":"1.2.3","integrity":"sha512-plugin","package":"@example/commit","resolvedPath":"node_modules/@example/commit","source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://registry.npmjs.org","signatureStatus":"unsigned","artifactSha256":"` + pluginDigest + `","primaryKind":"plugin","provides":["cli-command"],"trust":"trusted","enabled":true}},"adapters":{"fs":{"version":"2.0.0","integrity":"sha512-adapter","package":"@example/fs","resolvedPath":"node_modules/@example/fs","source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://registry.npmjs.org","signatureStatus":"unsigned","artifactSha256":"` + adapterDigest + `","managedBy":"release-default","enabled":false},"local":{"source":"local","link":"../local-adapter","enabled":true}}}`
	if err := os.WriteFile(filepath.Join(lockDir, "marketplace.lock"), []byte(lock), 0600); err != nil {
		t.Fatal(err)
	}

	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries should not require the platform receipt: %v", err)
	}
	if len(entries) != 3 || entries[0].ID != "commit" || entries[0].ArtifactSHA256 != pluginDigest || entries[1].ID != "fs" || entries[1].Package != "@example/fs" || entries[1].ArtifactSHA256 != adapterDigest || entries[1].Entry.Enabled || entries[2].ID != "local" || entries[2].Entry.Link != "../local-adapter" || entries[2].ArtifactSHA256 != "" {
		t.Fatalf("preserved entries = %#v", entries)
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"managedBy":"release-default"`, `"primaryKind":"plugin"`, `"provides":["cli-command"]`, `"trust":"trusted"`, `"link":"../local-adapter"`, `"artifactSha256":"` + pluginDigest + `"`} {
		if !strings.Contains(string(encoded), field) {
			t.Fatalf("preserved rows lost %s: %s", field, encoded)
		}
	}
	if strings.Contains(string(encoded), `"integrity":""`) {
		t.Fatalf("local preserved entry emitted empty integrity field: %s", encoded)
	}
}

// case: S-343.3
func TestSnapshotPreservedEntriesOmitsEmptyLocalIntegrityAndSkipsMissingLocalLink(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "platform")
	existingDir := filepath.Join(base, "existing-local")
	if err := os.MkdirAll(filepath.Join(root, ".kb"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(existingDir, 0o700); err != nil {
		t.Fatal(err)
	}
	lock := `{"schema":"kb.marketplace/3","plugins":{"present":{"source":"local","link":"../existing-local","enabled":true},"missing":{"source":"local","link":"../deleted-local","enabled":true}}}`
	if err := os.WriteFile(filepath.Join(root, ".kb", "marketplace.lock"), []byte(lock), 0o600); err != nil {
		t.Fatal(err)
	}

	entries, err := SnapshotPreservedEntries(root)
	if err != nil {
		t.Fatalf("SnapshotPreservedEntries should skip missing local dir instead of failing: %v", err)
	}
	if len(entries) != 1 || entries[0].ID != "present" || entries[0].Entry.Link != "../existing-local" {
		t.Fatalf("preserved entries = %#v, want only present", entries)
	}
	encoded, err := json.Marshal(entries[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), `"integrity"`) {
		t.Fatalf("local entry without SRI integrity should omit integrity field, got: %s", encoded)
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

func generateTestEd25519PEM(t *testing.T) string {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

// Regression for P0-1: real Ed25519 CRLF historical fingerprint migrates to canonical LF+\n
// ONLY when the exact same key is configured for that canonical Registry URL.
func TestHistoricalCRLFFingerprintMigrationVerifiesExactKeyAndFailsClosed(t *testing.T) {
	keyPEM := generateTestEd25519PEM(t)
	otherKeyPEM := generateTestEd25519PEM(t)
	canonicalFP := contracts.Ed25519KeyFingerprint(keyPEM)
	otherFP := contracts.Ed25519KeyFingerprint(otherKeyPEM)
	historical := contracts.Ed25519HistoricalFingerprints(keyPEM)
	crlfWithNL := historical[2]

	const regURL = "https://api.kblabs.ru/api/v1/registry"
	otherURL := "https://other.example.test/api/v1/registry"

	expected := Item{
		Version:                         "1.0.0",
		Integrity:                       "sha512-x",
		ResolvedPath:                    "node_modules/@kb-labs/signed-plugin",
		Package:                         "@kb-labs/signed-plugin",
		Source:                          "marketplace",
		MarketplaceSource:               "registry",
		MarketplaceSourceURL:            regURL,
		MarketplaceSourceChannel:        "ordered",
		MarketplaceSourceKeyFingerprint: crlfWithNL,
		SignatureStatus:                 "verified",
		ArtifactSHA256:                  strings.Repeat("a", 64),
		Enabled:                         true,
	}
	actualCanonical := expected
	actualCanonical.MarketplaceSourceKeyFingerprint = canonicalFP

	stage := t.TempDir()
	writePackageJSON(t, stage, "@kb-labs/signed-plugin", `{"name":"@kb-labs/signed-plugin","version":"1.0.0"}`)
	if err := os.MkdirAll(filepath.Join(stage, ".kb"), 0o700); err != nil {
		t.Fatal(err)
	}
	lockBytes, err := json.Marshal(Lock{
		Schema:  Schema,
		Plugins: map[string]Item{"signed": actualCanonical},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), lockBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	req := BootstrapRequest{
		Schema: BootstrapSchema,
		PreservedEntries: []PreservedEntry{{
			ID: "signed", Kind: "plugin", Package: "@kb-labs/signed-plugin",
			Entry: expected, ArtifactSHA256: expected.ArtifactSHA256,
		}},
	}
	keys := collectConfiguredRegistryKeys(stage, &contracts.MarketplaceSources{
		RegistryURL:      regURL,
		SigningPublicKey: keyPEM,
	}, nil)
	if err := verifyStagedBootstrapStateWithKeys(stage, req, keys); err != nil {
		t.Fatalf("expected verified CRLF->canonical migration to succeed, got: %v", err)
	}
	// Wrong URL must FAIL CLOSED.
	wrongURLKeys := collectConfiguredRegistryKeys(stage, &contracts.MarketplaceSources{
		RegistryURL:      otherURL,
		SigningPublicKey: keyPEM,
	}, nil)
	if err := verifyStagedBootstrapStateWithKeys(stage, req, wrongURLKeys); err == nil {
		t.Fatal("expected fingerprint migration for different Registry URL to fail closed")
	}
	// Different key must FAIL CLOSED.
	actualOther := expected
	actualOther.MarketplaceSourceKeyFingerprint = otherFP
	otherLockBytes, err := json.Marshal(Lock{
		Schema:  Schema,
		Plugins: map[string]Item{"signed": actualOther},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stage, ".kb", "marketplace.lock"), otherLockBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyStagedBootstrapStateWithKeys(stage, req, keys); err == nil {
		t.Fatal("expected mismatched signing key fingerprint to fail closed")
	}
}

// Regression for P1-2 & P1-8: propagate allowlisted Registry diagnostic fields through
// bootstrapInstallFailure -> contracts.MarketplaceInstallDiagnostic -> JSON, and reserve
// KB_CREATE_INTERNAL_REGISTRY_PUBLIC_KEY in bootstrapEnvironment.
func TestMachineBootstrapperPropagatesRegistryDiagnosticsAndReservesInternalEnv(t *testing.T) {
	keyPEM := generateTestEd25519PEM(t)
	t.Setenv(contracts.InternalMarketplaceRegistryPublicKeyEnv, "HOST_SPOOF_MUST_NOT_LEAK")

	stage := t.TempDir()
	entrypoint := filepath.Join(stage, "node_modules", "@kb-labs", "marketplace-app", "dist", "bin.js")
	if err := os.MkdirAll(filepath.Dir(entrypoint), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entrypoint, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	var capturedEnv []string
	bootstrapper := MachineBootstrapper{
		NodePath:     "/usr/bin/node",
		PnpmScript:   "/opt/corepack/pnpm.cjs",
		MutationLock: MutationLockToken{Path: filepath.Join(stage, "guard"), Token: strings.Repeat("d", 48)},
		MarketplaceSources: &contracts.MarketplaceSources{
			RegistryURL:      "https://api.kblabs.ru/api/v1/registry",
			SigningPublicKey: keyPEM,
		},
		Runner: func(_ context.Context, inv toolchain.Invocation) (toolchain.Result, error) {
			capturedEnv = append([]string(nil), inv.Env...)
			return toolchain.Result{Stdout: `{
				"ok": false,
				"error": {
					"code": "KB_RUNTIME_INPUT_INVALID",
					"message": "Registry source missing",
					"details": {
						"reason": "REGISTRY_KEY_MISMATCH",
						"packageId": "@kb-labs/signed-plugin",
						"version": "1.2.3",
						"expectedSource": {"kind": "registry", "url": "https://user:secret@api.kblabs.ru/api/v1/registry?token=leak#frag"},
						"configuredSources": [{"kind": "npm", "url": "https://registry.npmjs.org"}]
					}
				}
			}`}, nil
		},
	}
	_, err := bootstrapper.Bootstrap(context.Background(), stage, []contracts.MarketplacePackagePin{{ID: "p", Package: "@kb-labs/signed-plugin", Version: "1.2.3"}}, nil, nil, nil)
	if err == nil {
		t.Fatal("expected bootstrap error")
	}
	wantEnv := contracts.InternalMarketplaceRegistryPublicKeyEnv + "=" + keyPEM
	found := false
	for _, item := range capturedEnv {
		if strings.Contains(item, "HOST_SPOOF_MUST_NOT_LEAK") {
			t.Fatal("host env spoofed reserved internal key env var")
		}
		if item == wantEnv {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected %s with canonical PEM in bootstrap env", contracts.InternalMarketplaceRegistryPublicKeyEnv)
	}
	diagErr := contracts.MarketplaceInstallDiagnostic("@kb-labs/signed-plugin", "registry", err)
	encoded, marshalErr := json.Marshal(diagErr)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}
	raw := string(encoded)
	for _, forbidden := range []string{"user:secret", "token=leak", "#frag"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("diagnostic JSON leaked unredacted URL part %q: %s", forbidden, raw)
		}
	}
	if diagErr.Meta["reason"] != "REGISTRY_KEY_MISMATCH" || diagErr.Meta["packageId"] != "@kb-labs/signed-plugin" || diagErr.Meta["version"] != "1.2.3" {
		t.Fatalf("diagnostic Meta missing Registry fields: %#v", diagErr.Meta)
	}
	expectedSrc, ok := diagErr.Meta["expectedSource"].(map[string]string)
	if !ok || expectedSrc["kind"] != "registry" || expectedSrc["url"] != "https://api.kblabs.ru/api/v1/registry" {
		t.Fatalf("expectedSource = %#v", diagErr.Meta["expectedSource"])
	}
	configured, ok := diagErr.Meta["configuredSources"].([]map[string]string)
	if !ok || len(configured) != 1 || configured[0]["kind"] != "npm" {
		t.Fatalf("configuredSources = %#v", diagErr.Meta["configuredSources"])
	}
}
