package cmd

import (
	"reflect"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/engine"
	"github.com/kb-labs/devkit/internal/workspace"
)

func TestPackageNamesWithTaskSkipsAffectedPackagesWithoutTaskVariant(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "@fixture/daemon", Category: "service"},
		{Name: "@fixture/e2e", Category: "e2e-suite"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"test": {{Categories: []string{"service"}, Command: "go test ./..."}},
	}}

	got := packageNamesWithTask(ws, cfg, packages, "test")
	if want := []string{"@fixture/daemon"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("packages with test task = %v, want %v", got, want)
	}
}

func TestPackageNamesWithTaskReturnsEmptyWhenNoSelectedPackageOwnsTask(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{{Name: "@fixture/e2e", Category: "e2e-suite"}}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"test": {{Categories: []string{"service"}, Command: "go test ./..."}},
	}}

	if got := packageNamesWithTask(ws, cfg, packages, "test"); len(got) != 0 {
		t.Fatalf("packages with test task = %v, want empty", got)
	}
}

// case: S-310.1
func TestPackageNamesWithTaskPolicyReportsOnlyExactManualOverride(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "github.com/kb-labs/kb-runner", Category: "internal-tool"},
		{Name: "github.com/kb-labs/kb-devkit", Category: "internal-tool"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{"test": {
		{Categories: []string{"internal-tool"}, Packages: []string{"github.com/kb-labs/kb-runner"}, Command: "make test", ManualOnly: true},
		{Categories: []string{"internal-tool"}, Command: "make test"},
	}}}
	automatic, skipped := packageNamesWithTaskPolicy(ws, cfg, packages, "test")
	if !reflect.DeepEqual(automatic, []string{"github.com/kb-labs/kb-devkit"}) {
		t.Fatalf("automatic test packages = %v, want only active DevKit tool", automatic)
	}
	wantSkipped := []skippedManualTask{{Package: "github.com/kb-labs/kb-runner", Task: "test", Reason: "manual-only; run explicitly with --packages"}}
	if !reflect.DeepEqual(skipped, wantSkipped) {
		t.Fatalf("skipped manual tasks = %+v, want %+v", skipped, wantSkipped)
	}
}

// case: S-310.7
func TestAffectedAutomaticBuildSelectionSkipsManualOnlyRunnerButKeepsOtherPackages(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "github.com/kb-labs/kb-runner", Category: "internal-tool"},
		{Name: "github.com/kb-labs/kb-devkit", Category: "internal-tool"},
		{Name: "@fixture/core", Category: "library"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"build": {
			{Categories: []string{"internal-tool"}, Packages: []string{"github.com/kb-labs/kb-runner"}, Command: "make build", ManualOnly: true},
			{Categories: []string{"internal-tool"}, Command: "make build"},
			{Categories: []string{"library"}, Command: "pnpm build"},
		},
		"test": {
			{Categories: []string{"internal-tool"}, Packages: []string{"github.com/kb-labs/kb-runner"}, Command: "make test", ManualOnly: true},
			{Categories: []string{"internal-tool"}, Command: "make test"},
			{Categories: []string{"library"}, Command: "pnpm test"},
		},
	}}
	build, skippedBuild := packageNamesWithTaskPolicy(ws, cfg, packages, "build")
	testPackages, skippedTest := packageNamesWithTaskPolicy(ws, cfg, packages, "test")
	wantAutomatic := []string{"github.com/kb-labs/kb-devkit", "@fixture/core"}
	if !reflect.DeepEqual(build, wantAutomatic) {
		t.Fatalf("automatic build packages = %v, want %v", build, wantAutomatic)
	}
	if !reflect.DeepEqual(testPackages, wantAutomatic) {
		t.Fatalf("automatic test packages = %v, want %v", testPackages, wantAutomatic)
	}
	wantBuildSkip := []skippedManualTask{{Package: "github.com/kb-labs/kb-runner", Task: "build", Reason: "manual-only; run explicitly with --packages"}}
	wantTestSkip := []skippedManualTask{{Package: "github.com/kb-labs/kb-runner", Task: "test", Reason: "manual-only; run explicitly with --packages"}}
	if !reflect.DeepEqual(skippedBuild, wantBuildSkip) || !reflect.DeepEqual(skippedTest, wantTestSkip) {
		t.Fatalf("manual skips build=%+v test=%+v, want build=%+v test=%+v", skippedBuild, skippedTest, wantBuildSkip, wantTestSkip)
	}
}

