package spec

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func writeAuditFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestAuditBidirectionalCoverage(t *testing.T) {
	root := t.TempDir()
	scenariosDir := filepath.Join(root, "scenarios")
	stepsDir := filepath.Join(root, "steps")
	specDir := filepath.Join(root, "suites")
	legacyDir := filepath.Join(root, "legacy")

	// Non-scenario docs must be skipped cleanly.
	writeAuditFile(t, filepath.Join(scenariosDir, "README.md"), "# Scenarios\n\nJust documentation.\n")
	writeAuditFile(t, filepath.Join(scenariosDir, "notes.md"), "---\ntitle: Not a scenario\n---\n\nBody.\n")

	// Active release scenario S-016 (2 steps: S-016.1 covered, S-016.2 uncovered).
	writeAuditFile(t, filepath.Join(scenariosDir, "S-016-mind.md"), `---
id: S-016
title: Mind
status: active
release: true
modes: [local, secured]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-016.1 | index | indexed |
| S-016.2 | search | results |
`)

	// Planned release scenario S-199 (1 step: covered by two YAML scenarios => duplicate).
	writeAuditFile(t, filepath.Join(scenariosDir, "S-199-isolation.md"), `---
id: S-199
title: Isolation
status: planned
release: true
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-199.1 | isolate | isolated |
| S-199.2 | verify | verified |
`)

	// Non-release active scenario PC-001 (should NOT appear in uncoveredReleaseSteps).
	writeAuditFile(t, filepath.Join(scenariosDir, "PC-001-install.md"), `---
id: PC-001
title: Clean install
status: active
release: false
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| PC-001.1 | version | prints version |
`)

	// Deprecated scenario S-050.
	writeAuditFile(t, filepath.Join(scenariosDir, "S-050-old.md"), `---
id: S-050
title: Old
status: deprecated
release: false
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-050.1 | old | old |
`)

	// Retired scenario S-060.
	writeAuditFile(t, filepath.Join(scenariosDir, "S-060-retired.md"), `---
id: S-060
title: Retired
status: retired
release: false
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-060.1 | gone | gone |
`)

	// Historical scenario S-070 (excluded from uncoveredReleaseSteps even if release: true).
	writeAuditFile(t, filepath.Join(scenariosDir, "S-070-historical.md"), `---
id: S-070
title: Historical
status: historical
release: true
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-070.1 | old | superseded |
`)

	// Composite steps: one used, one unused.
	writeAuditFile(t, filepath.Join(stepsDir, "used-step.step.yaml"), `schema: kb.journey-step/v1
name: used-step
steps:
  - name: check version
    cli:
      command: kb
      args: [--version]
`)
	writeAuditFile(t, filepath.Join(stepsDir, "dead-step.step.yaml"), `schema: kb.journey-step/v1
name: dead-step
steps:
  - name: unused check
    cli:
      command: kb
      args: [status]
`)

	// YAML spec A: covers S-016.1, S-199.1 (plus step-level repeat of S-199.1 in same scenario which is NOT a dup),
	// and claims unknown case S-999.1, unknown step S-016.99, deprecated S-050.1, retired S-060.1.
	writeAuditFile(t, filepath.Join(specDir, "a", "alpha.journey.yaml"), `schema: kb.journey-spec/v1
name: alpha
cases: [S-016.1, S-199.1, S-999.1, S-016.99, S-050.1, S-060.1]
scenarios:
  - id: s-alpha
    name: Alpha scenario
    cases: [S-016.1, S-199.1, S-999.1, S-016.99, S-050.1, S-060.1]
    steps:
      - name: use composite
        cases: [S-199.1]
        uses: steps/used-step
      - name: run mind
        cases: [S-016.1]
        cli:
          command: kb
          args: [mind, index, update]
`)

	// YAML spec B: also claims S-199.1 (duplicate across scenarios) and top-level-only PC-001.1.
	writeAuditFile(t, filepath.Join(specDir, "b", "beta.journey.yaml"), `schema: kb.journey-spec/v1
name: beta
cases: [S-199.1, PC-001.1]
scenarios:
  - id: s-beta
    name: Beta scenario
    cases: [S-199.1]
    steps:
      - name: isolate check
        cli:
          command: kb
          args: [status]
`)

	// Legacy Python files: one real file with list and tuple cases=, one test_* file that must be ignored.
	writeAuditFile(t, filepath.Join(legacyDir, "mind_steps.py"), `
def run(journey):
    journey.step("index", "mind", fn, cases=["S-016.1"])
    journey.step("only-legacy", "mind", fn, cases=(
        "S-016.2",
    ))
    journey.step("dup-legacy", "mind", fn, cases=("S-199.1",))
`)
	writeAuditFile(t, filepath.Join(legacyDir, "test_mind_steps.py"), `
def test_fake():
    cases=["PC-001.1", "S-199.2"]
`)

	report, err := Audit(AuditOptions{
		SpecPath:         specDir,
		StepsDir:         stepsDir,
		ScenariosDir:     scenariosDir,
		LegacyJourneyDir: legacyDir,
	})
	if err != nil {
		t.Fatalf("Audit failed: %v", err)
	}

	if report.Schema != JourneyAuditSchema {
		t.Fatalf("schema = %q, want %q", report.Schema, JourneyAuditSchema)
	}

	wantSummary := AuditSummary{
		TotalScenarios:        6,
		TotalReleaseSteps:     4, // S-016.1, S-016.2, S-199.1, S-199.2 (historical S-070 excluded)
		CoveredYamlSteps:      3, // S-016.1, S-199.1, PC-001.1
		UncoveredReleaseSteps: 2, // S-016.2, S-199.2
		StaleClaims:           4, // S-016.99, S-050.1, S-060.1, S-999.1
		UnusedSteps:           1, // dead-step.step.yaml
		DuplicateYamlClaims:   1, // S-199.1
		MigratedFromLegacy:    2, // S-016.1, S-199.1 (test_*.py ignored so PC-001.1 excluded)
	}
	if report.Summary != wantSummary {
		t.Fatalf("summary mismatch:\ngot:  %+v\nwant: %+v", report.Summary, wantSummary)
	}

	wantUncovered := []UncoveredStep{
		{CaseID: "S-016", StepID: "S-016.2", Status: "active", Modes: []string{"local", "secured"}, File: "S-016-mind.md"},
		{CaseID: "S-199", StepID: "S-199.2", Status: "planned", Modes: []string{"local"}, File: "S-199-isolation.md"},
	}
	if !reflect.DeepEqual(report.Forward.UncoveredReleaseSteps, wantUncovered) {
		t.Fatalf("uncovered mismatch:\ngot:  %+v\nwant: %+v", report.Forward.UncoveredReleaseSteps, wantUncovered)
	}

	wantStale := []StaleClaim{
		{ClaimID: "S-016.99", Reason: "unknown-step", File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
		{ClaimID: "S-050.1", Reason: "deprecated", File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
		{ClaimID: "S-060.1", Reason: "retired", File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
		{ClaimID: "S-999.1", Reason: "unknown-case", File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
	}
	if !reflect.DeepEqual(report.Reverse.StaleClaims, wantStale) {
		t.Fatalf("stale mismatch:\ngot:  %+v\nwant: %+v", report.Reverse.StaleClaims, wantStale)
	}

	wantUnused := []UnusedStep{
		{Name: "dead-step", File: "dead-step.step.yaml"},
	}
	if !reflect.DeepEqual(report.Reverse.UnusedSteps, wantUnused) {
		t.Fatalf("unused steps mismatch:\ngot:  %+v\nwant: %+v", report.Reverse.UnusedSteps, wantUnused)
	}

	wantDuplicates := []DuplicateYamlClaim{
		{
			ClaimID: "S-199.1",
			References: []ClaimReference{
				{File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
				{File: "b/beta.journey.yaml", ScenarioID: "s-beta"},
			},
		},
	}
	if !reflect.DeepEqual(report.Reverse.DuplicateYamlClaims, wantDuplicates) {
		t.Fatalf("duplicates mismatch:\ngot:  %+v\nwant: %+v", report.Reverse.DuplicateYamlClaims, wantDuplicates)
	}

	wantMigrated := []MigratedLegacyClaim{
		{
			ClaimID:     "S-016.1",
			YamlRefs:    []ClaimReference{{File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"}},
			LegacyFiles: []string{"mind_steps.py"},
		},
		{
			ClaimID: "S-199.1",
			YamlRefs: []ClaimReference{
				{File: "a/alpha.journey.yaml", ScenarioID: "s-alpha"},
				{File: "b/beta.journey.yaml", ScenarioID: "s-beta"},
			},
			LegacyFiles: []string{"mind_steps.py"},
		},
	}
	if !reflect.DeepEqual(report.Reverse.MigratedFromLegacy, wantMigrated) {
		t.Fatalf("migrated mismatch:\ngot:  %+v\nwant: %+v", report.Reverse.MigratedFromLegacy, wantMigrated)
	}

	// Verify strict JSON marshaling shape (arrays non-null, schema exact).
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("marshal report: %v", err)
	}
	var generic map[string]any
	if err := json.Unmarshal(raw, &generic); err != nil {
		t.Fatalf("unmarshal generic: %v", err)
	}
	if generic["schema"] != JourneyAuditSchema {
		t.Fatalf("json schema = %v", generic["schema"])
	}
}

func TestAuditEmptyArraysMarshalAsJSONArrays(t *testing.T) {
	root := t.TempDir()
	scenariosDir := filepath.Join(root, "scenarios")
	stepsDir := filepath.Join(root, "steps")
	specFile := filepath.Join(root, "clean.journey.yaml")

	writeAuditFile(t, filepath.Join(scenariosDir, "S-001-ok.md"), `---
id: S-001
title: OK
status: active
release: true
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-001.1 | run | ok |
`)
	writeAuditFile(t, filepath.Join(stepsDir, "ok.step.yaml"), `schema: kb.journey-step/v1
name: ok
steps:
  - name: check
    cli:
      command: kb
      args: [--version]
`)
	writeAuditFile(t, specFile, `schema: kb.journey-spec/v1
name: clean
cases: [S-001.1]
scenarios:
  - id: s1
    name: s1
    cases: [S-001.1]
    steps:
      - name: check
        uses: steps/ok
`)

	report, err := Audit(AuditOptions{
		SpecPath:     specFile,
		StepsDir:     stepsDir,
		ScenariosDir: scenariosDir,
	})
	if err != nil {
		t.Fatalf("Audit failed: %v", err)
	}
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	got := string(raw)
	for _, want := range []string{
		`"schema":"kb.journey-audit/v1"`,
		`"uncoveredReleaseSteps":[]`,
		`"staleClaims":[]`,
		`"unusedSteps":[]`,
		`"duplicateYamlClaims":[]`,
		`"migratedFromLegacy":[]`,
	} {
		if !containsSubstring(got, want) {
			t.Fatalf("expected %s in JSON output: %s", want, got)
		}
	}
}

func TestAuditGoSuiteAndStudioE2EClaims(t *testing.T) {
	root := t.TempDir()
	scenariosDir := filepath.Join(root, "scenarios")
	specDir := filepath.Join(root, "suites")
	studioDir := filepath.Join(root, "studio")

	writeAuditFile(t, filepath.Join(scenariosDir, "S-002-workflow.md"), `---
id: S-002
title: Workflow
status: active
release: true
modes: [local]
---

## Steps

| # | Action | Expected |
|---|---|---|
| S-002.1 | create | created |
| S-002.2 | inspect | inspected |
| S-002.3 | studio | rendered |
`)

	writeAuditFile(t, filepath.Join(specDir, "workflows", "wf.journey.yaml"), `schema: kb.journey-spec/v1
name: wf
cases: [S-002.1]
scenarios:
  - id: wf-create
    name: Create workflow
    cases: [S-002.1]
    steps:
      - name: create
        cli:
          command: kb
          args: [workflow, create]
`)

	// Go suite covers S-002.2 and contains one stale claim S-999.1.
	writeAuditFile(t, filepath.Join(specDir, "workflows", "wf_suite.go"), `package workflows
func build(suite any) {
	suite.Step("inspect", []string{"S-002.2"}, nil)
	suite.Flow("stale", []string{"S-999.1"})
}
`)
	// Test files must be ignored by Go suite claim scanner.
	writeAuditFile(t, filepath.Join(specDir, "workflows", "wf_suite_test.go"), `package workflows
func TestIgnore() {
	suite.Step("ignored", []string{"S-002.99"}, nil)
}
`)

	writeAuditFile(t, filepath.Join(studioDir, "wf.spec.ts"), `
test('studio view @S-002.3', async () => {});
`)

	report, err := Audit(AuditOptions{
		SpecPath:     specDir,
		ScenariosDir: scenariosDir,
		StudioE2EDir: studioDir,
	})
	if err != nil {
		t.Fatalf("Audit failed: %v", err)
	}
	if report.Summary.CoveredYamlSteps != 1 {
		t.Fatalf("CoveredYamlSteps = %d, want 1", report.Summary.CoveredYamlSteps)
	}
	if report.Summary.CoveredGoSteps != 1 {
		t.Fatalf("CoveredGoSteps = %d, want 1", report.Summary.CoveredGoSteps)
	}
	if report.Summary.CoveredStudioSteps != 1 {
		t.Fatalf("CoveredStudioSteps = %d, want 1", report.Summary.CoveredStudioSteps)
	}
	if report.Summary.UncoveredReleaseSteps != 0 {
		t.Fatalf("UncoveredReleaseSteps = %d, want 0 (%+v)", report.Summary.UncoveredReleaseSteps, report.Forward.UncoveredReleaseSteps)
	}
	if report.Summary.StaleClaims != 1 || report.Reverse.StaleClaims[0].ClaimID != "S-999.1" {
		t.Fatalf("StaleClaims = %+v, want [S-999.1]", report.Reverse.StaleClaims)
	}
}

func containsSubstring(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexString(s, sub) >= 0)
}

func indexString(s, sub string) int {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}
