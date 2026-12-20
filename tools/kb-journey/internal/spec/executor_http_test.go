package spec

import (
	"context"
	"testing"
)

type captureExecutor struct {
	inputs []map[string]any
	out    map[string]any
}

func (c *captureExecutor) Execute(_ context.Context, _ string, input map[string]any, _ *AuthSpec) (map[string]any, error) {
	cp := make(map[string]any, len(input))
	for k, v := range input {
		cp[k] = v
	}
	c.inputs = append(c.inputs, cp)
	return c.out, nil
}

func TestExecutorSetsAllowErrorHTTPForNonZeroExpectStatus(t *testing.T) {
	yamlSpec := `schema: kb.journey-spec/v1
name: http-allow-error
scenarios:
  - id: s1
    name: Evaluate 4xx expect.status cleanly
    cases:
      - S-045.5
    steps:
      - id: implicit-401
        name: Implicit allowErrorHttp on expect.status 401
        http:
          method: GET
          url: http://127.0.0.1:9999/protected
        expect:
          status: 401
      - id: explicit-false
        name: Explicit allowErrorHttp false preserved
        http:
          method: GET
          url: http://127.0.0.1:9999/protected
          allowErrorHttp: false
        expect:
          status: 401
      - id: explicit-expected-status
        name: Explicit expectedStatus leaves allowErrorHttp unset
        http:
          method: GET
          url: http://127.0.0.1:9999/missing
          expectedStatus: 401
        expect:
          status: 401
      - id: no-expect-status
        name: Step without expect.status leaves allowErrorHttp unset
        http:
          method: GET
          url: http://127.0.0.1:9999/ok
        expect:
          contains:
            - ok
`
	sp, steps, err := ParseAndValidateSpec("allow-err.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	capExec := &captureExecutor{
		out: map[string]any{"status": 401, "body": `{"ok":false}`},
	}
	exec := &Executor{
		Primitives: capExec,
		Steps:      steps,
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec pass, got report=%+v", res.Report)
	}
	if len(capExec.inputs) != 4 {
		t.Fatalf("expected 4 calls, got %d", len(capExec.inputs))
	}

	if v, ok := capExec.inputs[0]["allowErrorHttp"]; !ok || v != true {
		t.Errorf("step 0: expected allowErrorHttp=true, got %#v (present=%v)", v, ok)
	}
	if v, ok := capExec.inputs[1]["allowErrorHttp"]; !ok || v != false {
		t.Errorf("step 1: expected explicit allowErrorHttp=false preserved, got %#v (present=%v)", v, ok)
	}
	if _, ok := capExec.inputs[2]["allowErrorHttp"]; ok {
		t.Errorf("step 2: expected allowErrorHttp unset when expectedStatus is set, got %#v", capExec.inputs[2])
	}
	if _, ok := capExec.inputs[3]["allowErrorHttp"]; ok {
		t.Errorf("step 3: expected allowErrorHttp unset when expect.status is omitted, got %#v", capExec.inputs[3])
	}
}

func TestExecutorSetsAllowNonZeroForCLIExpectExitCode(t *testing.T) {
	yamlSpec := `schema: kb.journey-spec/v1
name: cli-allow-nonzero
scenarios:
  - id: s1
    name: Evaluate cli expect.exitCode cleanly
    cases:
      - S-270.3
    steps:
      - id: implicit-nonzero
        name: Implicit allowNonZero on expect.exitCode 1
        cli:
          command: kb
          args: [status]
        expect:
          exitCode: 1
      - id: implicit-zero
        name: Implicit allowNonZero on expect.exitCode 0
        cli:
          command: kb
          args: [status]
        expect:
          exitCode: 0
      - id: explicit-false
        name: Explicit allowNonZero false preserved
        cli:
          command: kb
          args: [status]
          allowNonZero: false
        expect:
          exitCode: 1
      - id: no-expect-exit
        name: Step without expect.exitCode leaves allowNonZero unset
        cli:
          command: kb
          args: [status]
        expect:
          contains:
            - ok
`
	sp, steps, err := ParseAndValidateSpec("cli-allow-nonzero.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	capExec := &captureExecutor{
		out: map[string]any{"exitCode": 1, "stdout": "ok"},
	}
	exec := &Executor{
		Primitives: capExec,
		Steps:      steps,
	}
	// Use a dedicated step-matching spec to assert the injected flags without failing on step 1.
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if res.Passed {
		t.Fatalf("expected mismatch on step implicit-zero (got 1, want 0) to fail")
	}
	if len(capExec.inputs) != 2 {
		t.Fatalf("expected 2 calls before exitCode mismatch failed, got %d", len(capExec.inputs))
	}
	if v, ok := capExec.inputs[0]["allowNonZero"]; !ok || v != true {
		t.Errorf("step 0: expected allowNonZero=true, got %#v (present=%v)", v, ok)
	}
	if v, ok := capExec.inputs[1]["allowNonZero"]; !ok || v != true {
		t.Errorf("step 1: expected allowNonZero=true, got %#v (present=%v)", v, ok)
	}

	// Now check explicit false and omitted expect.exitCode.
	yamlSpec2 := `schema: kb.journey-spec/v1
name: cli-allow-nonzero-explicit
scenarios:
  - id: s2
    name: Explicit false and omitted expect.exitCode
    cases:
      - S-270.3
    steps:
      - id: explicit-false
        name: Explicit allowNonZero false preserved
        cli:
          command: kb
          args: [status]
          allowNonZero: false
        expect:
          exitCode: 1
      - id: no-expect-exit
        name: Step without expect.exitCode leaves allowNonZero unset
        cli:
          command: kb
          args: [status]
        expect:
          contains:
            - ok
`
	sp2, steps2, err := ParseAndValidateSpec("cli-explicit.journey.yaml", []byte(yamlSpec2), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	capExec2 := &captureExecutor{
		out: map[string]any{"exitCode": 1, "stdout": "ok"},
	}
	exec2 := &Executor{
		Primitives: capExec2,
		Steps:      steps2,
	}
	res2, err := exec2.RunSpec(context.Background(), sp2, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if !res2.Passed {
		t.Fatalf("expected pass, got report=%+v", res2.Report)
	}
	if v, ok := capExec2.inputs[0]["allowNonZero"]; !ok || v != false {
		t.Errorf("step explicit-false: expected allowNonZero=false preserved, got %#v (present=%v)", v, ok)
	}
	if _, ok := capExec2.inputs[1]["allowNonZero"]; ok {
		t.Errorf("step no-expect-exit: expected allowNonZero unset, got %#v", capExec2.inputs[1])
	}
}
