package spec_test

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/spec"
)

func starterStepsDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "steps"))
}

type fakeCall struct {
	primitive string
	input     map[string]any
	auth      *spec.AuthSpec
}

type fakePrimitiveExecutor struct {
	calls   []fakeCall
	handler func(ctx context.Context, primitive string, input map[string]any, authCfg *spec.AuthSpec) (map[string]any, error)
}

func (f *fakePrimitiveExecutor) Execute(ctx context.Context, primitive string, input map[string]any, authCfg *spec.AuthSpec) (map[string]any, error) {
	f.calls = append(f.calls, fakeCall{primitive: primitive, input: input, auth: authCfg})
	if f.handler != nil {
		return f.handler(ctx, primitive, input, authCfg)
	}
	return map[string]any{"exitCode": 0, "status": 200, "stdout": "ok"}, nil
}

func TestStarterCompositeStepsValidateCleanly(t *testing.T) {
	dir := starterStepsDir(t)
	expected := []string{
		"auth-login.step.yaml",
		"install-plugin.step.yaml",
		"create-foreign-repo.step.yaml",
	}
	for _, name := range expected {
		path := filepath.Join(dir, name)
		st, err := spec.LoadAndValidateStep(path)
		if err != nil {
			t.Fatalf("starter step %s failed validation: %v", name, err)
		}
		if st.Schema != spec.CompositeStepSchema {
			t.Fatalf("starter step %s schema=%q, want %q", name, st.Schema, spec.CompositeStepSchema)
		}
		if len(st.Steps) == 0 {
			t.Fatalf("starter step %s has no steps", name)
		}
	}

	summaries, err := spec.ValidatePath(dir, dir)
	if err != nil {
		t.Fatalf("ValidatePath(%s) failed: %v", dir, err)
	}
	if len(summaries) < len(expected) {
		t.Fatalf("ValidatePath(%s) returned %d summaries, want at least %d", dir, len(summaries), len(expected))
	}
}

