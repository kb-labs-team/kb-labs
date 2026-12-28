package versionroot

import (
	"os"
	"path/filepath"
	"testing"
)

// case: S-025.13
func TestValidateFastSkipsDeepNodeModulesAndStoreWalk(t *testing.T) {
	root := filepath.Join(t.TempDir(), "install")
	layout, active := initialLayout(t, root, "1.0.0")

	// Place a symlink escaping the install root deep inside node_modules/.
	// ValidateStructure()/Validate() (used by doctor / --deep / install) MUST catch it,
	// while ValidateStructureFast()/ValidateFast() MUST NOT walk node_modules/.
	outside := t.TempDir()
	escapeFile := filepath.Join(outside, "escape.js")
	if err := os.WriteFile(escapeFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	deepDir := filepath.Join(active, "node_modules", "@kb-labs", "huge-dep", "dist")
	if err := os.MkdirAll(deepDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(escapeFile, filepath.Join(deepDir, "bad-link.js")); err != nil {
		t.Fatal(err)
	}

	if err := layout.ValidateStructureFast(); err != nil {
		t.Fatalf("ValidateStructureFast should skip deep node_modules walk, got: %v", err)
	}
	if err := layout.ValidateFast(); err != nil {
		t.Fatalf("ValidateFast should skip deep node_modules walk, got: %v", err)
	}
	if err := layout.ValidateStructure(); err == nil {
		t.Fatal("ValidateStructure must still detect escaping symlink inside node_modules")
	}
	if err := layout.Validate(); err == nil {
		t.Fatal("Validate must still detect escaping symlink inside node_modules")
	}
}

// case: S-025.13
func TestValidateStructureFastRejectsSymlinkedCriticalIdentityFiles(t *testing.T) {
	root := filepath.Join(t.TempDir(), "install")
	layout, _ := initialLayout(t, root, "1.0.0")

	outside := t.TempDir()
	fakeMeta := filepath.Join(outside, "layout.json")
	origMeta, err := os.ReadFile(layout.metadataPath())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fakeMeta, origMeta, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(layout.metadataPath()); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(fakeMeta, layout.metadataPath()); err != nil {
		t.Fatal(err)
	}
	if err := layout.ValidateStructureFast(); err == nil {
		t.Fatal("ValidateStructureFast must reject symlinked critical metadata file")
	}
}
