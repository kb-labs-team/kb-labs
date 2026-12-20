package engine

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/kb-labs/devkit/internal/cache"
	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

// makeWS builds a minimal Workspace from a slice of package names.
// Packages are in the order provided — workspace order is preserved.
func makeWS(names ...string) *workspace.Workspace {
	pkgs := make([]workspace.Package, len(names))
	for i, n := range names {
		pkgs[i] = workspace.Package{Name: n, Dir: "/fake/" + n}
	}
	return &workspace.Workspace{Root: "/fake", Packages: pkgs}
}

func TestDirtyPackagesIncludesNeverBuilt(t *testing.T) {
	cacheRoot := filepath.Join(t.TempDir(), ".kb", "devkit")
	ws := makeWS("@kb/app")

	got, err := DirtyPackages(ws, &config.DevkitConfig{Tasks: map[string]config.TaskConfig{"build": {{Command: "true"}}}}, []string{"build"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "@kb/app" {
		t.Fatalf("DirtyPackages = %v, want [@kb/app] (no state file = dirty)", got)
	}
}

func TestDirtyPackagesExcludesCleanState(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceRoot(t, root, []string{"packages/*"})
	pkgDir := filepath.Join(root, "packages", "app")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"name":"@kb/app"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	initTrackedFixture(t, root)
	cacheRoot := filepath.Join(root, ".kb", "devkit")
	states := cache.NewStateStore(cacheRoot)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{Name: "app", Category: config.CategoryConfig{Match: []string{"packages/app"}, Preset: "node-lib"}}}}, Tasks: map[string]config.TaskConfig{"build": {{Command: "true"}}}}
	def := TaskDef{Name: "build", Command: "true", Cache: true}
	ws := mustWorkspace(t, root, cfg)
	global, owned, dependencies, err := workspaceInputDigests(ws)
	if err != nil {
		t.Fatal(err)
	}
	inputHash, err := hashTaskInputs(ws.Packages[0], def, nil, cache.RuntimeFingerprint(), global, owned["@kb/app"], dependencies["@kb/app"])
	if err != nil {
		t.Fatal(err)
	}
	if err := states.SetClean("@kb/app", "build", inputHash); err != nil {
		t.Fatalf("SetClean: %v", err)
	}

	got, err := DirtyPackages(ws, cfg, []string{"build"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("DirtyPackages = %v, want [] (state is CLEAN)", got)
	}
}

