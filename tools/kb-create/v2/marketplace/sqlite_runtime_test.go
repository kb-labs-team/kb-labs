package marketplace

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/toolchain"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationExercisesExactPinnedModule(t *testing.T) {
	stageRoot := t.TempDir()
	adapterPackage := "@kb-labs/adapters-sqlite"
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
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{{
		Package:             adapterPackage,
		RuntimeDependencies: []contracts.RuntimeDependency{{Package: "better-sqlite3", Version: "13.0.3"}},
	}}}

	if err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", stageRoot, request); err != nil {
		t.Fatalf("verify staged SQLite runtime: %v", err)
	}
	if invocations != 1 {
		t.Fatalf("runtime probe invocations = %d, want 1", invocations)
	}
}

// case: S-348.8
func TestStagedSQLiteRuntimeVerificationFailsClosedWithoutLeakingHostPaths(t *testing.T) {
	stageRoot := t.TempDir()
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{{
		Package:             "@kb-labs/adapters-analytics-sqlite",
		RuntimeDependencies: []contracts.RuntimeDependency{{Package: "better-sqlite3", Version: "13.0.3"}},
	}}}
	runner := func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		return toolchain.Result{ExitCode: 1, Stdout: `{"ok":false,"code":"ERR_DLOPEN_FAILED"}`}, errors.New("native loader failed at /private/host/path")
	}

	err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", stageRoot, request)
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
	request := BootstrapRequest{Adapters: []BootstrapAdapterPin{{
		Package:             "@kb-labs/adapters-fs",
		RuntimeDependencies: []contracts.RuntimeDependency{{Package: "@kb-labs/shared-contracts", Version: "2.0.0"}},
	}}}
	called := false
	runner := func(_ context.Context, _ toolchain.Invocation) (toolchain.Result, error) {
		called = true
		return toolchain.Result{}, errors.New("unexpected probe")
	}

	if err := verifyStagedSQLiteRuntime(context.Background(), runner, "/usr/bin/node", t.TempDir(), request); err != nil {
		t.Fatalf("verify non-SQLite runtime: %v", err)
	}
	if called {
		t.Fatal("non-SQLite adapter triggered the native compatibility probe")
	}
}
