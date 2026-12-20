package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeCLIAuditFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestCLIAuditJSONAndFailFlags(t *testing.T) {
	work := t.TempDir()
	scenariosDir := filepath.Join(work, "scenarios")
	stepsDir := filepath.Join(work, "steps")
	specDir := filepath.Join(work, "suites")
	legacyDir := filepath.Join(work, "legacy")

	writeCLIAuditFile(t, filepath.Join(scenariosDir, "S-016-mind.md"), `---
id: S-016
title: Mind
status: active
release: true
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-016.1 | index | ok |
| S-016.2 | search | ok |
`)
	writeCLIAuditFile(t, filepath.Join(scenariosDir, "S-040-retired.md"), `---
id: S-040
title: Retired
status: retired
release: false
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-040.1 | old | gone |
`)
	writeCLIAuditFile(t, filepath.Join(stepsDir, "used.step.yaml"), `schema: kb.journey-step/v1
name: used
steps:
  - name: version
    cli:
      command: kb
      args: [--version]
`)
	writeCLIAuditFile(t, filepath.Join(stepsDir, "unused.step.yaml"), `schema: kb.journey-step/v1
name: unused
steps:
  - name: status
    cli:
      command: kb
      args: [status]
`)
	writeCLIAuditFile(t, filepath.Join(specDir, "mind.journey.yaml"), `schema: kb.journey-spec/v1
name: mind
cases: [S-016.1, S-040.1]
scenarios:
  - id: mind-main
    name: Mind main
    cases: [S-016.1, S-040.1]
    steps:
      - name: prep
        uses: steps/used
`)
	writeCLIAuditFile(t, filepath.Join(legacyDir, "mind_steps.py"), `journey.step("idx", "mind", fn, cases=["S-016.1"])`)

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"audit",
		"--spec", specDir,
		"--steps-dir", stepsDir,
		"--scenarios-dir", scenariosDir,
		"--legacy-journey-dir", legacyDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("audit --json failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	var env struct {
		Ok   bool `json:"ok"`
		Data struct {
			Schema  string `json:"schema"`
			Summary struct {
				TotalScenarios        int `json:"totalScenarios"`
				TotalReleaseSteps     int `json:"totalReleaseSteps"`
				CoveredYamlSteps      int `json:"coveredYamlSteps"`
				UncoveredReleaseSteps int `json:"uncoveredReleaseSteps"`
				StaleClaims           int `json:"staleClaims"`
				UnusedSteps           int `json:"unusedSteps"`
				DuplicateYamlClaims   int `json:"duplicateYamlClaims"`
				MigratedFromLegacy    int `json:"migratedFromLegacy"`
			} `json:"summary"`
		} `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil {
		t.Fatalf("unmarshal audit output: %v\nraw: %s", err, stdout.String())
	}
	if !env.Ok {
		t.Fatalf("expected ok=true, got: %s", stdout.String())
	}
	if env.Data.Schema != "kb.journey-audit/v1" {
		t.Fatalf("schema = %q, want kb.journey-audit/v1", env.Data.Schema)
	}
	if env.Data.Summary.TotalScenarios != 2 ||
		env.Data.Summary.TotalReleaseSteps != 2 ||
		env.Data.Summary.CoveredYamlSteps != 1 ||
		env.Data.Summary.UncoveredReleaseSteps != 1 ||
		env.Data.Summary.StaleClaims != 1 ||
		env.Data.Summary.UnusedSteps != 1 ||
		env.Data.Summary.MigratedFromLegacy != 1 {
		t.Fatalf("unexpected summary: %+v", env.Data.Summary)
	}

	// --fail-on-stale must return non-zero with clear diagnostic.
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"audit",
		"--spec", specDir,
		"--steps-dir", stepsDir,
		"--scenarios-dir", scenariosDir,
		"--fail-on-stale",
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected non-zero exit with --fail-on-stale, got ok: %s", stdout.String())
	}
	combined := stdout.String() + stderr.String()
	if !strings.Contains(combined, "stale claim(s)") || !strings.Contains(combined, "S-040.1") {
		t.Fatalf("expected clear stale diagnostic, got: %s", combined)
	}

	// --fail-on-unused-steps must return non-zero with clear diagnostic.
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"audit",
		"--spec", specDir,
		"--steps-dir", stepsDir,
		"--scenarios-dir", scenariosDir,
		"--fail-on-unused-steps",
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected non-zero exit with --fail-on-unused-steps, got ok: %s", stdout.String())
	}
	combined = stdout.String() + stderr.String()
	if !strings.Contains(combined, "unused composite step(s)") || !strings.Contains(combined, "unused.step.yaml") {
		t.Fatalf("expected clear unused-steps diagnostic, got: %s", combined)
	}

	// Clean case: both fail flags pass when there are no stale claims or unused steps.
	cleanSpec := filepath.Join(work, "clean.journey.yaml")
	writeCLIAuditFile(t, cleanSpec, `schema: kb.journey-spec/v1
name: clean
cases: [S-016.1]
scenarios:
  - id: s1
    name: s1
    cases: [S-016.1]
    steps:
      - name: prep
        uses: steps/used
`)
	cleanSteps := filepath.Join(work, "clean-steps")
	writeCLIAuditFile(t, filepath.Join(cleanSteps, "used.step.yaml"), `schema: kb.journey-step/v1
name: used
steps:
  - name: version
    cli:
      command: kb
      args: [--version]
`)
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"audit",
		"--spec", cleanSpec,
		"--steps-dir", cleanSteps,
		"--scenarios-dir", scenariosDir,
		"--fail-on-stale",
		"--fail-on-unused-steps",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("expected clean audit to exit 0, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
}
