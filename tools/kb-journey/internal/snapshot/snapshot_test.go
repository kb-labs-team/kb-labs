package snapshot

import (
	"archive/tar"
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func buildFixtureRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	mustWrite := func(rel, content string, mode os.FileMode) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), mode); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("current/bin/kb", "#!/bin/sh\necho ok\n", 0o755)
	mustWrite("state/kb.config.jsonc", `{"mode":"local"}`+"\n", 0o600)
	// Volatile files that MUST be stripped:
	mustWrite("installer/host/host.pid", "12345\n", 0o600)
	mustWrite("installer/host/control.json", `{"token":"x"}`+"\n", 0o600)
	mustWrite("installer/host/operation.lock", "locked\n", 0o600)
	mustWrite("installer/host/host.log", "old residue\n", 0o600)
	mustWrite("state/logs/app.LOG", "upper log\n", 0o600)
	// Relative symlink preserved.
	if err := os.Symlink("current/bin/kb", filepath.Join(root, "kb-link")); err != nil {
		t.Fatal(err)
	}
	// Unix socket that MUST be stripped (use short /tmp path on macOS sun_path limit).
	sockDir, err := os.MkdirTemp("/tmp", "kbsock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "h.sock")
	ln, err := net.Listen("unix", sockPath)
	if err == nil {
		t.Cleanup(func() { _ = ln.Close() })
		// Move socket into root if possible; skip gracefully on cross-device.
		_ = os.Rename(sockPath, filepath.Join(root, "installer/host/live.sock"))
	}
	return root
}

func TestArchiveCreateRestoreAndStrip(t *testing.T) {
	src := buildFixtureRoot(t)
	work := t.TempDir()
	archivePath := filepath.Join(work, "snap.tar.zst")
	manifestPath := filepath.Join(work, "manifest.json")

	m, err := CreateArchive(context.Background(), src, archivePath, manifestPath, Options{ID: "snap-1"})
	if err != nil {
		t.Fatalf("CreateArchive: %v", err)
	}
	if m.Format != FormatTarZst || m.ID != "snap-1" || m.ArchiveSHA256 == "" {
		t.Fatalf("unexpected manifest: %+v", m)
	}
	for _, mustStrip := range []string{"installer/host/host.pid", "installer/host/control.json", "installer/host/operation.lock", "installer/host/host.log", "state/logs/app.LOG"} {
		if _, ok := m.Files[mustStrip]; ok {
			t.Errorf("volatile file %q should have been stripped", mustStrip)
		}
	}

	dest := filepath.Join(work, "restored")
	// Pre-populate dest to verify atomic swap replaces it cleanly.
	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dest, "stale.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := RestoreArchive(context.Background(), archivePath, manifestPath, dest, Options{}); err != nil {
		t.Fatalf("RestoreArchive: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "stale.txt")); !os.IsNotExist(err) {
		t.Errorf("expected stale.txt to be replaced by atomic swap")
	}
	gotCfg, err := os.ReadFile(filepath.Join(dest, "state/kb.config.jsonc"))
	if err != nil || !strings.Contains(string(gotCfg), `"local"`) {
		t.Fatalf("restored config mismatch: err=%v got=%s", err, gotCfg)
	}
	target, err := os.Readlink(filepath.Join(dest, "kb-link"))
	if err != nil || target != "current/bin/kb" {
		t.Errorf("symlink not preserved: target=%q err=%v", target, err)
	}
	for _, mustAbsent := range []string{"installer/host/host.pid", "installer/host/control.json", "installer/host/operation.lock", "installer/host/host.log", "state/logs/app.LOG", "installer/host/live.sock"} {
		if _, err := os.Lstat(filepath.Join(dest, filepath.FromSlash(mustAbsent))); !os.IsNotExist(err) {
			t.Errorf("expected %q to be absent after restore", mustAbsent)
		}
	}
}

func TestArchiveTamperPreservesExistingDest(t *testing.T) {
	src := buildFixtureRoot(t)
	work := t.TempDir()
	archivePath := filepath.Join(work, "snap.tar.zst")
	manifestPath := filepath.Join(work, "manifest.json")

	if _, err := CreateArchive(context.Background(), src, archivePath, manifestPath, Options{}); err != nil {
		t.Fatal(err)
	}
	// Flip a byte in archive.
	data, _ := os.ReadFile(archivePath)
	data[len(data)/2] ^= 0xff
	_ = os.WriteFile(archivePath, data, 0o600)

	dest := filepath.Join(work, "existing")
	_ = os.MkdirAll(dest, 0o755)
	_ = os.WriteFile(filepath.Join(dest, "keep.txt"), []byte("intact"), 0o600)

	if _, err := RestoreArchive(context.Background(), archivePath, manifestPath, dest, Options{}); err == nil {
		t.Fatalf("expected sha256 mismatch error")
	}
	keep, err := os.ReadFile(filepath.Join(dest, "keep.txt"))
	if err != nil || string(keep) != "intact" {
		t.Fatalf("existing destination corrupted after failed restore: err=%v keep=%q", err, keep)
	}
}

func TestValidateRootCanonicalGuard(t *testing.T) {
	if _, err := ValidateRoot("relative/path", false); err == nil {
		t.Errorf("expected error for relative path")
	}
	if _, err := ValidateRoot("/tmp/not-canonical", true); err == nil {
		t.Errorf("expected canonical root rejection for non-/opt/kb-platform path")
	}
	got, err := ValidateRoot(CanonicalContainerRoot, true)
	if err != nil || !strings.HasSuffix(got, "opt/kb-platform") {
		t.Errorf("expected canonical root accepted, got=%q err=%v", got, err)
	}
}

func TestExtractTarSafeRejectsTraversal(t *testing.T) {
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	_ = tw.WriteHeader(&tar.Header{Name: "../escape.txt", Mode: 0o600, Size: 3})
	_, _ = tw.Write([]byte("bad"))
	_ = tw.Close()

	if _, err := extractTarSafe(t.TempDir(), &buf); err == nil {
		t.Errorf("expected traversal rejection")
	}
}

func TestCoWCloneCreateAndRestore(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("APFS CoW clone test runs on darwin")
	}
	src := buildFixtureRoot(t)
	work := t.TempDir()
	cloneDir := filepath.Join(work, "cow-clone")
	manifestPath := filepath.Join(work, "cow-manifest.json")

	m, err := CreateCoW(context.Background(), src, cloneDir, manifestPath, Options{ID: "cow-1"})
	if err != nil {
		t.Fatalf("CreateCoW: %v", err)
	}
	if m.Format != FormatCoW {
		t.Fatalf("expected format %q, got %q", FormatCoW, m.Format)
	}
	if _, err := os.Lstat(filepath.Join(cloneDir, "installer/host/host.pid")); !os.IsNotExist(err) {
		t.Errorf("expected host.pid stripped from CoW clone")
	}
	dest := filepath.Join(work, "cow-restored")
	if _, err := RestoreCoW(context.Background(), cloneDir, manifestPath, dest, Options{}); err != nil {
		t.Fatalf("RestoreCoW: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dest, "state/kb.config.jsonc"))
	if err != nil || !strings.Contains(string(data), `"local"`) {
		t.Fatalf("cow restore mismatch: err=%v data=%q", err, data)
	}
}
