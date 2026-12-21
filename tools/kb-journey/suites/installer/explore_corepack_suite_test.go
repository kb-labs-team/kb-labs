package installer

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestExploreCorepackSuiteAndHelpers(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	platformRoot := filepath.Join(base, "platform")
	repoRoot := filepath.Join(base, "repo")
	binDir := filepath.Join(platformRoot, "bin")
	corepackPkg := filepath.Join(base, "corepack-pkg")
	fakePathDir := filepath.Join(base, "path-bin")

	for _, d := range []string{
		homeDir,
		filepath.Join(platformRoot, "current", ".kb", "v2"),
		filepath.Join(platformRoot, "state", "package-manager", "corepack", "v1", "pnpm", "10.0.0", "bin"),
		filepath.Join(repoRoot, "tools", "kb-create", "v2", "contracts"),
		binDir,
		filepath.Join(corepackPkg, "dist"),
		fakePathDir,
	} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	_ = os.WriteFile(filepath.Join(platformRoot, "current", ".kb", "v2", "receipt.json"),
		[]byte(`{"marketplaceInstalls":[{"id":"@kb-labs/commit","spec":"@kb-labs/commit@1.2.3","version":"1.2.3","source":"official"}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(repoRoot, "package.json"), []byte(`{"packageManager":"pnpm@10.0.0"}`), 0o600)
	_ = os.WriteFile(filepath.Join(repoRoot, layoutContractRel),
		[]byte(`{"packageManagerStateDirectories":{"installer":{"path":"state/package-manager"}}}`), 0o600)
	_ = os.WriteFile(filepath.Join(platformRoot, "state", "package-manager", "corepack", "v1", "pnpm", "10.0.0", "bin", "pnpm.cjs"),
		[]byte("// pinned pnpm\n"), 0o600)

	_ = os.WriteFile(filepath.Join(corepackPkg, "package.json"), []byte(`{"name":"corepack"}`), 0o600)
	corepackShim := filepath.Join(corepackPkg, "dist", "corepack.js")
	pnpmShim := filepath.Join(corepackPkg, "dist", "pnpm.cjs")
	_ = os.WriteFile(corepackShim, []byte("#!/bin/sh\n"), 0o700)
	_ = os.WriteFile(pnpmShim, []byte("#!/bin/sh\n"), 0o700)
	_ = os.Symlink(corepackShim, filepath.Join(fakePathDir, "corepack"))
	_ = os.Symlink(pnpmShim, filepath.Join(fakePathDir, "pnpm"))

	launcher := filepath.Join(binDir, "kb")
	_ = os.WriteFile(launcher, []byte("#!/bin/sh\necho 'Usage: kb commit [options]'\n"), 0o700)

	suite := NewExploreCorepackSuite(ExploreCorepackConfig{
		PlatformRoot: platformRoot,
		HomeDir:      homeDir,
		RepoRoot:     repoRoot,
		LauncherBin:  launcher,
		Env:          map[string]string{"PATH": fakePathDir},
	})
	if got := len(suite.Steps()); got != 1 {
		t.Fatalf("expected 1 corepack step, got %d", got)
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected corepack suite to pass: %+v", res.Report.Steps)
	}

	// Reject standalone pnpm outside Corepack package.
	standalone := filepath.Join(base, "standalone-pnpm")
	_ = os.WriteFile(standalone, []byte("#!/bin/sh\n"), 0o700)
	if isCorepackPnpmShim(standalone, corepackShim) {
		t.Fatal("expected standalone pnpm not to pass as Corepack shim")
	}
	// Reject forbidden diagnostic in commit --help output.
	if err := assertCommitHelpOutput(0, "Usage: kb commit\nPLUGIN_STORE_MISSING", "", homeDir); err == nil {
		t.Fatal("expected PLUGIN_STORE_MISSING diagnostic to fail")
	}
}

func TestExploreCorepackNormalizeConfigPrefersInjectedEnv(t *testing.T) {
	t.Setenv("KB_PLATFORM_ROOT", "/proc/platform")
	t.Setenv("KB_JOURNEY_REPO_ROOT", "/proc/repo")
	cfg := normalizeExploreCorepackConfig(ExploreCorepackConfig{
		Env: map[string]string{
			"KB_PLATFORM_ROOT":     "/injected/platform",
			"KB_JOURNEY_REPO_ROOT": "/injected/repo",
		},
	})
	if cfg.PlatformRoot != "/injected/platform" || cfg.RepoRoot != "/injected/repo" {
		t.Fatalf("expected injected env to take precedence, got PlatformRoot=%q RepoRoot=%q", cfg.PlatformRoot, cfg.RepoRoot)
	}
}

func TestExploreCorepackNormalizeConfigPrefersVersionedKBShim(t *testing.T) {
	platformRoot := t.TempDir()
	legacyBin := filepath.Join(platformRoot, "bin", "kb")
	versionedBin := filepath.Join(platformRoot, "current", ".kb", "v2", "bin", "kb")
	if err := os.MkdirAll(filepath.Dir(legacyBin), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(versionedBin), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyBin, []byte("#!/bin/sh\n"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(versionedBin, []byte("#!/bin/sh\n"), 0o750); err != nil {
		t.Fatal(err)
	}
	cfg := normalizeExploreCorepackConfig(ExploreCorepackConfig{PlatformRoot: platformRoot})
	if cfg.LauncherBin != versionedBin {
		t.Fatalf("expected LauncherBin=%q, got %q", versionedBin, cfg.LauncherBin)
	}
}

func TestAssertCommitHelpOutputAcceptsClackFormatAndRejectsEmpty(t *testing.T) {
	homeDir := t.TempDir()
	clackHelp := "◆  commit\n│\n│  Pipeline\n│    commit plan create    Generate commit plan from git changes.\n"
	if err := assertCommitHelpOutput(0, clackHelp, "", homeDir); err != nil {
		t.Fatalf("expected clack-formatted commit --help accepted, got: %v", err)
	}
	if err := assertCommitHelpOutput(0, "   \n", "", homeDir); err == nil {
		t.Fatal("expected empty commit --help output rejected")
	}
}