func TestValidJourneySpecExecutesToStrictCaseRunV3(t *testing.T) {
	stepsDir := starterStepsDir(t)
	t.Setenv("KB_TEST_ORIGIN_SUFFIX", "v1")
	secretToken := "tok_super_secret_value_123456"

	journeyYAML := `
schema: kb.journey-spec/v1
name: plugin-login-flow
description: Exercises composite steps, vars, step outputs, auth context, and strict case-run/v3 emission.
cases:
  - S-001.1
  - PC-002.1
vars:
  origin: http://127.0.0.1:5050
  email: admin@kb-labs.local
  pluginRef: "@kb-labs/demo-plugin"
  expectedPluginId: "@kb-labs/demo-plugin"
  workspaceDir: /tmp/kb-ws
  repoPath: /tmp/foreign-repo
scenarios:
  - id: login-and-install
    name: Login, install plugin, create repo, and verify protected API
    cases:
      - S-001.1
      - PC-002.1
    auth:
      role: admin
      mode: secured
    steps:
      - id: do-login
        name: Authenticate admin
        uses: steps/auth-login
        with:
          origin: "${{ vars.origin }}"
          email: "${{ vars.email }}"
          passwordEnv: KB_TEST_ADMIN_PASSWORD
      - id: install-demo
        name: Install demo plugin
        uses: steps/install-plugin
        with:
          pluginRef: "${{ vars.pluginRef }}"
          expectedPluginId: "${{ vars.expectedPluginId }}"
          cwd: "${{ vars.workspaceDir }}"
      - id: make-repo
        name: Create foreign repo
        uses: steps/create-foreign-repo
        with:
          repoPath: "${{ vars.repoPath }}"
      - id: check-health
        name: Query protected endpoint with acquired token
        auth:
          role: admin
          mode: secured
        http:
          method: GET
          url: "${{ vars.origin }}/api/${{ env.KB_TEST_ORIGIN_SUFFIX }}/status"
          headers:
            Authorization: "Bearer ${{ steps.do-login.out.token }}"
            X-Auth-Role: "${{ auth.role }}"
            X-Tenant-Id: "${{ auth.tenantId }}"
        expect:
          status: 200
          contains:
            - healthy
          notContains:
            - fatal
          equals:
            ok: true
          jsonPath:
            data.commit: abcdef123456
            data.mode: secured
          noSecret: true
`
	sp, loadedSteps, err := spec.ParseAndValidateSpec("plugin-login.journey.yaml", []byte(journeyYAML), stepsDir, nil)
	if err != nil {
		t.Fatalf("valid journey spec rejected: %v", err)
	}
	if len(loadedSteps) != 3 {
		t.Fatalf("expected 3 loaded composite steps, got %d", len(loadedSteps))
	}

	fake := &fakePrimitiveExecutor{
		handler: func(_ context.Context, primitive string, input map[string]any, authCfg *spec.AuthSpec) (map[string]any, error) {
			switch primitive {
			case "auth":
				if input["origin"] != "http://127.0.0.1:5050" {
					t.Fatalf("unexpected auth origin: %v", input["origin"])
				}
				return map[string]any{
					"status":           200,
					"token":            secretToken,
					"cookie":           "kb_session=cookie_secret_987654",
					"cookieHeader":     "kb_session=cookie_secret_987654",
					"csrfToken":        "",
					"storageStatePath": "/tmp/state.json",
					"tenantId":         "tenant-acme",
				}, nil
			case "cli":
				args, _ := input["args"].([]any)
				if len(args) >= 3 && args[0] == "marketplace" && args[1] == "plugins" && args[2] == "list" {
					return map[string]any{"exitCode": 0, "stdout": `["@kb-labs/demo-plugin"]`}, nil
				}
				return map[string]any{"exitCode": 0, "stdout": "installed @kb-labs/demo-plugin"}, nil
			case "fs":
				return map[string]any{"ok": true, "path": input["path"]}, nil
			case "git":
				if input["action"] == "init" {
					return map[string]any{"path": input["path"], "exitCode": 0}, nil
				}
				return map[string]any{"commit": "abcdef123456", "exitCode": 0}, nil
			case "http":
				headers, _ := input["headers"].(map[string]any)
				if headers["Authorization"] != "Bearer "+secretToken {
					t.Fatalf("expected propagated token header, got %v", headers["Authorization"])
				}
				if headers["X-Auth-Role"] != "admin" {
					t.Fatalf("expected auth.role=admin, got %v", headers["X-Auth-Role"])
				}
				if headers["X-Tenant-Id"] != "tenant-acme" {
					t.Fatalf("expected auth.tenantId=tenant-acme, got %v", headers["X-Tenant-Id"])
				}
				if authCfg == nil || authCfg.Mode != "secured" {
					t.Fatalf("expected secured authCfg, got %+v", authCfg)
				}
				return map[string]any{
					"status": 200,
					"ok":     true,
					"body":   `{"state":"healthy","data":{"commit":"abcdef123456","mode":"secured"}}`,
				}, nil
			default:
				t.Fatalf("unexpected primitive %q", primitive)
				return nil, nil
			}
		},
	}

	reportDir := t.TempDir()
	exec := &spec.Executor{
		Primitives: fake,
		StepsDir:   stepsDir,
		Steps:      loadedSteps,
		RunConfig: cases.RunConfig{
			RunID:     "spec-test-1",
			Mode:      "secured",
			ReportDir: reportDir,
		},
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected RunSpec pass, got report=%+v", res.Report)
	}
	if len(res.CaseRun.Claims) != 2 {
		t.Fatalf("expected 2 claims, got %d", len(res.CaseRun.Claims))
	}

	// Write and re-validate strictly against kb.qa-case-run/v3 additionalProperties: false.
	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON failed: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	if _, err := cases.ValidateCaseRunRawJSON(raw, reportDir); err != nil {
		t.Fatalf("ValidateCaseRunRawJSON failed: %v", err)
	}

	// Ensure secret token never leaked to written evidence logs.
	logRef := res.CaseRun.Claims[0].LogRef
	if logRef != "" {
		logBytes, err := os.ReadFile(filepath.Join(reportDir, filepath.FromSlash(logRef)))
		if err != nil {
			t.Fatalf("read evidence log: %v", err)
		}
		if strings.Contains(string(logBytes), secretToken) {
			t.Fatalf("secret token leaked into evidence log %s", logRef)
		}
		if strings.Contains(string(logBytes), "cookie_secret_987654") {
			t.Fatalf("session cookie leaked into evidence log %s", logRef)
		}
	}
}

