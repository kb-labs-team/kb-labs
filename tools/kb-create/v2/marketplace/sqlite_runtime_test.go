package marketplace

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationExercisesExactFrozenPin(t *testing.T) {
	stageRoot := t.TempDir()
	adapterPackage := "@kb-labs/adapters-sqlite"
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, adapterPackage, "2.120.1", "^13.0.3", "13.0.3")
	var invocations int
	runner := func(_ context.Context, invocation toolchain.Invocation) (toolchain.Result, error) {
		invocations++
		if invocation.Tool != "SQLite runtime compatibility" || invocation.Executable != "/usr/bin/node" {
			t.Fatalf("probe invocation = %#v", invocation)
		}
		if invocation.Dir != stageRoot || len(invocation.Args) != 4 || invocation.Args[0] != "-e" {
			t.Fatalf("probe command = %#v", invocation)
		}
		if invocation.Args[2] != filepath.Join(stageRoot, "node_modules", filepath.FromSlash(adapterPackage)) || invocation.Args[3] != "13.0.3" {
			t.Fatalf("probe target/version = %#v", invocation.Args)
		}
		if !strings.Contains(invocation.Args[1], "new Database(':memory:')") ||
			!strings.Contains(invocation.Args[1], "INSERT INTO compatibility_probe") ||
			!strings.Contains(invocation.Args[1], "SELECT value FROM compatibility_probe") {
			t.Fatalf("probe does not perform a real SQLite write/read: %s", invocation.Args[1])
		}
		if !invocation.SafeCaptureOutput {
			t.Fatal("probe output must use safe capture")
		}
		return toolchain.Result{ExitCode: 0, Stdout: `{"ok":true,"version":"13.0.3","value":1}`}, nil
	}
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}}

	if err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", stageRoot, kbHome, request); err != nil {
		t.Fatalf("verify staged SQLite runtime: %v", err)
	}
	if invocations != 1 {
		t.Fatalf("runtime probe invocations = %d, want 1", invocations)
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationResolvesSiblingInPnpmVirtualStore(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required to exercise the staged pnpm resolution layout")
	}
	nodePath, err = filepath.Abs(nodePath)
	if err != nil {
		t.Fatal(err)
	}
	stageRoot := t.TempDir()
	adapterPackage := "@kb-labs/adapters-sqlite"
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, adapterPackage, "2.120.1", "^13.0.3", "13.0.3")

	virtualRoot := filepath.Join(stageRoot, "node_modules", ".pnpm")
	adapterLocator := filepath.Join(virtualRoot, "@kb-labs+adapters-sqlite@2.120.1")
	adapterRoot := filepath.Join(adapterLocator, "node_modules", filepath.FromSlash(adapterPackage))
	driverRoot := filepath.Join(virtualRoot, "better-sqlite3@13.0.3", "node_modules", "better-sqlite3")
	for _, directory := range []string{adapterRoot, driverRoot, filepath.Join(adapterLocator, "node_modules")} {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	adapterManifest, _ := json.Marshal(map[string]any{"name": adapterPackage, "version": adapter.Version, "dependencies": map[string]string{"better-sqlite3": "^13.0.3"}})
	if err := os.WriteFile(filepath.Join(adapterRoot, "package.json"), adapterManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	driverManifest := `{"name":"better-sqlite3","version":"13.0.3"}`
	if err := os.WriteFile(filepath.Join(driverRoot, "package.json"), []byte(driverManifest), 0o600); err != nil {
		t.Fatal(err)
	}
	driverCode := `class Database { exec() {} prepare(sql) { return sql.startsWith('SELECT') ? { get: () => ({ value: 1 }) } : { run() {} }; } close() {} } module.exports = Database;`
	if err := os.WriteFile(filepath.Join(driverRoot, "index.js"), []byte(driverCode), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(driverRoot, filepath.Join(adapterLocator, "node_modules", "better-sqlite3")); err != nil {
		t.Skipf("cannot create pnpm fixture symlinks: %v", err)
	}
	logicalAdapterRoot := filepath.Join(stageRoot, "node_modules", filepath.FromSlash(adapterPackage))
	if err := os.MkdirAll(filepath.Dir(logicalAdapterRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(adapterRoot, logicalAdapterRoot); err != nil {
		t.Skipf("cannot create pnpm adapter symlink: %v", err)
	}
	withoutRealpath := []string{"-e", `const { createRequire } = require('node:module'); const path = require('node:path'); const adapterRoot = process.argv[1]; createRequire(path.join(adapterRoot, 'package.json')).resolve('better-sqlite3');`, logicalAdapterRoot}
	logicalProbe := exec.Command(nodePath, withoutRealpath...)
	logicalProbe.Dir = stageRoot
	logicalOutput, logicalErr := logicalProbe.CombinedOutput()
	if logicalErr == nil || !bytes.Contains(logicalOutput, []byte("MODULE_NOT_FOUND")) {
		t.Fatalf("fixture without realpath = %v / %s; want MODULE_NOT_FOUND", logicalErr, logicalOutput)
	}

	if err := verifyStagedSQLiteRuntime(context.Background(), nil, nodePath, stageRoot, kbHome, BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}}); err != nil {
		t.Fatalf("staged probe failed to resolve sibling dependency in pnpm virtual store: %v", err)
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationFailsClosedWithoutLeakingHostPaths(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-analytics-sqlite", "2.120.1", "^13.0.3", "13.0.3")
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}}
	runner := func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		return toolchain.Result{ExitCode: 1, Stdout: `{"ok":false,"code":"ERR_DLOPEN_FAILED"}`}, errors.New("native loader failed at /private/host/path")
	}

	err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", stageRoot, kbHome, request)
	if err == nil || !strings.Contains(err.Error(), "better-sqlite3@13.0.3") {
		t.Fatalf("staged SQLite error = %v", err)
	}
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || !strings.Contains(diagnostic.Reason, "ERR_DLOPEN_FAILED") {
		t.Fatalf("staged SQLite diagnostic = %#v", diagnostic)
	}
	if strings.Contains(err.Error(), "/private/host/path") || strings.Contains(err.Error(), stageRoot) ||
		strings.Contains(diagnostic.Reason, "/private/host/path") || strings.Contains(diagnostic.Reason, stageRoot) {
		t.Fatalf("staged SQLite error exposed a host path: %v", err)
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationDoesNotRejectPackagesWithoutSQLite(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-fs", "2.120.1", "", "")
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}}
	called := false
	runner := func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		called = true
		return toolchain.Result{}, errors.New("unexpected probe")
	}

	if err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", stageRoot, kbHome, request); err != nil {
		t.Fatalf("verify non-SQLite runtime: %v", err)
	}
	if called {
		t.Fatal("non-SQLite adapter triggered the native compatibility probe")
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationFailsClosedWithoutSealedAdapterArchive(t *testing.T) {
	stageRoot, kbHome := t.TempDir(), t.TempDir()
	adapter := BootstrapAdapterPin{ID: "sqlite", Package: "@kb-labs/adapters-sqlite", Version: "2.120.1", SHA256: strings.Repeat("a", 64), Integrity: "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, 64))}
	called := false
	err := verifyStagedSQLiteRuntime(context.Background(), func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		called = true
		return toolchain.Result{}, errors.New("unexpected runtime probe")
	}, "/usr/bin/node", stageRoot, kbHome, BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}})
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeMarketplaceInstallFailed ||
		!strings.Contains(diagnostic.Message, "no verifiable sealed archive") || !strings.Contains(diagnostic.Hint, "exact adapter archive") {
		t.Fatalf("missing archive diagnostic = %#v", diagnostic)
	}
	if called {
		t.Fatal("runtime probe ran without a verified source for the exact driver version")
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationReportsFrozenLockFailureSeparately(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-sqlite", "2.120.1", "^13.0.3", "14.0.0")
	err := verifyStagedSQLiteRuntime(context.Background(), func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		t.Fatal("runtime probe must not run when the frozen lock violates the adapter range")
		return toolchain.Result{}, nil
	}, "/usr/bin/node", stageRoot, kbHome, BootstrapRequest{Adapters: []BootstrapAdapterPin{adapter}})
	var diagnostic *diag.Diag
	if !errors.As(err, &diagnostic) || diagnostic.Code != contracts.CodeMarketplaceInstallFailed ||
		!strings.Contains(diagnostic.Message, "frozen package lock") || strings.Contains(diagnostic.Message, "no verifiable sealed archive") {
		t.Fatalf("frozen lock diagnostic = %#v", diagnostic)
	}
}