// case: S-262.28
func TestAffectedTestCLIPackageSelectionKeepsPluginEntryScope(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "@fixture/plugin", Category: "plugin-entry"},
		{Name: "@fixture/library", Category: "library"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"test:cli": {{Categories: []string{"plugin-entry"}, Command: "pnpm run --if-present test:cli"}},
	}}
	got, skipped := packageNamesWithTaskPolicy(ws, cfg, packages, "test:cli")
	if want := []string{"@fixture/plugin"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("packages with test:cli task = %v, want %v", got, want)
	}
	if len(skipped) != 0 {
		t.Fatalf("unexpected skipped test:cli tasks: %+v", skipped)
	}
}

// case: S-310.1
func TestAffectedJSONReportsUnitAndCLIPackageLists(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "@fixture/plugin", Category: "plugin-entry"},
		{Name: "@fixture/library", Category: "library"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"test": {
			{Categories: []string{"plugin-entry"}, Command: "pnpm test"},
			{Categories: []string{"library"}, Command: "pnpm test"},
		},
		"test:cli": {{Categories: []string{"plugin-entry"}, Command: "pnpm test:cli"}},
	}}
	data := affectedSelectionJSON(ws, cfg, engine.AffectedSelection{Packages: packages})
	if got, want := data["testPackages"], []string{"@fixture/plugin", "@fixture/library"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("testPackages = %v, want %v", got, want)
	}
	if got, want := data["testCliPackages"], []string{"@fixture/plugin"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("testCliPackages = %v, want %v", got, want)
	}
}

// case: S-262.28
func TestAffectedJSONReportsExactPackageTaskScopesAndTaskDependencies(t *testing.T) {
	ws := &workspace.Workspace{}
	packages := []workspace.Package{
		{Name: "@fixture/core", RelPath: "core/runtime", Category: "core-runtime", ReleaseLane: "", Language: "typescript"},
		{Name: "github.com/kb-labs/kb-devkit", RelPath: "tools/kb-devkit", Category: "go-binary", ReleaseLane: "internal-tool", Language: "go"},
	}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"build":      {{Categories: []string{"core-runtime"}, Command: "pnpm build"}},
		"lint":       {{Categories: []string{"core-runtime"}, Command: "pnpm lint"}},
		"type-check": {{Categories: []string{"core-runtime"}, Command: "pnpm type-check", Deps: []string{"^build"}}},
		"test":       {{Categories: []string{"core-runtime"}, Command: "pnpm test", Deps: []string{"build"}}, {Categories: []string{"go-binary"}, Command: "make test"}},
		"test:cli":   {{Categories: []string{"core-runtime"}, Command: "pnpm test:cli"}},
	}}
	data := affectedSelectionJSON(ws, cfg, engine.AffectedSelection{Packages: packages})
	metadata, ok := data["packageMetadata"].([]map[string]any)
	if !ok || len(metadata) != 2 || metadata[0]["path"] != "core/runtime" || metadata[0]["category"] != "core-runtime" {
		t.Fatalf("packageMetadata = %#v, want exact path/category for both packages", data["packageMetadata"])
	}
	tasks, ok := data["taskPackages"].(map[string][]string)
	if !ok {
		t.Fatalf("taskPackages = %#v, want task-to-package map", data["taskPackages"])
	}
	wantTasks := map[string][]string{
		"build": {"@fixture/core"}, "lint": {"@fixture/core"}, "type-check": {"@fixture/core"},
		"test": {"@fixture/core", "github.com/kb-labs/kb-devkit"}, "test:cli": {"@fixture/core"},
	}
	if !reflect.DeepEqual(tasks, wantTasks) {
		t.Fatalf("taskPackages = %#v, want %#v", tasks, wantTasks)
	}
	deps, ok := data["taskDependencies"].(map[string]map[string][]string)
	if !ok || !reflect.DeepEqual(deps["type-check"]["@fixture/core"], []string{"^build"}) || !reflect.DeepEqual(deps["test"]["@fixture/core"], []string{"build"}) {
		t.Fatalf("taskDependencies = %#v, want declared per-package dependencies", data["taskDependencies"])
	}
}

