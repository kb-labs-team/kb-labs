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
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/secrets"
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
func TestSelfUpdateLauncherDefaultVerifierRollsBackBrokenBinary(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	// Wrong version emitted by swapped binary triggers mandatory production verifier rollback.
	badBytes := []byte("#!/bin/sh\necho kb-create 9.9.9\n")
	sum := fmt.Sprintf("%x", sha256.Sum256(badBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(badBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	orig := []byte("#!/bin/sh\necho kb-create 2.1.0\n")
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
		// Intentionally leave Verify nil to exercise mandatory production post-swap check.
	})
	if failure == nil || !strings.Contains(failure.Message, "previous binary was restored") {
		t.Fatalf("expected production verifier rollback diagnostic, got %#v", failure)
	}
	if got, _ := os.ReadFile(bin); string(got) != string(orig) {
		t.Fatalf("expected original binary restored, got %q", got)
	}
}

// case: S-214.14
func TestSelfUpdateLauncherRefusesConcurrentDowngrade(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	candidateBytes := []byte("#!/bin/sh\necho kb-create 2.2.0\n")
	sum := fmt.Sprintf("%x", sha256.Sum256(candidateBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(candidateBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	// Simulate another concurrent update having already installed 2.5.0 on disk
	// while this process still believes buildVersion is 2.1.0.
	newerOnDisk := []byte("#!/bin/sh\necho kb-create 2.5.0\n")
	if err := os.WriteFile(bin, newerOnDisk, 0o755); err != nil {
		t.Fatal(err)
	}
	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))
	res, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: sum},
		IndexData:      indexData,
		IndexSignature: indexSig,
		Client:         server.Client(),
	})
	if failure != nil || res.Updated || res.Reason != "already-up-to-date" || res.FromVersion != "2.5.0" {
		t.Fatalf("expected stale candidate refused without downgrade, got res=%#v err=%v", res, failure)
	}
	if got, _ := os.ReadFile(bin); string(got) != string(newerOnDisk) {
		t.Fatalf("newer launcher on disk was overwritten: %q", got)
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
func TestResolveLauncherBinaryUpdateStrictPlatformAndVersion(t *testing.T) {
	source := catalog.Catalog{
		Platforms: []catalog.PlatformBundle{
			{
				Version: "2.2.0",
				Binaries: []catalog.Binary{{
					ID: "kb-create", Version: "2.2.0", OS: runtime.GOOS, Arch: runtime.GOARCH,
					URL: "https://example.invalid/2.2.0/kb-create", SHA256: strings.Repeat("a", 64),
				}},
			},
			{
				Version:            "2.3.0",
				MinLauncherVersion: "2.3.0",
				Binaries: []catalog.Binary{{
					ID: "kb-create", Version: "2.2.5", OS: runtime.GOOS, Arch: runtime.GOARCH,
					URL: "https://example.invalid/2.3.0/kb-create", SHA256: strings.Repeat("b", 64),
				}},
			},
			{
				Version: "2.4.0",
				Binaries: []catalog.Binary{{
					ID: "kb-create", OS: runtime.GOOS, Arch: runtime.GOARCH,
					URL: "https://example.invalid/2.4.0/kb-create", SHA256: strings.Repeat("c", 64),
				}},
			},
		},
	}
	// Never downgrade or self-update dev.
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.5.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected newer launcher 2.5.0 never to downgrade to 2.2.0")
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.2.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected equal launcher 2.2.0 not to trigger self-update")
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "dev", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected dev launcher not to trigger self-update")
	}
	// Never fall back to another platform when explicit platform is missing or empty.
	if _, ok := resolveLauncherBinaryUpdate(source, "", "2.1.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected empty platform version not to fall back to first platform")
	}
	if _, ok := resolveLauncherBinaryUpdate(source, "9.9.9", "2.1.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected unknown explicit platform not to fall back to another platform")
	}
	// Refuse incompatible candidate binary (< platform.minLauncherVersion).
	if _, ok := resolveLauncherBinaryUpdate(source, "2.3.0", "2.1.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected incompatible launcher 2.2.5 < minLauncherVersion 2.3.0 to be rejected")
	}
	// Refuse binary with no authoritative version metadata (never guess from platform.Version).
	if _, ok := resolveLauncherBinaryUpdate(source, "2.4.0", "2.1.0", runtime.GOOS, runtime.GOARCH); ok {
		t.Fatal("expected binary lacking authoritative version metadata to be rejected")
	}
	asset, ok := resolveLauncherBinaryUpdate(source, "2.2.0", "2.1.0", runtime.GOOS, runtime.GOARCH)
	if !ok || asset.Version != "2.2.0" {
		t.Fatalf("expected upgrade 2.1.0 -> 2.2.0, got ok=%v asset=%#v", ok, asset)
	}
}

