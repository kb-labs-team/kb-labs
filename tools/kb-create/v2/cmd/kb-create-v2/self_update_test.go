package v2cli

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
)

func testLauncherKeyPair(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", base64.StdEncoding.EncodeToString(pub))
	return pub, priv
}

// case: S-214.14
func TestSelfUpdateLauncherSwapsAtomicallyAndPreservesSymlink(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	newBytes := []byte("#!/bin/sh\necho kb-create 2.2.0\n")
	sum := fmt.Sprintf("%x", sha256.Sum256(newBytes))
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/v2.2.0-binaries/kb-create-test" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(newBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	realBin := filepath.Join(dir, "kb-create-real")
	if err := os.WriteFile(realBin, []byte("#!/bin/sh\necho kb-create 2.1.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(dir, "kb-create")
	if err := os.Symlink(realBin, linkPath); err != nil {
		t.Fatal(err)
	}
	indexData := []byte(`{"schema":"kb.create.release-index/v2","version":"2.2.0"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))

	result, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable:     linkPath,
		CurrentVersion: "2.1.0",
		Asset: launcherAsset{
			Version:   "2.2.0",
			URL:       server.URL + "/v2.2.0-binaries/kb-create-test",
			SHA256:    sum,
			SizeBytes: int64(len(newBytes)),
			Filename:  "kb-create-test",
		},
		IndexData:      indexData,
		IndexSignature: indexSig,
		Client:         server.Client(),
	})
	if failure != nil {
		t.Fatalf("selfUpdateLauncher failed: %v", failure)
	}
	expectedRealBin, err := filepath.EvalSymlinks(realBin)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Updated || result.FromVersion != "2.1.0" || result.ToVersion != "2.2.0" || result.SHA256 != sum || result.Path != expectedRealBin {
		t.Fatalf("unexpected result: %#v", result)
	}
	if hits.Load() != 1 {
		t.Fatalf("download hits = %d, want 1", hits.Load())
	}
	linkTarget, err := os.Readlink(linkPath)
	if err != nil || linkTarget != realBin {
		t.Fatalf("symlink was not preserved: target=%q err=%v", linkTarget, err)
	}
	got, err := os.ReadFile(realBin)
	if err != nil || string(got) != string(newBytes) {
		t.Fatalf("updated binary mismatch: err=%v content=%q", err, got)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp") {
			t.Fatalf("leftover temp/backup file %q in %s", e.Name(), dir)
		}
	}
}

// case: S-214.14
func TestSelfUpdateLauncherRefusesTamperedSignatureAndChecksum(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	newBytes := []byte("new-launcher-bytes")
	goodSum := fmt.Sprintf("%x", sha256.Sum256(newBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("tampered-bytes"))
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	orig := []byte("original-binary")
	if err := os.WriteFile(bin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	badSig := []byte(base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize)))
	goodSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))

	if _, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: goodSum},
		IndexData:      indexData, IndexSignature: badSig, Client: server.Client(),
	}); failure == nil || failure.Code != contracts.CodeReleaseIndexInvalid {
		t.Fatalf("expected signature rejection, got %#v", failure)
	}
	if _, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: goodSum},
		IndexData:      indexData, IndexSignature: nil, Client: server.Client(),
	}); failure == nil || failure.Code != contracts.CodeReleaseIndexInvalid {
		t.Fatalf("expected missing signature rejection, got %#v", failure)
	}
	if _, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: goodSum},
		IndexData:      indexData, IndexSignature: goodSig, Client: server.Client(),
	}); failure == nil || !strings.Contains(failure.Message, "checksum mismatch") {
		t.Fatalf("expected checksum mismatch rejection, got %#v", failure)
	}
	if got, _ := os.ReadFile(bin); string(got) != string(orig) {
		t.Fatalf("binary was corrupted after refused update: %q", got)
	}
}

// case: S-214.14
func TestSelfUpdateLauncherRollsBackOnVerifyFailure(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	newBytes := []byte("broken-launcher")
	sum := fmt.Sprintf("%x", sha256.Sum256(newBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(newBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	orig := []byte("known-good-launcher")
	if err := os.WriteFile(bin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))
	_, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: sum},
		IndexData:      indexData,
		IndexSignature: indexSig,
		Client:         server.Client(),
		Verify:         func(string) error { return fmt.Errorf("smoke check failed") },
	})
	if failure == nil || !strings.Contains(failure.Message, "previous binary was restored") {
		t.Fatalf("expected rollback diagnostic, got %#v", failure)
	}
	if got, _ := os.ReadFile(bin); string(got) != string(orig) {
		t.Fatalf("expected original binary restored, got %q", got)
	}
}

// case: S-214.14
func TestSelfUpdateLauncherRefusesReadOnlyDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory write permissions")
	}
	_, priv := testLauncherKeyPair(t)
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("new"))
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	orig := []byte("orig")
	if err := os.WriteFile(bin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })

	sum := fmt.Sprintf("%x", sha256.Sum256([]byte("new")))
	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))
	_, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: sum},
		IndexData:      indexData,
		IndexSignature: indexSig,
		Client:         server.Client(),
	})
	if failure == nil || !strings.Contains(failure.Message, "not writable") {
		t.Fatalf("expected read-only actionable error, got %#v", failure)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected zero network downloads for read-only dir, got %d", hits.Load())
	}
	if got, _ := os.ReadFile(bin); string(got) != string(orig) {
		t.Fatalf("binary modified on read-only dir: %q", got)
	}
}

// case: S-214.14
func TestSelfUpdateLauncherOfflineAndNoDowngrade(t *testing.T) {
	t.Setenv("KB_CREATE_RELEASE_INDEX_PUBLIC_KEY", "")
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte("new"))
	}))
	defer server.Close()

	res, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: "/nonexistent/kb-create", CurrentVersion: "2.1.0", Offline: true,
		Asset:  launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: strings.Repeat("a", 64)},
		Client: server.Client(),
	})
	if failure != nil || res.Updated || res.Reason != "offline" || hits.Load() != 0 {
		t.Fatalf("offline self-update = %#v err=%v hits=%d", res, failure, hits.Load())
	}

	source := catalog.Catalog{
		Platforms: []catalog.PlatformBundle{{
			Version: "2.2.0",
			Binaries: []catalog.Binary{{
				ID: "kb-create", Version: "2.2.0", OS: runtime.GOOS, Arch: runtime.GOARCH,
				URL: server.URL + "/bin", SHA256: strings.Repeat("a", 64),
			}},
		}},
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.5.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected newer launcher 2.5.0 never to downgrade to 2.2.0")
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.2.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected equal launcher 2.2.0 not to trigger self-update")
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "dev", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected dev launcher not to trigger self-update")
	}
	asset, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.1.0", runtime.GOOS, runtime.GOARCH)
	if !ok || asset.Version != "2.2.0" {
		t.Fatalf("expected upgrade 2.1.0 -> 2.2.0, got ok=%v asset=%#v", ok, asset)
	}
}

// case: S-214.14
func TestUpdateOfflineAndOnlineWhenLauncherTooOld(t *testing.T) {
	previousVersion := buildVersion
	t.Cleanup(func() { buildVersion = previousVersion })
	buildVersion = "2.1.0"

	cat := testReleaseCatalog(t, "2.2.0")
	cat.Platforms[0].MinLauncherVersion = "2.2.0"
	cat.Platforms[0].Binaries = append(cat.Platforms[0].Binaries, catalog.Binary{
		ID: "kb-create", Version: "2.2.0", OS: runtime.GOOS, Arch: runtime.GOARCH,
		URL: "https://example.invalid/v2.2.0-binaries/kb-create", SHA256: strings.Repeat("b", 64), Filename: "kb-create",
	})
	sealed, err := sealTestCatalog(t, cat)
	if err != nil {
		t.Fatal(err)
	}
	indexBytes, err := json.Marshal(sealed)
	if err != nil {
		t.Fatal(err)
	}
	indexPath := filepath.Join(t.TempDir(), "release-index.json")
	if err := os.WriteFile(indexPath, indexBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	var selfUpdateCalls atomic.Int32
	deps := commandDependencies{
		NodeCheck: func() error { return nil },
		SelfUpdate: func(_ context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
			selfUpdateCalls.Add(1)
			return launcherUpdateResult{Updated: true, FromVersion: opts.CurrentVersion, ToVersion: opts.Asset.Version, Path: "/tmp/kb-create"}, nil
		},
	}

	// Offline: zero self-update attempts, clear offline hint.
	_, offlineErr := executeUpdate(context.Background(), updateCommandInput{
		Index: indexPath,
		Direct: directRequest{
			PlatformRoot: root, PlatformVersion: "2.2.0", Offline: true,
		},
		RetryCommand: "kb-create update --offline",
	}, deps)
	if offlineErr == nil || offlineErr.Code != contracts.CodeLauncherTooOld {
		t.Fatalf("expected KB_INSTALL_LAUNCHER_TOO_OLD offline, got %#v", offlineErr)
	}
	if !strings.Contains(strings.ToLower(offlineErr.Hint), "offline") || selfUpdateCalls.Load() != 0 {
		t.Fatalf("offline error hint=%q calls=%d", offlineErr.Hint, selfUpdateCalls.Load())
	}

	// Online: triggers self-update and reports launcherUpdated=true.
	_, onlineErr := executeUpdate(context.Background(), updateCommandInput{
		Index: indexPath,
		Direct: directRequest{
			PlatformRoot: root, PlatformVersion: "2.2.0",
		},
		RetryCommand: "kb-create update",
	}, deps)
	if onlineErr == nil || onlineErr.Code != contracts.CodeLauncherTooOld {
		t.Fatalf("expected KB_INSTALL_LAUNCHER_TOO_OLD after self-update prompt to rerun, got %#v", onlineErr)
	}
	if selfUpdateCalls.Load() != 1 || onlineErr.Meta["launcherUpdated"] != true || onlineErr.Meta["launcherToVersion"] != "2.2.0" {
		t.Fatalf("online self-update metadata mismatch: calls=%d meta=%#v", selfUpdateCalls.Load(), onlineErr.Meta)
	}
}