// case: S-262.28
func TestAffectedJSONRetainsManualTaskScopeAndDependencies(t *testing.T) {
	ws := &workspace.Workspace{}
	pkg := workspace.Package{Name: "@fixture/manual-plugin", RelPath: "plugins/manual", Category: "plugin-entry"}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"build":    {{Categories: []string{"plugin-entry"}, Command: "pnpm build"}},
		"test:cli": {{Categories: []string{"plugin-entry"}, Command: "pnpm test:cli", ManualOnly: true, Deps: []string{"build"}}},
	}}
	data := affectedSelectionJSON(ws, cfg, engine.AffectedSelection{Packages: []workspace.Package{pkg}})
	if got, want := data["testCliPackages"], []string{}; !reflect.DeepEqual(got, want) {
		t.Fatalf("automatic test:cli scope = %#v, want no automatic tasks", got)
	}
	skipped, ok := data["skippedManualTasks"].([]skippedManualTask)
	if !ok || !reflect.DeepEqual(skipped, []skippedManualTask{{Package: pkg.Name, Task: "test:cli", Reason: "manual-only; run explicitly with --packages"}}) {
		t.Fatalf("manual test:cli scopes = %#v, want exact package/task/reason", data["skippedManualTasks"])
	}
	dependencies := data["taskDependencies"].(map[string]map[string][]string)
	if !reflect.DeepEqual(dependencies["test:cli"][pkg.Name], []string{"build"}) {
		t.Fatalf("manual test:cli dependencies = %#v, want build", dependencies["test:cli"][pkg.Name])
	}
}

// case: S-262.28
func TestAffectedJSONRetainsManualLintTaskScopeAndDependencies(t *testing.T) {
	ws := &workspace.Workspace{}
	pkg := workspace.Package{Name: "github.com/kb-labs/kb-runner", RelPath: "tools/kb-runner", Category: "internal-tool"}
	cfg := &config.DevkitConfig{Tasks: map[string]config.TaskConfig{
		"lint": {{Categories: []string{"internal-tool"}, Command: "go vet ./...", ManualOnly: true, Deps: []string{"build"}}},
	}}
	data := affectedSelectionJSON(ws, cfg, engine.AffectedSelection{Packages: []workspace.Package{pkg}})
	tasks := data["taskPackages"].(map[string][]string)
	if got := tasks["lint"]; len(got) != 0 {
		t.Fatalf("automatic lint scope = %#v, want no automatic tasks", got)
	}
	skipped, ok := data["skippedManualTasks"].([]skippedManualTask)
	if !ok || !reflect.DeepEqual(skipped, []skippedManualTask{{Package: pkg.Name, Task: "lint", Reason: "manual-only; run explicitly with --packages"}}) {
		t.Fatalf("manual lint scopes = %#v, want exact package/task/reason", data["skippedManualTasks"])
	}
	dependencies := data["taskDependencies"].(map[string]map[string][]string)
	if !reflect.DeepEqual(dependencies["lint"][pkg.Name], []string{"build"}) {
		t.Fatalf("manual lint dependencies = %#v, want build", dependencies["lint"])
	}
}