func TestVerifiedSQLitePinFailsClosedWhenStoredArchiveDoesNotMatchSealedIdentity(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-sqlite", "2.120.1", "13.0.3", "13.0.3")
	adapter.Integrity = "sha512-invalid"
	if _, _, err := verifiedSQLitePin(stageRoot, kbHome, adapter); err == nil {
		t.Fatal("verifiedSQLitePin accepted a stored archive that failed sealed SRI")
	}
}

func TestVerifiedSQLitePinUsesFrozenResolutionForArchivedRange(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-sqlite", "2.120.1", "^13.0.3", "13.0.7")
	version, found, err := verifiedSQLitePin(stageRoot, kbHome, adapter)
	if err != nil || !found || version != "13.0.7" {
		t.Fatalf("verified SQLite pin = %q, %t, %v; want frozen 13.0.7", version, found, err)
	}
}

func TestVerifiedSQLitePinUsesFrozenOptionalDependencyResolution(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixtureWithOptional(t, stageRoot, "@kb-labs/adapters-sqlite", "2.120.1", "^13.0.3", "13.0.7", true)
	version, found, err := verifiedSQLitePin(stageRoot, kbHome, adapter)
	if err != nil || !found || version != "13.0.7" {
		t.Fatalf("verified optional SQLite pin = %q, %t, %v; want frozen 13.0.7", version, found, err)
	}
}

