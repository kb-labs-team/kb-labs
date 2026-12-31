package audit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

func writeFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

func loadFixture(t *testing.T, root string) (*workspace.Workspace, *config.DevkitConfig) {
	t.Helper()
	cfg, err := config.LoadFile(filepath.Join(root, "devkit.yaml"))
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	return ws, cfg
}

// case: S-475.8
func TestDeadChecksDetectorFindsPhantomKeysZeroMatchMissingScriptsAndUnanchoredChecks(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writeFile(t, root, "packages/lib/package.json", `{"name":"@fixture/lib","version":"1.0.0","scripts":{"build":"echo ok"}}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
structure_checks:
  core: {}
presets:
  node-lib:
    language: typescript
    dependencies:
      check_version_consistency: true
    go:
      min_version: "1.22"
tasks:
  ghost-task:
    - categories: ["does-not-exist"]
      command: echo ghost
  missing-script:
    - categories: ["ts-lib"]
      command: pnpm run nonexistent
custom_checks:
  - name: unanchored
    run: node scripts/missing.mjs
    on: [check]
  - name: zero-match
    run: node scripts/exists.mjs
    on: [check]
    categories: ["no-such-cat"]
`)
	writeFile(t, root, "scripts/exists.mjs", "export {};\n")

	ws, cfg := loadFixture(t, root)
	report, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorDeadChecks}})
	if err != nil {
		t.Fatalf("audit run: %v", err)
	}
	if report.OK {
		t.Fatalf("expected audit failure for dead checks, got ok=true")
	}

	gotIDs := make(map[string]int)
	for _, f := range report.Findings {
		gotIDs[f.ID]++
		if f.ID == "AUDIT_PHANTOM_YAML_KEY" && f.Line == 0 {
			t.Errorf("phantom key finding %q missing line number", f.Target)
		}
	}
	for _, want := range []string{
		"AUDIT_PHANTOM_YAML_KEY",
		"AUDIT_ZERO_MATCH_TASK_VARIANT",
		"AUDIT_ZERO_MATCH_CUSTOM_CHECK",
		"AUDIT_MISSING_SCRIPT_TARGET",
		"AUDIT_UNANCHORED_EXTERNAL_CHECK",
	} {
		if gotIDs[want] == 0 {
			t.Errorf("expected finding %s, got map=%v", want, gotIDs)
		}
	}
	if gotIDs["AUDIT_PHANTOM_YAML_KEY"] != 3 {
		t.Errorf("phantom key count = %d, want 3 (structure_checks, check_version_consistency, go)", gotIDs["AUDIT_PHANTOM_YAML_KEY"])
	}
}