func TestRunSpecFailureProducesDiagBundleAndNoSecretFailure(t *testing.T) {
	secret := "super_secret_token_xyz_987654"
	journeyYAML := `
schema: kb.journey-spec/v1
name: leak-check
scenarios:
  - id: leak
    name: Catch secret leak in output
    cases:
      - S-010.1
    steps:
      - id: call
        name: Call endpoint
        http:
          method: GET
          url: http://127.0.0.1:5050/leak
        expect:
          noSecret: true
`
	sp, loaded, err := spec.ParseAndValidateSpec("leak.journey.yaml", []byte(journeyYAML), "", nil)
	if err != nil {
		t.Fatalf("unexpected parse error: %v", err)
	}
	reportDir := t.TempDir()
	exec := &spec.Executor{
		Primitives: &fakePrimitiveExecutor{
			handler: func(_ context.Context, _ string, _ map[string]any, _ *spec.AuthSpec) (map[string]any, error) {
				return map[string]any{"status": 200, "stdout": "leaked " + secret}, nil
			},
		},
		Steps: loaded,
		RunConfig: cases.RunConfig{
			RunID:        "leak-run-1",
			Mode:         "secured",
			ReportDir:    reportDir,
			ExtraSecrets: []string{secret},
		},
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec error: %v", err)
	}
	if res.Passed {
		t.Fatal("expected failure when secret leaks with expect.noSecret=true")
	}
	if res.Report.Steps[0].DiagBundle == "" {
		t.Fatal("expected diagnostic bundle created on step failure")
	}
	if strings.Contains(res.Report.Steps[0].Message, secret) {
		t.Fatalf("secret leaked into failure message: %s", res.Report.Steps[0].Message)
	}
	if _, err := os.Stat(filepath.Join(res.Report.Steps[0].DiagBundle, "summary.json")); err != nil {
		t.Fatalf("expected summary.json in diag bundle: %v", err)
	}
}

