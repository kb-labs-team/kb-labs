package spec_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/playwright"
	"github.com/kb-labs/kb-journey/internal/primitives"
	"github.com/kb-labs/kb-journey/internal/spec"
)

type dispatchPrimitiveExecutor struct {
	state *primitives.State
}

func (d *dispatchPrimitiveExecutor) Execute(ctx context.Context, primitive string, input map[string]any, _ *spec.AuthSpec) (map[string]any, error) {
	res, err := primitives.Dispatch(ctx, primitive, input, d.state)
	if res == nil {
		return nil, err
	}
	if m, ok := res.(map[string]any); ok {
		return m, err
	}
	raw, mErr := json.Marshal(res)
	if mErr != nil {
		return map[string]any{"value": res}, err
	}
	var out map[string]any
	if uErr := json.Unmarshal(raw, &out); uErr != nil {
		return map[string]any{"value": res}, err
	}
	return out, err
}

func writeFakePlaywrightBinary(t *testing.T, stdoutContent string, exitCode int) string {
	t.Helper()
	dir := t.TempDir()
	outPath := filepath.Join(dir, "report.json")
	if err := os.WriteFile(outPath, []byte(stdoutContent), 0o600); err != nil {
		t.Fatalf("write fake report: %v", err)
	}
	exitStr := "0"
	if exitCode == 1 {
		exitStr = "1"
	}
	binPath := filepath.Join(dir, "fake-playwright")
	script := "#!/bin/sh\ncat '" + strings.ReplaceAll(outPath, "'", "'\\''") + "'\nexit " + exitStr + "\n"
	if err := os.WriteFile(binPath, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake binary: %v", err)
	}
	return binPath
}

func assertStrictCaseRunV3(t *testing.T, cr *cases.CaseRun, reportDir string, wantStatus string) {
	t.Helper()
	raw, err := json.Marshal(cr)
	if err != nil {
		t.Fatalf("marshal CaseRun: %v", err)
	}
	if _, err := cases.ValidateCaseRunRawJSON(raw, reportDir); err != nil {
		t.Fatalf("ValidateCaseRunRawJSON failed: %v\nraw=%s", err, string(raw))
	}
	if len(cr.Claims) == 0 {
		t.Fatalf("expected non-empty CaseRun.Claims, got %+v", cr)
	}
	for _, c := range cr.Claims {
		if c.Status != wantStatus {
			t.Errorf("claim %s status=%q, want %q", c.ClaimID, c.Status, wantStatus)
		}
	}
}