func TestVerifiedSQLitePinRejectsFrozenVersionOutsideArchivedRange(t *testing.T) {
	stageRoot := t.TempDir()
	adapter, kbHome := writeSQLiteAdapterFixture(t, stageRoot, "@kb-labs/adapters-sqlite", "2.120.1", "^13.0.3", "14.0.0")
	_, _, err := verifiedSQLitePin(stageRoot, kbHome, adapter)
	var pinError *sqlitePinVerificationError
	if !errors.As(err, &pinError) || pinError.code != "SQLITE_LOCK_INVALID" {
		t.Fatalf("verifiedSQLitePin error = %v, want frozen-lock range rejection", err)
	}
}

func TestMatchesSRIUsesStrongestAlgorithmLikeMarketplaceNpmSource(t *testing.T) {
	content := []byte("verified archive bytes")
	sha1Digest := sha1.Sum(content)
	sha512Digest := sha512.Sum512(content)
	legacySHA1 := "sha1-" + base64.StdEncoding.EncodeToString(sha1Digest[:])
	strongestWrong := "sha512-" + base64.StdEncoding.EncodeToString(make([]byte, len(sha512Digest)))
	if !matchesSRI(content, legacySHA1) {
		t.Fatal("sealed SHA-256 plus a matching legacy SHA-1 SRI should be accepted")
	}
	if matchesSRI(content, legacySHA1+" "+strongestWrong) {
		t.Fatal("a weaker matching SRI must not override a mismatched strongest SRI")
	}
	if !matchesSRI(content, "sha512-"+base64.StdEncoding.EncodeToString(sha512Digest[:])) {
		t.Fatal("matching strongest SHA-512 SRI was rejected")
	}
}

func writeSQLiteAdapterFixture(t *testing.T, stageRoot, name, adapterVersion, dependencyRange, resolvedVersion string) (BootstrapAdapterPin, string) {
	return writeSQLiteAdapterFixtureWithOptional(t, stageRoot, name, adapterVersion, dependencyRange, resolvedVersion, false)
}

func writeSQLiteAdapterFixtureWithOptional(t *testing.T, stageRoot, name, adapterVersion, dependencyRange, resolvedVersion string, optional ...bool) (BootstrapAdapterPin, string) {
	t.Helper()
	optionalDependency := len(optional) != 0 && optional[0]
	dependencies := map[string]string{}
	if dependencyRange != "" {
		dependencies["better-sqlite3"] = dependencyRange
	}
	dependencyField := "dependencies"
	if optionalDependency {
		dependencyField = "optionalDependencies"
	}
	manifest, err := json.Marshal(map[string]any{"name": name, "version": adapterVersion, dependencyField: dependencies})
	if err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	compressed := gzip.NewWriter(&archive)
	writer := tar.NewWriter(compressed)
	if err := writer.WriteHeader(&tar.Header{Name: "package/package.json", Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(manifest))}); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(manifest); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	archiveBytes := archive.Bytes()
	sha := sha256.Sum256(archiveBytes)
	sri := sha512.Sum512(archiveBytes)
	pin := BootstrapAdapterPin{
		ID: "adapter", Package: name, Version: adapterVersion,
		SHA256: hex.EncodeToString(sha[:]), Integrity: "sha512-" + base64.StdEncoding.EncodeToString(sri[:]),
	}
	kbHome := t.TempDir()
	archivePath := filepath.Join(kbHome, "store", "artifacts", "sha256", pin.SHA256+".tgz")
	if err := os.MkdirAll(filepath.Dir(archivePath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(archivePath, archiveBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if dependencyRange != "" {
		adapterReference := "file:../../.kb/v2/cache/packages/" + pin.SHA256 + ".tgz(@kb-labs/sdk@2.120.1)"
		snapshotDependencyField := "dependencies"
		if optionalDependency {
			snapshotDependencyField = "optionalDependencies"
		}
		lock := fmt.Sprintf("lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '%s':\n        specifier: %s\n        version: %s\npackages:\n  'better-sqlite3@%s':\n    resolution:\n      integrity: sha512-driver-integrity\nsnapshots:\n  '%s@%s':\n    %s:\n      better-sqlite3: %s\n", name, adapterVersion, adapterReference, resolvedVersion, name, adapterReference, snapshotDependencyField, resolvedVersion)
		if err := os.WriteFile(filepath.Join(stageRoot, "pnpm-lock.yaml"), []byte(lock), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return pin, kbHome
}