// case: S-214.14
func TestBareUpdateWithoutIndexFlagRecoversFromMinLauncherVersionAndSignedDefaultIndex(t *testing.T) {
	previousVersion := buildVersion
	t.Cleanup(func() { buildVersion = previousVersion })
	buildVersion = "2.1.0"

	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	_, priv := testLauncherKeyPair(t)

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
	defaultIndexPath := savedReleaseIndex(home)
	if err := os.MkdirAll(filepath.Dir(defaultIndexPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(defaultIndexPath, indexBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	sig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexBytes)))
	if err := os.WriteFile(defaultIndexPath+".sig", sig, 0o600); err != nil {
		t.Fatal(err)
	}
	// Ensure gateway data dir exists cleanly.
	_ = gateway.DataDir(home)

	var gotSigLen int
	var selfUpdateCalls atomic.Int32
	deps := commandDependencies{
		NodeCheck: func() error { return nil },
		SelfUpdate: func(_ context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
			selfUpdateCalls.Add(1)
			gotSigLen = len(opts.IndexSignature)
			return launcherUpdateResult{Updated: true, FromVersion: opts.CurrentVersion, ToVersion: opts.Asset.Version, Path: "/tmp/kb-create"}, nil
		},
	}

	root := t.TempDir()
	// Bare update: Index is intentionally empty!
	_, onlineErr := executeUpdate(context.Background(), updateCommandInput{
		Direct:       directRequest{PlatformRoot: root, PlatformVersion: "2.2.0"},
		RetryCommand: "kb-create update",
	}, deps)
	if onlineErr == nil || onlineErr.Code != contracts.CodeLauncherTooOld {
		t.Fatalf("expected KB_INSTALL_LAUNCHER_TOO_OLD after self-update prompt to rerun, got %#v", onlineErr)
	}
	if selfUpdateCalls.Load() != 1 || gotSigLen == 0 || onlineErr.Meta["launcherUpdated"] != true {
		t.Fatalf("bare update self-update failed: calls=%d sigLen=%d meta=%#v", selfUpdateCalls.Load(), gotSigLen, onlineErr.Meta)
	}

	// Offline bare update: zero self-update calls, clear offline hint.
	selfUpdateCalls.Store(0)
	_, offlineErr := executeUpdate(context.Background(), updateCommandInput{
		Direct:       directRequest{PlatformRoot: root, PlatformVersion: "2.2.0", Offline: true},
		RetryCommand: "kb-create update --offline",
	}, deps)
	if offlineErr == nil || offlineErr.Code != contracts.CodeLauncherTooOld {
		t.Fatalf("expected KB_INSTALL_LAUNCHER_TOO_OLD offline, got %#v", offlineErr)
	}
	if !strings.Contains(strings.ToLower(offlineErr.Hint), "offline") || selfUpdateCalls.Load() != 0 {
		t.Fatalf("offline error hint=%q calls=%d", offlineErr.Hint, selfUpdateCalls.Load())
	}
}