func TestDirtyPackagesIncludesDirtyState(t *testing.T) {
	cacheRoot := filepath.Join(t.TempDir(), ".kb", "devkit")
	states := cache.NewStateStore(cacheRoot)
	if err := states.SetDirty("@kb/app", "build", "last_run_failed"); err != nil {
		t.Fatalf("SetDirty: %v", err)
	}
	ws := makeWS("@kb/app")

	got, err := DirtyPackages(ws, &config.DevkitConfig{Tasks: map[string]config.TaskConfig{"build": {{Command: "true"}}}}, []string{"build"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "@kb/app" {
		t.Fatalf("DirtyPackages = %v, want [@kb/app] (state is DIRTY)", got)
	}
}

func TestDirtyPackagesSchedulesTaskWhenInputHashCannotBeRead(t *testing.T) {
	root := t.TempDir()
	pkgDir := filepath.Join(root, "packages", "app")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"name":"@kb/app"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	initTrackedFixture(t, root)
	cacheRoot := filepath.Join(root, ".kb", "devkit")
	if err := cache.NewStateStore(cacheRoot).SetClean("@kb/app", "build", "last-successful-hash"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(pkgDir, "package.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(pkgDir); err != nil {
		t.Fatal(err)
	}
	ws := &workspace.Workspace{Root: root, Packages: []workspace.Package{{Name: "@kb/app", Dir: pkgDir}}}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{"build": {{Command: "true"}}}}

	got, err := DirtyPackages(ws, cfg, []string{"build"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "@kb/app" {
		t.Fatalf("DirtyPackages after input hash read error = %v, want [@kb/app] so Executor can report it", got)
	}
}

func TestDirtyPackagesAllTasksMustBeClean(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceRoot(t, root, []string{"packages/*"})
	pkgDir := filepath.Join(root, "packages", "app")
	if err := os.MkdirAll(pkgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "package.json"), []byte(`{"name":"@kb/app"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	initTrackedFixture(t, root)
	cacheRoot := filepath.Join(root, ".kb", "devkit")
	states := cache.NewStateStore(cacheRoot)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{Name: "app", Category: config.CategoryConfig{Match: []string{"packages/app"}, Preset: "node-lib"}}}}, Tasks: map[string]config.TaskConfig{"build": {{Command: "true"}}, "test": {{Command: "true"}}}}
	ws := mustWorkspace(t, root, cfg)
	global, owned, dependencies, err := workspaceInputDigests(ws)
	if err != nil {
		t.Fatal(err)
	}
	buildHash, err := hashTaskInputs(ws.Packages[0], *ResolveTaskDef(cfg, "build", ""), nil, cache.RuntimeFingerprint(), global, owned[ws.Packages[0].Name], dependencies[ws.Packages[0].Name])
	if err != nil {
		t.Fatal(err)
	}
	testHash, err := hashTaskInputs(ws.Packages[0], *ResolveTaskDef(cfg, "test", ""), nil, cache.RuntimeFingerprint(), global, owned[ws.Packages[0].Name], dependencies[ws.Packages[0].Name])
	if err != nil {
		t.Fatal(err)
	}
	// build is clean but test is dirty
	if err := states.SetClean("@kb/app", "build", buildHash); err != nil {
		t.Fatalf("SetClean build: %v", err)
	}
	if err := states.SetDirty("@kb/app", "test", "last_run_failed"); err != nil {
		t.Fatalf("SetDirty test: %v", err)
	}
	got, err := DirtyPackages(ws, cfg, []string{"build", "test"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "@kb/app" {
		t.Fatalf("DirtyPackages = %v, want [@kb/app] (test task is DIRTY)", got)
	}

	// Now fix test state — both clean → excluded
	if err := states.SetClean("@kb/app", "test", testHash); err != nil {
		t.Fatalf("SetClean test: %v", err)
	}
	got2, err := DirtyPackages(ws, cfg, []string{"build", "test"}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got2) != 0 {
		t.Fatalf("DirtyPackages = %v, want [] (all tasks CLEAN)", got2)
	}
}

func initTrackedFixture(t *testing.T, root string) {
	t.Helper()
	for _, args := range [][]string{{"init", "--quiet"}, {"add", "--all"}} {
		command := exec.Command("git", append([]string{"-C", root}, args...)...)
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, output)
		}
	}
}

func TestDirtyPackagesEmptyTasks(t *testing.T) {
	cacheRoot := filepath.Join(t.TempDir(), ".kb", "devkit")
	ws := makeWS("@kb/app")

	got, err := DirtyPackages(ws, nil, []string{}, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 0 {
		t.Fatalf("DirtyPackages with empty tasks = %v, want []", got)
	}
}

func TestDirtyPackagesDetectsChangedAndMissingOutputs(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceRoot(t, root, []string{"packages/*"})
	pkgDir := filepath.Join(root, "packages", "app")
	writeFile(t, filepath.Join(pkgDir, "package.json"), `{"name":"@kb/app"}`)
	writeFile(t, filepath.Join(pkgDir, "input.txt"), "original")
	initTrackedFixture(t, root)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{Name: "app", Category: config.CategoryConfig{Match: []string{"packages/app"}, Preset: "node-lib"}}}}, Tasks: map[string]config.TaskConfig{"build": {{Command: "cp input.txt out.txt", Outputs: []string{"out.txt"}}}}}
	ws := mustWorkspace(t, root, cfg)
	cacheRoot := filepath.Join(root, ".kb", "devkit")
	store, err := cache.NewLocalStore(cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	executor := NewExecutor(store, cache.NewManifestStore(cacheRoot), cache.NewStateStore(cacheRoot), root, cacheRoot, false)
	executor.globalInputDigest, executor.ownedInputDigests, executor.dependencyDigests, err = workspaceInputDigests(ws)
	if err != nil {
		t.Fatal(err)
	}
	def := ResolvePackageTaskDef(ws, cfg, "build", ws.Packages[0])
	if result := executor.Run(ws.Packages[0], *def, false, nil); !result.OK {
		t.Fatalf("build: %+v", result)
	}
	for _, content := range []string{"modified", ""} {
		if content == "" {
			if err := os.Remove(filepath.Join(pkgDir, "out.txt")); err != nil {
				t.Fatal(err)
			}
		} else {
			writeFile(t, filepath.Join(pkgDir, "out.txt"), content)
		}
		got, err := DirtyPackages(ws, cfg, []string{"build"}, cacheRoot)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("changed output %q: got %v, want package selected", content, got)
		}
		if result := executor.Run(ws.Packages[0], *def, false, nil); !result.OK {
			t.Fatalf("restore: %+v", result)
		}
		restored, err := os.ReadFile(filepath.Join(pkgDir, "out.txt"))
		if err != nil || string(restored) != "original" {
			t.Fatalf("restored output = %q, error %v; want original", restored, err)
		}
	}
}

func TestWorkspaceInputDigestsExcludesNonBuildGlobalInputs(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceRoot(t, root, []string{"packages/*"})
	pkgDir := filepath.Join(root, "packages", "app")
	writeFile(t, filepath.Join(pkgDir, "package.json"), `{"name":"@kb/app"}`)
	writeFile(t, filepath.Join(pkgDir, "README.md"), "# app\n")

	ignoredPaths := []struct {
		rel      string
		original string
		updated  string
	}{
		{".github/workflows/foo.yml", "name: ci\n", "name: ci-updated\n"},
		{"docs/foo.md", "# doc\n", "# doc updated\n"},
		{".agents/skills/x/SKILL.md", "# skill\n", "# skill updated\n"},
		{".claude/settings.json", `{"a":1}`, `{"a":2}`},
		{"README.md", "# root\n", "# root updated\n"},
		{"AGENTS.md", "# agents\n", "# agents updated\n"},
		{"CLAUDE.md", "@AGENTS.md\n", "@AGENTS.md\n# edit\n"},
		{"GEMINI.md", "@AGENTS.md\n", "@AGENTS.md\n# edit\n"},
		{"CHANGELOG.md", "# changes\n", "# changes updated\n"},
	}
	includedPaths := []struct {
		rel      string
		original string
		updated  string
	}{
		{"pnpm-lock.yaml", "lockfileVersion: 9\n", "lockfileVersion: 9\n# edit\n"},
		{"devkit.yaml", "schemaVersion: 2\n", "schemaVersion: 2\n# edit\n"},
		{"tsconfig.base.json", `{"compilerOptions":{"strict":true}}`, `{"compilerOptions":{"strict":false}}`},
		{"package.json", `{"workspaces":["packages/*"]}`, `{"workspaces":["packages/*"],"private":true}`},
		{"scripts/build-helper.mjs", "export const v = 1\n", "export const v = 2\n"},
		{".github-extra/config.yml", "a: 1\n", "a: 2\n"},
		{"docs-site/config.ts", "export const a = 1\n", "export const a = 2\n"},
	}
	for _, entry := range append(append([]struct{ rel, original, updated string }{}, ignoredPaths...), includedPaths...) {
		writeFile(t, filepath.Join(root, filepath.FromSlash(entry.rel)), entry.original)
	}
	initTrackedFixture(t, root)

	cfg := &config.DevkitConfig{
		Workspace: config.WorkspaceConfig{
			Categories: []config.NamedCategory{
				{Name: "app", Category: config.CategoryConfig{Match: []string{"packages/app"}, Preset: "node-lib"}},
			},
		},
	}
	ws := mustWorkspace(t, root, cfg)

	// TrackedFileOwnership must still report non-build paths intact.
	unowned, _, tracked, err := ws.TrackedFileOwnership()
	if err != nil {
		t.Fatal(err)
	}
	unownedSet := make(map[string]bool, len(unowned))
	for _, p := range unowned {
		unownedSet[filepath.Clean(p)] = true
	}
	for _, entry := range ignoredPaths {
		abs := filepath.Clean(filepath.Join(root, filepath.FromSlash(entry.rel)))
		if !unownedSet[abs] {
			t.Errorf("TrackedFileOwnership missing unowned path %s", entry.rel)
		}
		if _, ok := tracked[abs]; !ok {
			t.Errorf("TrackedFileOwnership missing tracked metadata for %s", entry.rel)
		}
	}

	baselineGlobal, _, _, err := workspaceInputDigests(ws)
	if err != nil {
		t.Fatal(err)
	}

	for _, entry := range ignoredPaths {
		abs := filepath.Join(root, filepath.FromSlash(entry.rel))
		writeFile(t, abs, entry.updated)
		gotGlobal, _, _, err := workspaceInputDigests(ws)
		if err != nil {
			t.Fatalf("workspaceInputDigests after editing %s: %v", entry.rel, err)
		}
		if gotGlobal != baselineGlobal {
			t.Errorf("editing non-build path %s changed globalDigest (%s -> %s)", entry.rel, baselineGlobal, gotGlobal)
		}
		writeFile(t, abs, entry.original)
	}

	for _, entry := range includedPaths {
		abs := filepath.Join(root, filepath.FromSlash(entry.rel))
		writeFile(t, abs, entry.updated)
		gotGlobal, _, _, err := workspaceInputDigests(ws)
		if err != nil {
			t.Fatalf("workspaceInputDigests after editing %s: %v", entry.rel, err)
		}
		if gotGlobal == baselineGlobal {
			t.Errorf("editing build-affecting path %s left globalDigest unchanged (%s)", entry.rel, baselineGlobal)
		}
		writeFile(t, abs, entry.original)
	}
}
