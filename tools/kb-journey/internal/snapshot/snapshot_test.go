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

	"github.com/kb-labs/clikit/secretstate"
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

func TestIsForbiddenSecretFile(t *testing.T) {
	forbidden := []string{
		"certs/server.key",
		"certs/TLS.KEY",
		".env",
		"app/.env.local",
		"app/.env.production",
		"node_modules/pkg/.secret-state-abc",
	}
	for _, rel := range forbidden {
		if !IsForbiddenSecretFile(rel) {
			t.Errorf("expected %q to be forbidden", rel)
		}
	}
	allowed := []string{
		"state/kb.config.jsonc",
		".env.example",
		"app/.env.sample",
		"app/.env.template",
		"app/.ENV.EXAMPLE",
		"docs/keys.md",
		"versions/2.125.0-canary.c311d9e5f/node_modules/.pnpm/@fastify+reply-from@12.9.2/node_modules/@fastify/reply-from/test/fixtures/fastify.key",
		"node_modules/pkg/.env.test",
	}
	for _, rel := range allowed {
		if IsForbiddenSecretFile(rel) {
			t.Errorf("expected %q to be allowed", rel)
		}
	}
}

func TestSnapshotRejectsForbiddenSecretFiles(t *testing.T) {
	src := buildFixtureRoot(t)
	keyPath := filepath.Join(src, "certs/server.key")
	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, []byte("PRIVATE KEY"), 0o600); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()

	_, err := CreateArchive(context.Background(), src, filepath.Join(work, "snap.tar.zst"), filepath.Join(work, "manifest.json"), Options{})
	if err == nil {
		t.Fatalf("expected CreateArchive to reject certs/server.key")
	}
	if !strings.Contains(err.Error(), "certs/server.key") {
		t.Errorf("expected error to name certs/server.key, got: %v", err)
	}

	_, err = CreateCoW(context.Background(), src, filepath.Join(work, "cow-clone"), filepath.Join(work, "cow-manifest.json"), Options{FallbackToTarZst: true})
	if err == nil {
		t.Fatalf("expected CreateCoW to reject certs/server.key")
	}
	if !strings.Contains(err.Error(), "certs/server.key") {
		t.Errorf("expected error to name certs/server.key, got: %v", err)
	}

	_, err = CreateCopy(context.Background(), src, filepath.Join(work, "copy-snap"), filepath.Join(work, "copy-manifest.json"), Options{})
	if err == nil {
		t.Fatalf("expected CreateCopy to reject certs/server.key")
	}
	if !strings.Contains(err.Error(), "certs/server.key") {
		t.Errorf("expected error to name certs/server.key, got: %v", err)
	}
}

func TestSnapshotRejectsTemporaryPrivateStateFile(t *testing.T) {
	src := buildFixtureRoot(t)
	tempRel := "state/.secret-state-abc"
	if !IsForbiddenSecretFile(tempRel) {
		t.Fatalf("expected %q to be forbidden", tempRel)
	}
	tempPath := filepath.Join(src, filepath.FromSlash(tempRel))
	if err := os.MkdirAll(filepath.Dir(tempPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tempPath, []byte(`{"temp":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()

	_, err := CreateArchive(context.Background(), src, filepath.Join(work, "snap.tar.zst"), filepath.Join(work, "manifest.json"), Options{})
	if err == nil || !strings.Contains(err.Error(), tempRel) {
		t.Fatalf("expected CreateArchive to reject %s, got: %v", tempRel, err)
	}

	_, err = CreateCoW(context.Background(), src, filepath.Join(work, "cow-clone"), filepath.Join(work, "cow-manifest.json"), Options{FallbackToTarZst: true})
	if err == nil || !strings.Contains(err.Error(), tempRel) {
		t.Fatalf("expected CreateCoW to reject %s, got: %v", tempRel, err)
	}

	_, err = CreateCopy(context.Background(), src, filepath.Join(work, "copy-snap"), filepath.Join(work, "copy-manifest.json"), Options{})
	if err == nil || !strings.Contains(err.Error(), tempRel) {
		t.Fatalf("expected CreateCopy to reject %s, got: %v", tempRel, err)
	}
}

func TestCreateCopyWithSanitizeSecrets(t *testing.T) {
	src := buildFixtureRoot(t)
	if _, err := secretstate.EnsureGeneratedRequirementAtRoot(src, "GATEWAY_INTERNAL_SECRET"); err != nil {
		t.Fatalf("EnsureGeneratedRequirementAtRoot: %v", err)
	}
	work := t.TempDir()

	if _, err := CreateCopy(context.Background(), src, filepath.Join(work, "fail-snap"), filepath.Join(work, "fail.manifest.json"), Options{}); err == nil {
		t.Fatalf("expected CreateCopy without SanitizeSecrets to reject generated secret")
	}
	if _, err := CreateCopy(context.Background(), src, filepath.Join(work, "ok-snap"), filepath.Join(work, "ok.manifest.json"), Options{SanitizeSecrets: true}); err != nil {
		t.Fatalf("expected CreateCopy with SanitizeSecrets to succeed, got: %v", err)
	}
}

func TestSnapshotAllowsNodeModulesTestKeyFixture(t *testing.T) {
	src := buildFixtureRoot(t)
	fixturePath := filepath.Join(src, "versions", "2.125.0", "node_modules", "pkg", "test", "fixtures", "fastify.key")
	if err := os.MkdirAll(filepath.Dir(fixturePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fixturePath, []byte("PUBLIC TEST FIXTURE KEY"), 0o644); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	if _, err := CreateCopy(context.Background(), src, filepath.Join(work, "nm-snap"), filepath.Join(work, "nm.manifest.json"), Options{}); err != nil {
		t.Fatalf("expected CreateCopy to allow node_modules test fixture key, got: %v", err)
	}
}