func TestRejectUnknownFields(t *testing.T) {
	cases := []struct {
		name string
		yaml string
		step bool
	}{
		{
			name: "journey root unknown field",
			yaml: "schema: kb.journey-spec/v1\nname: x\nunknownKey: 1\nscenarios:\n  - id: a\n    name: a\n    cases: [S-001.1]\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n",
		},
		{
			name: "scenario unknown field",
			yaml: "schema: kb.journey-spec/v1\nname: x\nscenarios:\n  - id: a\n    name: a\n    cases: [S-001.1]\n    bogus: true\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n",
		},
		{
			name: "step unknown field",
			yaml: "schema: kb.journey-spec/v1\nname: x\nscenarios:\n  - id: a\n    name: a\n    cases: [S-001.1]\n    steps:\n      - name: s\n        retry: 3\n        cli: {command: kb, args: [status]}\n",
		},
		{
			name: "expect unknown field",
			yaml: "schema: kb.journey-spec/v1\nname: x\nscenarios:\n  - id: a\n    name: a\n    cases: [S-001.1]\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n        expect: {regex: '.*'}\n",
		},
		{
			name: "auth override unknown field",
			yaml: "schema: kb.journey-spec/v1\nname: x\nscenarios:\n  - id: a\n    name: a\n    cases: [S-001.1]\n    steps:\n      - name: s\n        auth: {role: admin, extraField: 1}\n        http: {method: GET, url: http://localhost}\n",
		},
		{
			name: "composite step unknown root field",
			step: true,
			yaml: "schema: kb.journey-step/v1\nname: s\nmagic: true\nsteps:\n  - name: s\n    cli: {command: kb, args: [status]}\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var err error
			if tc.step {
				_, err = spec.ParseAndValidateStep("test.step.yaml", []byte(tc.yaml))
			} else {
				_, _, err = spec.ParseAndValidateSpec("test.journey.yaml", []byte(tc.yaml), "", nil)
			}
			if err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestRejectAllForbiddenKeysAtAnyDepth(t *testing.T) {
	forbidden := []string{
		"if", "else", "elif", "for", "foreach", "while", "loop",
		"switch", "case", "match", "eval", "exec", "script", "expr",
		"shell", "bash", "sh", "sleep", "delay", "wait_ms", "goto",
		"return", "function", "fn", "macro", "template", "matrix_expr",
	}
	for _, key := range forbidden {
		t.Run("journey_nested_"+key, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: bad\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: step1\n        http:\n          method: GET\n          nested:\n            " + key + ": true\n"
			_, _, err := spec.ParseAndValidateSpec("bad.journey.yaml", []byte(y), "", nil)
			if err == nil {
				t.Fatalf("expected forbidden key %q to be rejected in .journey.yaml", key)
			}
			if !strings.Contains(err.Error(), "forbidden key") {
				t.Fatalf("expected forbidden key error for %q, got: %v", key, err)
			}
		})
		t.Run("step_nested_"+key, func(t *testing.T) {
			y := "schema: kb.journey-step/v1\nname: bad\nsteps:\n  - name: step1\n    cli:\n      command: kb\n      args: [status]\n      " + key + ": true\n"
			_, err := spec.ParseAndValidateStep("bad.step.yaml", []byte(y))
			if err == nil {
				t.Fatalf("expected forbidden key %q to be rejected in .step.yaml", key)
			}
			if !strings.Contains(err.Error(), "forbidden key") {
				t.Fatalf("expected forbidden key error for %q, got: %v", key, err)
			}
		})
	}
}

func TestRejectRawShellInCLI(t *testing.T) {
	shells := []struct {
		name string
		yaml string
	}{
		{"bash_command", "command: bash\n          args: ['-c', 'echo hi']"},
		{"sh_path", "command: /bin/sh\n          args: ['-c', 'echo hi']"},
		{"zsh_argv", "argv: ['/usr/bin/zsh', '-c', 'ls']"},
		{"bash_inline_string", "command: 'bash -c whoami'"},
		{"powershell_exe", "command: PowerShell.exe\n          args: ['-Command', 'dir']"},
		{"cmd_exe", "command: cmd.exe\n          args: ['/c', 'dir']"},
		{"fish_command", "command: fish\n          args: ['-c', 'echo']"},
		{"dash_command", "command: dash\n          args: ['-c', 'echo']"},
		{"args_not_list", "command: kb\n          args: 'plugins list'"},
	}
	for _, tc := range shells {
		t.Run(tc.name, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: shell\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: bad-cli\n        cli:\n          " + tc.yaml + "\n"
			_, _, err := spec.ParseAndValidateSpec("shell.journey.yaml", []byte(y), "", nil)
			if err == nil {
				t.Fatalf("expected shell cli invocation %s to be rejected", tc.name)
			}
		})
	}

	// Also verify dynamic rejection when shell binary comes from a variable.
	t.Run("dynamic_var_resolves_to_bash", func(t *testing.T) {
		y := `
schema: kb.journey-spec/v1
name: dynamic-shell
vars:
  bin: bash
scenarios:
  - id: s1
    name: s1
    cases: [S-001.1]
    steps:
      - name:sneaky:
        cli:
          command: "${{ vars.bin }}"
          args: ["-c", "echo hi"]
`
		// Fix typo in step YAML above cleanly:
		y = strings.ReplaceAll(y, "- name:sneaky:", "- name: sneaky")
		sp, loaded, err := spec.ParseAndValidateSpec("dyn.journey.yaml", []byte(y), "", nil)
		if err != nil {
			t.Fatalf("unexpected static parse error: %v", err)
		}
		exec := &spec.Executor{Primitives: &fakePrimitiveExecutor{}, Steps: loaded}
		res, err := exec.RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("unexpected RunSpec error: %v", err)
		}
		if res.Passed {
			t.Fatal("expected dynamic bash invocation to fail at runtime")
		}
		if !strings.Contains(res.Report.Steps[0].Message, "raw shell invocation") {
			t.Fatalf("expected raw shell error, got: %s", res.Report.Steps[0].Message)
		}
	})
}