// case: S-214.14
func TestUpdateAlreadyUpToDateStillReconcilesLauncher(t *testing.T) {
	previousVersion := buildVersion
	t.Cleanup(func() { buildVersion = previousVersion })
	buildVersion = "2.1.0"

	inst := newInstallation(t)
	platformRoot := platformRootForTest(t, inst.root)
	cat := testReleaseCatalog(t, "1.0.0")
	cat.Platforms[0].Config = append(cat.Platforms[0].Config, contracts.ConfigRequirement{
		ID: "platform.adapterOptions", Path: "/platform/adapterOptions", Default: `{"serviceTransport":{"services":{}}}`,
	})
	replaced := false
	for i := range cat.Platforms[0].Binaries {
		b := &cat.Platforms[0].Binaries[i]
		if b.ID == "kb-create" && b.OS == runtime.GOOS && b.Arch == runtime.GOARCH {
			b.Version = "2.2.0"
			b.URL = "https://example.invalid/v2.2.0-binaries/kb-create"
			b.SHA256 = strings.Repeat("d", 64)
			b.Filename = "kb-create"
			replaced = true
			break
		}
	}
	if !replaced {
		cat.Platforms[0].Binaries = append(cat.Platforms[0].Binaries, catalog.Binary{
			ID: "kb-create", Version: "2.2.0", OS: runtime.GOOS, Arch: runtime.GOARCH,
			URL: "https://example.invalid/v2.2.0-binaries/kb-create", SHA256: strings.Repeat("d", 64), Filename: "kb-create",
		})
	}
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
	active, err := receipt.Read(platformRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.Plan.ServiceGraph.PlatformVersion = "1.0.0"
	active.Plan.Host = nil
	active.Plan.Request.PlatformRoot = inst.root
	active.Plan.Request.Platform = contracts.VersionSelector{Version: "1.0.0"}
	active.Plan.Request.ServiceProfile = "default"
	active.Plan.PlatformChannel = "stable"
	active.Plan.Artifacts = []contracts.Artifact{{ID: "platform", Kind: "platform", Package: "@kb-labs/platform", Version: "1.0.0", SHA256: strings.Repeat("1", 64), ResolvedFrom: "registry"}}
	if err := receipt.Write(platformRoot, active); err != nil {
		t.Fatal(err)
	}
	store := secrets.Store{PlatformRoot: platformRoot}
	_ = store.Put("installation.id", active.InstallationID)

	var calls atomic.Int32
	deps := commandDependencies{
		NodeCheck: func() error { return nil },
		SelfUpdate: func(_ context.Context, opts launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
			calls.Add(1)
			return launcherUpdateResult{Updated: true, FromVersion: opts.CurrentVersion, ToVersion: opts.Asset.Version, Path: inst.launcher}, nil
		},
	}
	res, failure := executeUpdate(context.Background(), updateCommandInput{
		Index:      indexPath,
		Executable: inst.launcher,
		Direct:     directRequest{PlatformRoot: inst.root, PlatformVersion: "1.0.0", ServiceProfile: "default"},
	}, deps)
	if failure != nil {
		t.Fatalf("executeUpdate already-up-to-date failed: %v", failure)
	}
	if !res.OK || !res.AlreadyUpToDate || calls.Load() != 1 || res.LauncherUpdate == nil || !res.LauncherUpdate.Updated || res.LauncherUpdate.ToVersion != "2.2.0" {
		t.Fatalf("expected alreadyUpToDate with launcher update, got res=%#v calls=%d", res, calls.Load())
	}
	// Verify launcher failure on already-up-to-date preserves AlreadyUpToDate=true and surfaces Error.
	deps.SelfUpdate = func(_ context.Context, _ launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
		return launcherUpdateResult{}, contracts.NewDiag(contracts.CodeOperationFailed, "directory read-only", "fix perms", nil)
	}
	res2, failure2 := executeUpdate(context.Background(), updateCommandInput{
		Index:      indexPath,
		Executable: inst.launcher,
		Direct:     directRequest{PlatformRoot: inst.root, PlatformVersion: "1.0.0", ServiceProfile: "default"},
	}, deps)
	if failure2 != nil || !res2.OK || !res2.AlreadyUpToDate || res2.LauncherUpdate == nil || res2.LauncherUpdate.Updated || res2.LauncherUpdate.Error == "" {
		t.Fatalf("expected preserved alreadyUpToDate with explicit launcher error, got res=%#v err=%v", res2, failure2)
	}
	// Verify CodeRollbackFailed returns nonzero diagnostic WITH preserved platform result, backup path, and recovery hint.
	backupPath := filepath.Join(t.TempDir(), "kb-create.bak")
	deps.SelfUpdate = func(_ context.Context, _ launcherSelfUpdateOptions) (launcherUpdateResult, *diag.Diag) {
		rbDiag := contracts.NewDiag(contracts.CodeRollbackFailed,
			"Updated kb-create binary failed verification and restoring the previous binary also failed; backup preserved at "+backupPath+".",
			"Run `mv -- "+backupPath+" "+inst.launcher+"` to restore the previous binary manually.",
			fmt.Errorf("restore failed"))
		rbDiag.Meta = map[string]any{"snapshot": backupPath}
		return launcherUpdateResult{}, rbDiag
	}
	res3, failure3 := executeUpdate(context.Background(), updateCommandInput{
		Index:      indexPath,
		Executable: inst.launcher,
		Direct:     directRequest{PlatformRoot: inst.root, PlatformVersion: "1.0.0", ServiceProfile: "default"},
	}, deps)
	if failure3 == nil || failure3.Code != contracts.CodeRollbackFailed {
		t.Fatalf("expected CodeRollbackFailed diagnostic, got res=%#v err=%#v", res3, failure3)
	}
	if !res3.OK || !res3.AlreadyUpToDate || res3.LauncherUpdate == nil || res3.LauncherUpdate.Reason != "rollback-failed" {
		t.Fatalf("expected preserved platform result on CodeRollbackFailed, got %#v", res3)
	}
	if failure3.Meta["snapshot"] != backupPath || !strings.Contains(failure3.Hint, backupPath) {
		t.Fatalf("expected backup path and recovery hint preserved, got meta=%#v hint=%q", failure3.Meta, failure3.Hint)
	}
	_ = time.Second
}

// case: S-214.14
func TestSelfUpdateLauncherFailsClosedOnProbeErrorAndUnparseable(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	newBytes := []byte("#!/bin/sh\necho kb-create 2.2.0\n")
	sum := fmt.Sprintf("%x", sha256.Sum256(newBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(newBytes)
	}))
	defer server.Close()

	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))

	for _, tc := range []struct {
		name  string
		probe func(string) (string, error)
	}{
		{name: "probe error", probe: func(string) (string, error) { return "", fmt.Errorf("exec timed out") }},
		{name: "unparseable version", probe: func(string) (string, error) { return "not-a-semver", nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			bin := filepath.Join(dir, "kb-create")
			orig := []byte("#!/bin/sh\necho kb-create 2.1.0\n")
			if err := os.WriteFile(bin, orig, 0o755); err != nil {
				t.Fatal(err)
			}
			if _, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
				Executable: bin, CurrentVersion: "2.1.0",
				Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: sum},
				IndexData:      indexData,
				IndexSignature: indexSig,
				Client:         server.Client(),
				ProbeVersion:   tc.probe,
			}); failure == nil {
				t.Fatalf("%s: expected fail-closed refusal", tc.name)
			}
			if got, _ := os.ReadFile(bin); string(got) != string(orig) {
				t.Fatalf("%s: binary was overwritten despite failed version probe: %q", tc.name, got)
			}
		})
	}
}

