package engine

import (
	"path/filepath"
	"sort"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

// The repository's own devkit.yaml and package manifests are the real producer of
// task assignments. Every declared task must plan over the real workspace, so a
// task/script mismatch fails here instead of on a hosted runner.
// case: S-179.49
func TestRepositoryTasksPlanOverTheRealWorkspace(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadFile(filepath.Join(root, "devkit.yaml"))
	if err != nil {
		t.Fatalf("load repository devkit.yaml: %v", err)
	}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("load repository workspace: %v", err)
	}
	tasks := make([]string, 0, len(cfg.Tasks))
	for name := range cfg.Tasks {
		tasks = append(tasks, name)
	}
	sort.Strings(tasks)
	for _, task := range tasks {
		if _, err := buildDAG(ws.Packages, []string{task}, cfg, ws); err != nil {
			t.Errorf("repository task %q does not plan: %v", task, err)
		}
	}
}

// case: S-310.4, S-310.5, S-310.6
func TestFrozenRunnerBuildPolicyInRepository(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadFile(filepath.Join(root, "devkit.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, pkg := range ws.Packages {
		if pkg.Name != "github.com/kb-labs/kb-runner" {
			continue
		}
		category, found := cfg.Workspace.FindCategory(pkg.Category)
		if !found || category.BuiltByDefault() {
			t.Fatalf("legacy runner category must be excluded from default builds: %+v", category)
		}
		build := ResolvePackageTaskDef(ws, cfg, "build", pkg)
		if build == nil || !build.ManualOnly || build.Command != "make build" {
			t.Fatalf("legacy runner must retain an explicit, manual-only build: %+v", build)
		}
		for _, name := range []string{"test", "lint", "test:coverage:go"} {
			task := ResolvePackageTaskDef(ws, cfg, name, pkg)
			if task == nil || !task.ManualOnly {
				t.Fatalf("legacy runner %s must remain available only for explicit runs: %+v", name, task)
			}
		}
		return
	}
	t.Fatal("legacy runner must remain discoverable for explicit builds")
}

// case: S-310.8
func TestFrozenRunnerIsNotCheckedAsShippedBinary(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadFile(filepath.Join(root, "devkit.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, check := range cfg.Custom {
		if check.Name != "tool-binaries-fresh" {
			continue
		}
		shipped := false
		for _, category := range check.Categories {
			if category == "internal-tool" {
				t.Fatal("frozen internal tool must not require a committed binary")
			}
			if category == "go-binary" {
				shipped = true
			}
		}
		if !shipped {
			t.Fatal("shipped Go binaries must retain the freshness check")
		}
		return
	}
	t.Fatal("tool-binaries-fresh check is missing")
}