func TestRejectNestedUsesInCompositeStep(t *testing.T) {
	y := `
schema: kb.journey-step/v1
name: nested
steps:
  - name: call-other
    uses: steps/auth-login
    with:
      origin: http://localhost
      email: a@b.c
      passwordEnv: PW
`
	_, err := spec.ParseAndValidateStep("nested.step.yaml", []byte(y))
	if err == nil {
		t.Fatal("expected nested `uses:` inside .step.yaml to be rejected")
	}
	if !strings.Contains(err.Error(), "nested `uses:`") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRejectInterpolationOperatorsAndFunctions(t *testing.T) {
	badExprs := []string{
		"${{ vars.a && vars.b }}",
		"${{ vars.a || vars.b }}",
		"${{ vars.a == 'x' }}",
		"${{ vars.a != 'x' }}",
		"${{ vars.a < 10 }}",
		"${{ vars.a > 10 }}",
		"${{ vars.a + vars.b }}",
		"${{ vars.a - vars.b }}",
		"${{ vars.ok ? vars.a : vars.b }}",
		"${{ vars.a | upper }}",
		"${{ !vars.a }}",
		"${{ upper(vars.a) }}",
		"${{ vars.items[0] }}",
		"${{ vars.a; vars.b }}",
		"${{ `whoami` }}",
		"${{ $(id) }}",
		"${{ unclosed",
		"${{ auth.unknownField }}",
		"${{ }}",
	}
	for _, expr := range badExprs {
		t.Run(expr, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: expr\nvars:\n  a: x\n  b: y\n  ok: true\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: check\n        http:\n          method: GET\n          url: " + `"` + expr + `"` + "\n"
			_, _, err := spec.ParseAndValidateSpec("expr.journey.yaml", []byte(y), "", nil)
			if err == nil {
				t.Fatalf("expected expression %q to be rejected", expr)
			}
		})
	}

	// inputs.* must be rejected inside .journey.yaml
	y := "schema: kb.journey-spec/v1\nname: bad-inputs\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: check\n        http:\n          method: GET\n          url: \"${{ inputs.foo }}\"\n"
	if _, _, err := spec.ParseAndValidateSpec("bad.journey.yaml", []byte(y), "", nil); err == nil {
		t.Fatal("expected inputs.* to be rejected inside .journey.yaml")
	}
}

func TestRejectForwardAndUnknownStepReferences(t *testing.T) {
	// Forward reference in journey spec
	forwardJourney := `
schema: kb.journey-spec/v1
name: forward
scenarios:
  - id: s1
    name: s1
    cases: [S-001.1]
    steps:
      - id: first
        name: First reads second
        http:
          method: GET
          url: "${{ steps.second.out.url }}"
      - id: second
        name: Second produces url
        http:
          method: GET
          url: http://localhost
`
	if _, _, err := spec.ParseAndValidateSpec("fwd.journey.yaml", []byte(forwardJourney), "", nil); err == nil {
		t.Fatal("expected forward step-id reference in .journey.yaml to be rejected")
	}

	// Forward reference in composite step
	forwardStep := `
schema: kb.journey-step/v1
name: forward-step
steps:
  - id: first
    name: First reads second
    cli:
      command: kb
      args: ["${{ steps.second.out.id }}"]
  - id: second
    name: Second
    cli:
      command: kb
      args: ["status"]
`
	if _, err := spec.ParseAndValidateStep("fwd.step.yaml", []byte(forwardStep)); err == nil {
		t.Fatal("expected forward step-id reference in .step.yaml to be rejected")
	}

	// Output referencing unknown step id
	unknownOut := `
schema: kb.journey-step/v1
name: bad-out
outputs:
  val:
    value: "${{ steps.missing.out.foo }}"
steps:
  - id: first
    name: First
    cli:
      command: kb
      args: ["status"]
`
	if _, err := spec.ParseAndValidateStep("bad-out.step.yaml", []byte(unknownOut)); err == nil {
		t.Fatal("expected output referencing unknown step id to be rejected")
	}
}