// case: S-214.14
func TestSelfUpdateLauncherStaleLockFileDoesNotBlock(t *testing.T) {
	_, priv := testLauncherKeyPair(t)
	newBytes := []byte("#!/bin/sh\necho kb-create 2.2.0\n")
	sum := fmt.Sprintf("%x", sha256.Sum256(newBytes))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(newBytes)
	}))
	defer server.Close()

	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-create")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho kb-create 2.1.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	realBin, err := filepath.EvalSymlinks(bin)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(filepath.Clean(realBin)))
	staleLock := filepath.Join(filepath.Dir(realBin), ".kb-create-self-update-"+fmt.Sprintf("%x", hash[:6])+".lock")
	// Simulate a lockfile left behind after SIGKILL (no live flock held).
	if err := os.WriteFile(staleLock, []byte("999999 self-update\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	indexData := []byte(`{"schema":"kb.create.release-index/v2"}`)
	indexSig := []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, indexData)))

	res, failure := selfUpdateLauncher(context.Background(), launcherSelfUpdateOptions{
		Executable: bin, CurrentVersion: "2.1.0",
		Asset:          launcherAsset{Version: "2.2.0", URL: server.URL + "/bin", SHA256: sum},
		IndexData:      indexData,
		IndexSignature: indexSig,
		Client:         server.Client(),
		LockTimeout:    500 * time.Millisecond,
	})
	if failure != nil || !res.Updated {
		t.Fatalf("stale lockfile blocked self-update: res=%#v err=%v", res, failure)
	}
}

// case: S-214.14
func TestParseLauncherVersionOutputPreservesFullToken(t *testing.T) {
	for _, tc := range []struct {
		raw  string
		want string
	}{
		{"kb-create 2.2.0 (commit abc123)\n", "2.2.0"},
		{"kb-create v2.2.0\n", "2.2.0"},
		{"kb-create 2.2.0-rc.1-\n", "2.2.0-rc.1-"},
		{"kb-create 2.2.0-rc.1- (commit abc123)\n", "2.2.0-rc.1-"},
		{"kb-create 2.2.0-rc.1+build.42\n", "2.2.0-rc.1+build.42"},
		{"kb-create dev\n", "dev"},
		{"2.3.0-alpha.1-\n", "2.3.0-alpha.1-"},
	} {
		got, err := parseLauncherVersionOutput(tc.raw)
		if err != nil || got != tc.want {
			t.Fatalf("parseLauncherVersionOutput(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
	for _, bad := range []string{"", "kb-create", "kb-create not-a-version\n", "unexpected output format\n", "kb-create 01.0.0\n"} {
		if got, err := parseLauncherVersionOutput(bad); err == nil {
			t.Fatalf("parseLauncherVersionOutput(%q) = %q, want error", bad, got)
		}
	}
}
