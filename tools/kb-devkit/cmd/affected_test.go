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