func TestRejectMissingAndMalformedCases(t *testing.T) {
	tests := []struct {
		name  string
		cases string
	}{
		{"missing_cases", ""},
		{"empty_cases", "    cases: []\n"},
		{"malformed_id", "    cases: [INVALID-1]\n"},
		{"wrong_prefix", "    cases: [T-001.1]\n"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: nocases\nscenarios:\n  - id: s1\n    name: s1\n" + tc.cases + "    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n"
			if _, _, err := spec.ParseAndValidateSpec("nocases.journey.yaml", []byte(y), "", nil); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRejectInvalidWithInputs(t *testing.T) {
	stepsDir := t.TempDir()
	stepYAML := `
schema: kb.journey-step/v1
name: typed-inputs
inputs:
  host:
    type: string
    required: true
  port:
    type: int
    required: true
  tls:
    type: bool
    required: false
    default: false
  tags:
    type: list
    required: false
steps:
  - id: ping
    name: Ping
    http:
      method: GET
      url: "http://${{ inputs.host }}"
`
	if err := os.WriteFile(filepath.Join(stepsDir, "typed.step.yaml"), []byte(stepYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		with string
	}{
		{"missing_required", "with:\n          host: localhost"},
		{"unknown_input", "with:\n          host: localhost\n          port: 8080\n          extra: 1"},
		{"wrong_type_int_as_string", "with:\n          host: localhost\n          port: '8080'"},
		{"wrong_type_bool_as_string", "with:\n          host: localhost\n          port: 8080\n          tls: 'yes'"},
		{"wrong_type_list_as_string", "with:\n          host: localhost\n          port: 8080\n          tags: 'a,b'"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: bad-with\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: call\n        uses: steps/typed\n        " + tc.with + "\n"
			if _, _, err := spec.ParseAndValidateSpec("bad-with.journey.yaml", []byte(y), stepsDir, nil); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRejectZeroMultipleActionKeysAndWithWithoutUses(t *testing.T) {
	tests := []struct {
		name string
		step string
	}{
		{
			name: "zero_action_keys",
			step: "      - id: empty\n        name: nothing\n",
		},
		{
			name: "multiple_action_keys",
			step: "      - id: both\n        name: both\n        cli: {command: kb, args: [status]}\n        http: {method: GET, url: http://localhost}\n",
		},
		{
			name: "multiple_empty_action_keys",
			step: "      - id: both-empty\n        name: both\n        cli: {}\n        http: {}\n",
		},
		{
			name: "with_without_uses",
			step: "      - id: bad-with\n        name: bad\n        cli: {command: kb, args: [status]}\n        with: {foo: bar}\n",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			y := "schema: kb.journey-spec/v1\nname: actions\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n" + tc.step
			if _, _, err := spec.ParseAndValidateSpec("actions.journey.yaml", []byte(y), "", nil); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRejectAliasesDuplicateKeysAndMultiDoc(t *testing.T) {
	tests := []struct {
		name string
		yaml string
	}{
		{
			name: "yaml_anchor_alias",
			yaml: "schema: kb.journey-spec/v1\nname: a\nvars:\n  x: &anchor val\n  y: *anchor\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n",
		},
		{
			name: "duplicate_key",
			yaml: "schema: kb.journey-spec/v1\nname: a\nname: b\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n",
		},
		{
			name: "multi_document",
			yaml: "schema: kb.journey-spec/v1\nname: a\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: s\n        cli: {command: kb, args: [status]}\n---\nschema: kb.journey-spec/v1\nname: b\n",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := spec.ParseAndValidateSpec("guard.journey.yaml", []byte(tc.yaml), "", nil); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}
