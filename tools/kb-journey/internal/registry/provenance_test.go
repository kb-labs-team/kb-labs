package registry

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setupCandidateFixture(t *testing.T) (root, commit, tree, indexSHA, releaseDigest string) {
	t.Helper()
	root = t.TempDir()
	commit = strings.Repeat("1", 40)
	tree = strings.Repeat("2", 40)
	releaseDigest = strings.Repeat("f", 64)

	indexBytes := []byte(`{"digest":"` + releaseDigest + `"}`)
	indexPath := filepath.Join(root, filepath.FromSlash(IndexRelative))
	if err := os.MkdirAll(filepath.Dir(indexPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, indexBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	pkgPath := filepath.Join(root, "e2e", "packages", "kb-labs-core.tgz")
	if err := os.MkdirAll(filepath.Dir(pkgPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pkgPath, []byte("tarball-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(indexBytes)
	indexSHA = hex.EncodeToString(sum[:])
	return root, commit, tree, indexSHA, releaseDigest
}

func writeManifestFile(t *testing.T, root string, m Manifest) {
	t.Helper()
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(root, filepath.FromSlash(ManifestRelative))
	if err := os.WriteFile(p, append(data, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestProvenanceCreateAndVerifyWithLoopbackDerivation(t *testing.T) {
	root, commit, tree, indexSHA, releaseDigest := setupCandidateFixture(t)
	ld := &LoopbackDerivation{
		Platform:           "darwin",
		OriginURL:          "http://127.0.0.1:4199",
		RegistryURL:        "http://localhost:4873",
		SourceCommit:       commit,
		ReleaseIndexSHA256: indexSHA,
		DerivedDigest:      strings.Repeat("d", 64),
	}
	m, err := CreateManifest(root, commit, tree, ld)
	if err != nil {
		t.Fatalf("CreateManifest: %v", err)
	}
	writeManifestFile(t, root, m)

	got, err := VerifyManifest(root, VerifyOptions{
		ExpectedCommit:             commit,
		ExpectedTree:               tree,
		ExpectedReleaseIndexSHA256: indexSHA,
		ExpectedReleaseDigest:      releaseDigest,
		ExpectedInventorySHA256:    m.InventorySHA256,
		RequireLoopbackDerivation:  true,
		ExpectedLoopbackOrigin:     "http://127.0.0.1:4199",
	})
	if err != nil {
		t.Fatalf("VerifyManifest: %v", err)
	}
	if got.ReleaseDigest != releaseDigest || got.LoopbackDerivation == nil {
		t.Fatalf("unexpected verified manifest: %+v", got)
	}
}

func TestProvenanceRejectsTamperingAndBadLoopback(t *testing.T) {
	root, commit, tree, indexSHA, _ := setupCandidateFixture(t)
	m, err := CreateManifest(root, commit, tree, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeManifestFile(t, root, m)

	// Missing required loopback derivation.
	if _, err := VerifyManifest(root, VerifyOptions{RequireLoopbackDerivation: true}); err == nil {
		t.Errorf("expected error when loopbackDerivation required but missing")
	}

	// Non-loopback origin rejected.
	if err := ValidateLoopbackDerivation(&LoopbackDerivation{
		Platform:           "darwin",
		OriginURL:          "http://example.com:4199",
		ReleaseIndexSHA256: indexSHA,
	}, indexSHA, ""); err == nil {
		t.Errorf("expected error for non-loopback origin")
	}

	// Tampered artifact file rejected.
	if err := os.WriteFile(filepath.Join(root, "e2e", "packages", "kb-labs-core.tgz"), []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyManifest(root, VerifyOptions{ExpectedCommit: commit, ExpectedTree: tree}); err == nil {
		t.Errorf("expected error for tampered artifact")
	}

	// Restore artifact and add unexpected file.
	_ = os.WriteFile(filepath.Join(root, "e2e", "packages", "kb-labs-core.tgz"), []byte("tarball-bytes"), 0o600)
	_ = os.WriteFile(filepath.Join(root, "e2e", "packages", "extra.tgz"), []byte("extra"), 0o600)
	if _, err := VerifyManifest(root, VerifyOptions{ExpectedCommit: commit, ExpectedTree: tree}); err == nil {
		t.Errorf("expected error for extra unmanifested artifact")
	}
}