// case: S-475.8
func TestUncoveredSurfaceDetectorFindsUncategorizedMissingZoneAndSleepingChecks(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - core/*\n  - e2e/*\n")
	writeFile(t, root, "core/alpha/package.json", `{"name":"@fixture/alpha","version":"1.0.0","scripts":{"lint":"eslint .","type-check":"tsc --noEmit"}}`)
	writeFile(t, root, "core/alpha/src/alpha.test.ts", "export {};\n")
	writeFile(t, root, "e2e/auth/package.json", `{"name":"@fixture/e2e-auth","version":"1.0.0","scripts":{"e2e":"playwright test"}}`)
	writeFile(t, root, "e2e/mystery/package.json", `{"name":"@fixture/e2e-mystery","version":"1.0.0"}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    e2e-suite:
      match: ["e2e/auth"]
      language: typescript
      preset: e2e-suite
    ts-lib:
      match: ["core/*"]
      language: typescript
      preset: node-lib
presets:
  e2e-suite:
    language: typescript
  node-lib:
    language: typescript
tasks:
  build:
    - categories: ["ts-lib"]
      command: echo build
`)

	ws, cfg := loadFixture(t, root)
	report, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorUncoveredSurface}, Strict: true})
	if err != nil {
		t.Fatalf("audit run: %v", err)
	}
	if report.OK {
		t.Fatalf("expected strict audit failure for warnings")
	}

	gotIDs := make(map[string]int)
	for _, f := range report.Findings {
		gotIDs[f.ID]++
	}
	for _, want := range []string{
		"AUDIT_UNCOVERED_PACKAGE_DIR",
		"AUDIT_E2E_MISSING_ZONE_FILE",
		"AUDIT_SLEEPING_TEST_SUITE",
		"AUDIT_SLEEPING_LINT_SCRIPT",
		"AUDIT_SLEEPING_TYPECHECK_SCRIPT",
	} {
		if gotIDs[want] == 0 {
			t.Errorf("expected finding %s, got map=%v", want, gotIDs)
		}
	}
}

// case: S-475.8
func TestZoneDriftAndCISemanticsDetectors(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - e2e/*\n")
	writeFile(t, root, "e2e/services/package.json", `{"name":"@fixture/e2e-services","version":"1.0.0"}`)
	writeFile(t, root, "e2e/services/ci.zone.json", `{"zone":"services","watch":["e2e/services/**","e2e/missing/**","plugins/state/**"],"suites":["e2e-services"]}`)
	writeFile(t, root, "plugins/state/README.md", "# stub\n")
	writeFile(t, root, "e2e/orphan/ci.zone.json", `{"zone":"orphan","watch":["e2e/orphan/**"],"suites":["e2e-orphan"]}`)
	writeFile(t, root, ".github/workflows/ci.yml", `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/missing-action
      - uses: actions/setup-go@abc123
        with:
          go-version: '1.26'
      - uses: actions/setup-go@abc123
        with:
          go-version: '1.26'
          cache: false
      - run: echo "parsed.data?.unitTestPackages"
`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    e2e-suite:
      match: ["e2e/services"]
      language: typescript
      preset: e2e-suite
presets:
  e2e-suite:
    language: typescript
ciZones:
  - id: core
    label: Core
    paths: [missing-contracts]
  - id: unclassified
    label: Unclassified
    paths: []
tasks:
  build:
    - categories: ["e2e-suite"]
      command: echo build
      manualOnly: true
`)

	ws, cfg := loadFixture(t, root)
	report, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorZoneDrift, DetectorCISemantics}})
	if err != nil {
		t.Fatalf("audit run: %v", err)
	}
	gotIDs := make(map[string]int)
	for _, f := range report.Findings {
		gotIDs[f.ID]++
	}
	for _, want := range []string{
		"AUDIT_STALE_CI_ZONE_PATH",
		"AUDIT_STALE_E2E_ZONE_PATH",
		"AUDIT_STUB_ONLY_DIR",
		"AUDIT_E2E_ZONE_DRIFT",
		"AUDIT_BROKEN_WORKFLOW_REF",
		"AUDIT_SETUP_GO_DEFAULT_CACHE",
		"AUDIT_DUPLICATE_SETUP_GO",
		"AUDIT_STALE_AFFECTED_FIELD",
		"AUDIT_MANUAL_ONLY_TASK_VARIANT",
	} {
		if gotIDs[want] == 0 {
			t.Errorf("expected finding %s, got map=%v", want, gotIDs)
		}
	}
}

// case: S-475.8
func TestBaselineSuppressionStaleEntriesAndRenderFormats(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writeFile(t, root, "packages/lib/package.json", `{"name":"@fixture/lib","version":"1.0.0"}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
ciZones:
  - id: broken
    label: Broken
    paths: [does-not-exist]
  - id: unclassified
    label: Unclassified
    paths: []
`)
	baselineRel := ".kb/devkit-audit-baseline.json"
	ws, cfg := loadFixture(t, root)

	// 1. Update baseline captures the finding and reports clean.
	updated, err := Run(Options{
		Root:           root,
		Config:         cfg,
		Workspace:      ws,
		Strict:         true,
		BaselinePath:   baselineRel,
		UpdateBaseline: true,
	})
	if err != nil {
		t.Fatalf("update baseline: %v", err)
	}
	if !updated.OK || updated.Summary.Baselined != 1 || updated.Summary.Total != 0 {
		t.Fatalf("after update baseline got ok=%v baselined=%d total=%d", updated.OK, updated.Summary.Baselined, updated.Summary.Total)
	}

	// 2. Fix the issue -> baseline entry becomes stale.
	if err := os.MkdirAll(filepath.Join(root, "does-not-exist"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	afterFix, err := Run(Options{
		Root:         root,
		Config:       cfg,
		Workspace:    ws,
		Strict:       true,
		BaselinePath: baselineRel,
	})
	if err != nil {
		t.Fatalf("run after fix: %v", err)
	}
	if !afterFix.OK || afterFix.Summary.StaleBaseline != 1 || len(afterFix.StaleBaselineEntries) != 1 {
		t.Fatalf("expected 1 stale baseline entry, got ok=%v stale=%v", afterFix.OK, afterFix.StaleBaselineEntries)
	}

	// 3. Renderers produce non-empty valid output for table, md, html.
	table, err := Render(afterFix, "table")
	if err != nil || !strings.Contains(table, "kb-devkit audit: OK") || !strings.Contains(table, "STALE BASELINE ENTRIES") {
		t.Fatalf("table render unexpected: err=%v out=%s", err, table)
	}
	md, err := Render(afterFix, "md")
	if err != nil || !strings.Contains(md, "# kb-devkit audit: OK") {
		t.Fatalf("md render unexpected: err=%v out=%s", err, md)
	}
	htmlOut, err := Render(afterFix, "html")
	if err != nil || !strings.Contains(htmlOut, "<h1>kb-devkit audit: OK</h1>") {
		t.Fatalf("html render unexpected: err=%v out=%s", err, htmlOut)
	}
}

// case: S-475.8
func TestStructuralSetupGoAndLineIndependentFingerprints(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writeFile(t, root, "packages/lib/package.json", `{"name":"@fixture/lib","version":"1.0.0"}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
`)

	wf := `name: CI
jobs:
  with-name-cached:
    runs-on: ubuntu-latest
    steps:
      - name: Set up Go
        if: inputs.prebuilt == ''
        uses: actions/setup-go@abc123
        with:
          go-version: '1.26'
          cache: false
  with-name-dep-path:
    runs-on: ubuntu-latest
    steps:
      - name: Set up Go
        uses: actions/setup-go@abc123
        with:
          go-version: '1.26'
          cache-dependency-path: tools/kb-create/go.sum
  missing-cache:
    runs-on: ubuntu-latest
    steps:
      - name: Set up Go
        uses: actions/setup-go@abc123
        with:
          go-version: '1.26'
`
	writeFile(t, root, ".github/workflows/ci.yml", wf)
	ws, cfg := loadFixture(t, root)
	r1, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorCISemantics}})
	if err != nil {
		t.Fatalf("run 1: %v", err)
	}
	if len(r1.Findings) != 1 {
		t.Fatalf("expected exactly 1 setup-go finding, got %d: %+v", len(r1.Findings), r1.Findings)
	}
	if r1.Findings[0].Target != ".github/workflows/ci.yml:job:missing-cache:setup-go" {
		t.Fatalf("unexpected target (must not embed line number): %q", r1.Findings[0].Target)
	}

	// Shift lines downward -> target & fingerprint must remain identical while line updates.
	writeFile(t, root, ".github/workflows/ci.yml", "\n\n\n\n"+wf)
	r2, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorCISemantics}})
	if err != nil {
		t.Fatalf("run 2: %v", err)
	}
	if len(r2.Findings) != 1 {
		t.Fatalf("expected 1 finding after shifting lines, got %d", len(r2.Findings))
	}
	if r2.Findings[0].Fingerprint != r1.Findings[0].Fingerprint || r2.Findings[0].Target != r1.Findings[0].Target {
		t.Fatalf("fingerprint/target drifted on line shift: %+v vs %+v", r1.Findings[0], r2.Findings[0])
	}
	if r2.Findings[0].Line != r1.Findings[0].Line+4 {
		t.Fatalf("expected line %d, got %d", r1.Findings[0].Line+4, r2.Findings[0].Line)
	}
}

// case: S-475.8
func TestScopedStaleDetectionAndShrinkOnlyPrune(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - core/*\n")
	writeFile(t, root, "core/alpha/package.json", `{"name":"@fixture/alpha","version":"1.0.0","scripts":{"lint":"eslint ."}}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["core/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
ciZones:
  - id: broken
    label: Broken
    paths: [missing-dir]
  - id: unclassified
    label: Unclassified
    paths: []
`)
	ws, cfg := loadFixture(t, root)
	baselineRel := ".kb/devkit-audit-baseline.json"
	if _, err := Run(Options{Root: root, Config: cfg, Workspace: ws, BaselinePath: baselineRel, UpdateBaseline: true}); err != nil {
		t.Fatalf("seed baseline: %v", err)
	}

	// Partial run (--only dead-checks) must NOT mark uncovered-surface or zone-drift entries stale.
	partial, err := Run(Options{Root: root, Config: cfg, Workspace: ws, BaselinePath: baselineRel, Only: []string{DetectorDeadChecks}})
	if err != nil {
		t.Fatalf("partial run: %v", err)
	}
	if partial.Summary.StaleBaseline != 0 || len(partial.StaleBaselineEntries) != 0 {
		t.Fatalf("partial run falsely flagged stale entries: %v", partial.StaleBaselineEntries)
	}

	// Fix zone-drift AND introduce a brand new error in ci-semantics.
	if err := os.MkdirAll(filepath.Join(root, "missing-dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, root, ".github/workflows/ci.yml", `name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/does-not-exist
`)
	pruned, err := Run(Options{Root: root, Config: cfg, Workspace: ws, BaselinePath: baselineRel, PruneBaseline: true})
	if err != nil {
		t.Fatalf("prune baseline: %v", err)
	}
	if pruned.OK {
		t.Fatalf("prune-baseline must NOT silence newly introduced error")
	}
	if pruned.Summary.Errors != 1 {
		t.Fatalf("expected 1 active new error, got %+v", pruned.Summary)
	}
	saved, err := LoadBaseline(filepath.Join(root, filepath.FromSlash(baselineRel)))
	if err != nil {
		t.Fatalf("load pruned baseline: %v", err)
	}
	if len(saved.Entries) != 1 || saved.Entries[0].Detector != DetectorUncoveredSurface {
		t.Fatalf("expected only uncovered-surface entry to remain after shrink-only prune, got %+v", saved.Entries)
	}
}

// case: S-475.8
func TestDoubleStarGlobAndAllPnpmScriptsVerification(t *testing.T) {
	root := t.TempDir()
	writeFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writeFile(t, root, "packages/a/package.json", `{"name":"@fixture/a","version":"1.0.0","scripts":{"first":"echo 1","second":"echo 2"}}`)
	writeFile(t, root, "packages/b/package.json", `{"name":"@fixture/b","version":"1.0.0","scripts":{"first":"echo 1"}}`)
	writeFile(t, root, "plugins/agents/package.json", `{"name":"@fixture/agents","version":"1.0.0"}`)
	writeFile(t, root, "plugins/agents/src/mcp/index.ts", "export {};\n")
	writeFile(t, root, "e2e/docker-compose.yml", "services: {}\n")
	writeFile(t, root, "e2e/mcp/ci.zone.json", `{"zone":"mcp","watch":["plugins/agents/**","e2e/docker-compose*.yml","plugins/**/removed-file.ts"],"suites":["e2e-mcp"]}`)
	writeFile(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
tasks:
  check-all:
    - categories: ["ts-lib"]
      command: pnpm run first && pnpm run second
`)
	ws, cfg := loadFixture(t, root)
	report, err := Run(Options{Root: root, Config: cfg, Workspace: ws, Only: []string{DetectorDeadChecks, DetectorZoneDrift}})
	if err != nil {
		t.Fatalf("run: %v", err)
	}

	var foundMissingSecond, foundStaleDoubleStar bool
	var foundFalsePositiveCompose bool
	for _, f := range report.Findings {
		if f.ID == "AUDIT_MISSING_SCRIPT_TARGET" && strings.Contains(f.Target, "script:second") {
			foundMissingSecond = true
		}
		if f.ID == "AUDIT_STALE_E2E_ZONE_PATH" && strings.Contains(f.Target, "plugins/**/removed-file.ts") {
			foundStaleDoubleStar = true
		}
		if f.ID == "AUDIT_STALE_E2E_ZONE_PATH" && strings.Contains(f.Target, "docker-compose*.yml") {
			foundFalsePositiveCompose = true
		}
	}
	if !foundMissingSecond {
		t.Errorf("expected AUDIT_MISSING_SCRIPT_TARGET for sibling pnpm run second, got %+v", report.Findings)
	}
	if !foundStaleDoubleStar {
		t.Errorf("expected AUDIT_STALE_E2E_ZONE_PATH for plugins/**/removed-file.ts, got %+v", report.Findings)
	}
	if foundFalsePositiveCompose {
		t.Errorf("unexpected false positive for e2e/docker-compose*.yml")
	}
}