func TestExecutorPlaywrightFailClosedMatrixEndToEnd(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX sh helper used in unit test")
	}

	fourClaimsYAML := func(binPath string) string {
		return `schema: kb.journey-spec/v1
name: pw-matrix
scenarios:
  - id: studio-check
    name: Verify four expected Studio claims via Playwright
    cases:
      - S-016.1
      - S-016.2
      - S-016.3
      - S-016.4
    steps:
      - id: pw-step
        name: Run Playwright Studio suite
        cases:
          - S-016.1
          - S-016.2
          - S-016.3
          - S-016.4
        playwright:
          command: "` + binPath + `"
          mode: local
          args:
            - studio.spec.ts
`
	}

	allFourPassJSON := `{"suites":[{"title":"studio.spec.ts","specs":[
		{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
		{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
		{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
		{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
	]}]}`

	matrix := []struct {
		name       string
		stdoutJSON string
		exitCode   int
		wantPass   bool
	}{
		{
			name:       "1_exit_0_all_specs_and_expected_claims_pass",
			stdoutJSON: allFourPassJSON,
			exitCode:   0,
			wantPass:   true,
		},
		{
			name:       "2_exit_1_valid_json_all_claims_pass",
			stdoutJSON: allFourPassJSON,
			exitCode:   1,
			wantPass:   false,
		},
		{
			name: "3a_exit_0_one_tagged_spec_fail",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":false,"tests":[{"status":"unexpected","results":[{"status":"failed","error":{"message":"boom"}}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "3b_exit_0_one_untagged_spec_fail",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"untagged console error check","ok":false,"tests":[{"status":"unexpected","results":[{"status":"failed","error":{"message":"500"}}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "4_exit_0_one_pass_and_one_skipped",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"extra skipped spec","ok":true,"tests":[{"status":"skipped","results":[{"status":"skipped"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "5_exit_0_3_of_4_expected_claims_pass_4th_missing",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "6_exit_0_report_errors_non_empty",
			stdoutJSON: `{"errors":[{"message":"Unhandled worker rejection"}],"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "7_exit_0_flaky_spec_passed_on_retry",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"expected","results":[{"status":"failed","error":{"message":"retry1"}},{"status":"passed"}]}]},
				{"title":"@S-016.2 c2","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.3 c3","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
				{"title":"@S-016.4 c4","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name: "8_all_specs_skipped",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 c1","ok":true,"tests":[{"status":"skipped","results":[{"status":"skipped"}]}]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
		{
			name:       "9_zero_specs_in_report",
			stdoutJSON: `{"suites":[]}`,
			exitCode:   0,
			wantPass:   false,
		},
		{
			name:       "10_corrupted_malformed_json_stdout",
			stdoutJSON: `{"suites":[{"broken`,
			exitCode:   0,
			wantPass:   false,
		},
		{
			name: "11_multi_project_project_A_pass_project_B_skipped",
			stdoutJSON: `{"suites":[{"title":"studio.spec.ts","specs":[
				{"title":"@S-016.1 @S-016.2 @S-016.3 @S-016.4 multi","ok":true,"tests":[
					{"projectName":"chromium","status":"expected","results":[{"status":"passed"}]},
					{"projectName":"mobile","status":"skipped","results":[{"status":"skipped"}]}
				]}
			]}]}`,
			exitCode: 0,
			wantPass: false,
		},
	}

	for _, tc := range matrix {
		t.Run(tc.name, func(t *testing.T) {
			bin := writeFakePlaywrightBinary(t, tc.stdoutJSON, tc.exitCode)
			sp, steps, err := spec.ParseAndValidateSpec("matrix.journey.yaml", []byte(fourClaimsYAML(bin)), "", nil)
			if err != nil {
				t.Fatalf("ParseAndValidateSpec: %v", err)
			}
			reportDir := t.TempDir()
			exec := &spec.Executor{
				Primitives: &dispatchPrimitiveExecutor{state: &primitives.State{WorkspaceRoot: t.TempDir()}},
				Steps:      steps,
				RunConfig: cases.RunConfig{
					RunID:     "matrix-" + tc.name,
					Mode:      "local",
					ReportDir: reportDir,
				},
			}
			res, err := exec.RunSpec(context.Background(), sp, nil)
			if err != nil {
				t.Fatalf("RunSpec unexpected structural error: %v", err)
			}
			if res.Passed != tc.wantPass {
				t.Fatalf("res.Passed=%v, want %v (steps=%+v)", res.Passed, tc.wantPass, res.Report.Steps)
			}
			wantClaimStatus := "FAIL"
			if tc.wantPass {
				wantClaimStatus = "PASS"
			}
			assertStrictCaseRunV3(t, res.CaseRun, reportDir, wantClaimStatus)
		})
	}
}

func TestExecutorPlaywrightExpectedCasesForwardingAndAntiBypass(t *testing.T) {
	t.Run("multi-step scenario forwards per-step st.Cases without cross-step breakage", func(t *testing.T) {
		yamlDoc := `schema: kb.journey-spec/v1
name: multi-pw-steps
scenarios:
  - id: visual-and-tabs
    name: Separate Playwright steps claim disjoint subsets of sc.Cases
    cases:
      - S-352.1
      - S-352.3
    steps:
      - id: step-visual
        name: Visual spec
        cases:
          - S-352.1
        playwright:
          command: playwright
          args: [visual.spec.ts]
      - id: step-tabs
        name: Tabs spec
        cases:
          - S-352.3
        playwright:
          command: playwright
          args: [tabs.spec.ts]
`
		sp, steps, err := spec.ParseAndValidateSpec("multi-pw.journey.yaml", []byte(yamlDoc), "", nil)
		if err != nil {
			t.Fatalf("ParseAndValidateSpec: %v", err)
		}
		call := 0
		state := &primitives.State{
			WorkspaceRoot: t.TempDir(),
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				call++
				cid := "@S-352.1"
				if call == 2 {
					cid = "@S-352.3"
				}
				raw := `{"suites":[{"title":"s","specs":[{"title":"` + cid + ` ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
				return playwright.ParseReport([]byte(raw), cfg.ParseOptions)
			},
		}
		res, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: state},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if !res.Passed {
			t.Fatalf("expected multi-step scenario with disjoint st.Cases to PASS, got: %+v", res.Report.Steps)
		}
	})

	t.Run("mixed CLI and Playwright scenario forwards only Playwright step cases", func(t *testing.T) {
		ws := t.TempDir()
		hostSess, err := host.NewSession(host.Config{InstallRoot: ws})
		if err != nil {
			t.Fatalf("host.NewSession: %v", err)
		}
		yamlDoc := `schema: kb.journey-spec/v1
name: mixed-cli-pw
scenarios:
  - id: trust-lifecycle
    name: CLI step claims S-433.1 and Playwright step claims S-433.3
    cases:
      - S-433.1
      - S-433.3
    steps:
      - id: cli-step
        name: CLI verification
        cases:
          - S-433.1
        cli:
          command: echo
          args: [trusted-ok]
        expect:
          exitCode: 0
      - id: pw-step
        name: Playwright Studio verification
        cases:
          - S-433.3
        playwright:
          command: playwright
          args: [trust.spec.ts]
`
		sp, steps, err := spec.ParseAndValidateSpec("mixed.journey.yaml", []byte(yamlDoc), "", nil)
		if err != nil {
			t.Fatalf("ParseAndValidateSpec: %v", err)
		}
		state := &primitives.State{
			WorkspaceRoot: ws,
			Host:          hostSess,
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				raw := `{"suites":[{"title":"s","specs":[{"title":"@S-433.3 trust gate","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
				return playwright.ParseReport([]byte(raw), cfg.ParseOptions)
			},
		}
		res, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: state},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if !res.Passed {
			t.Fatalf("expected mixed CLI + Playwright scenario to PASS, got: %+v", res.Report.Steps)
		}
	})

	t.Run("scenario with empty st.Cases on sole Playwright step forwards sc.Cases and fails if missing", func(t *testing.T) {
		yamlDoc := `schema: kb.journey-spec/v1
name: fallback-sc-cases
scenarios:
  - id: sole-pw
    name: Scenario declares sc.Cases without repeating st.Cases on sole Playwright step
    cases:
      - S-016.1
      - S-016.2
    steps:
      - id: prep
        name: Write marker file
        fs:
          action: write
          path: marker.txt
          content: ready
      - id: ui
        name: Run Playwright without st.Cases
        playwright:
          command: playwright
          args: [studio.spec.ts]
`
		sp, steps, err := spec.ParseAndValidateSpec("fallback.journey.yaml", []byte(yamlDoc), "", nil)
		if err != nil {
			t.Fatalf("ParseAndValidateSpec: %v", err)
		}
		state := &primitives.State{
			WorkspaceRoot: t.TempDir(),
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				// Only emits S-016.1; S-016.2 from sc.Cases is missing!
				raw := `{"suites":[{"title":"s","specs":[{"title":"@S-016.1 only","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
				return playwright.ParseReport([]byte(raw), cfg.ParseOptions)
			},
		}
		res, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: state},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if res.Passed {
			t.Fatal("expected FAIL when sole Playwright step without st.Cases misses S-016.2 from sc.Cases")
		}
		if !strings.Contains(res.Report.Steps[0].Message, "S-016.2") {
			t.Errorf("expected failure message to mention missing S-016.2, got: %q", res.Report.Steps[0].Message)
		}
	})

	t.Run("user YAML cannot disable fail-closed checks via allowFlaky or empty expectedCases", func(t *testing.T) {
		yamlDoc := `schema: kb.journey-spec/v1
name: anti-bypass
scenarios:
  - id: bypass-attempt
    name: Attempt to bypass flaky and expectedCases checks in YAML
    cases:
      - S-016.1
      - S-016.2
    steps:
      - id: ui
        name: Run Playwright with bypass flags
        cases:
          - S-016.1
          - S-016.2
        playwright:
          command: playwright
          allowFlaky: true
          expectedCases: []
          args: [studio.spec.ts]
`
		sp, steps, err := spec.ParseAndValidateSpec("anti-bypass.journey.yaml", []byte(yamlDoc), "", nil)
		if err != nil {
			t.Fatalf("ParseAndValidateSpec: %v", err)
		}

		// Subcheck A: missing S-016.2 still rejected despite expectedCases: [] in YAML.
		stateMissing := &primitives.State{
			WorkspaceRoot: t.TempDir(),
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				raw := `{"suites":[{"title":"s","specs":[{"title":"@S-016.1 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
				return playwright.ParseReport([]byte(raw), cfg.ParseOptions)
			},
		}
		resMissing, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: stateMissing},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if resMissing.Passed {
			t.Fatal("expected FAIL: user YAML expectedCases: [] must not wipe out st.Cases")
		}

		// Subcheck B: flaky spec still rejected despite allowFlaky: true in YAML.
		stateFlaky := &primitives.State{
			WorkspaceRoot: t.TempDir(),
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				raw := `{"suites":[{"title":"s","specs":[
					{"title":"@S-016.1 flaky","ok":true,"tests":[{"status":"flaky","results":[{"status":"failed"},{"status":"passed"}]}]},
					{"title":"@S-016.2 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
				]}]}`
				return playwright.ParseReport([]byte(raw), cfg.ParseOptions)
			},
		}
		resFlaky, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: stateFlaky},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if resFlaky.Passed {
			t.Fatal("expected FAIL: user YAML allowFlaky: true must not disable fail-closed flaky rejection")
		}

		// Also verify non-nil runner error is not ignored.
		stateRunErr := &primitives.State{
			WorkspaceRoot: t.TempDir(),
			PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
				raw := `{"suites":[{"title":"s","specs":[
					{"title":"@S-016.1 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]},
					{"title":"@S-016.2 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}
				]}]}`
				parsed, _ := playwright.ParseReport([]byte(raw), cfg.ParseOptions)
				return parsed, errors.New("exit status 1")
			},
		}
		resRunErr, err := (&spec.Executor{
			Primitives: &dispatchPrimitiveExecutor{state: stateRunErr},
			Steps:      steps,
		}).RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if resRunErr.Passed {
			t.Fatal("expected FAIL when PlaywrightRunner returns non-nil error")
		}
	})
}

func TestRunSpecResolvesVarsDeterministically(t *testing.T) {
	sp := &spec.JourneySpec{
		Schema: spec.JourneySpecSchema,
		Name:   "deterministic-vars",
		Cases:  []string{"S-001.1"},
		Vars: map[string]any{
			"zeta":  "${{ env.MISSING_ZETA }}",
			"alpha": "${{ env.MISSING_ALPHA }}",
			"mid":   "${{ env.MISSING_MID }}",
		},
		Scenarios: []spec.ScenarioSpec{
			{
				ID:    "s1",
				Name:  "noop",
				Cases: []string{"S-001.1"},
				Steps: []spec.StepSpec{
					{Name: "noop", FS: map[string]any{"action": "read", "path": "x"}},
				},
			},
		},
	}
	exec := &spec.Executor{
		Primitives: &dispatchPrimitiveExecutor{state: &primitives.State{WorkspaceRoot: t.TempDir()}},
	}
	for i := 0; i < 20; i++ {
		_, err := exec.RunSpec(context.Background(), sp, nil)
		if err == nil {
			t.Fatal("expected missing env var error")
		}
		if !strings.Contains(err.Error(), "resolve vars.alpha:") {
			t.Fatalf("iteration %d: expected deterministic first missing var alpha, got: %v", i, err)
		}
	}
}
