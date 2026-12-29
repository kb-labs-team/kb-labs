package spec

import (
	"context"
	"encoding/json"
	"strings"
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

type sequenceExecutor struct {
	outs   []map[string]any
	inputs []map[string]any
	idx    int
}

func (s *sequenceExecutor) Execute(_ context.Context, _ string, input map[string]any, _ *AuthSpec) (map[string]any, error) {
	cp := make(map[string]any, len(input))
	for k, v := range input {
		cp[k] = v
	}
	s.inputs = append(s.inputs, cp)
	if s.idx >= len(s.outs) {
		return map[string]any{}, nil
	}
	out := s.outs[s.idx]
	s.idx++
	return out, nil
}

func TestExecutorRegistersExtractedHTTPSecretsAndRedactsLaterSteps(t *testing.T) {
	const (
		clientSecret  = "csec_exec_value_111111"
		activationURL = "https://example.test/verify/exec_tok_222222"
	)

	yamlSpec := `schema: kb.journey-spec/v1
name: http-extracted-secrets
scenarios:
  - id: s1
    name: Extract HTTP secrets, pass noSecret, and redact in reports and later steps
    cases:
      - S-045.8
    steps:
      - id: reg
        name: Register machine identity
        http:
          method: POST
          url: http://127.0.0.1:9999/auth/register
        expect:
          status: 201
          noSecret: true
      - id: consume
        name: Consume extracted secret in follow-up request
        http:
          method: POST
          url: http://127.0.0.1:9999/auth/token
          headers:
            X-Activation: "${{ steps.reg.out.activationUrl }}"
          body:
            clientSecret: "${{ steps.reg.out.clientSecret }}"
        expect:
          status: 200
          noSecret: true
`
	sp, steps, err := ParseAndValidateSpec("http-secrets.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	seq := &sequenceExecutor{
		outs: []map[string]any{
			{
				"status":        201,
				"body":          `{"clientId":"cid_1","clientSecret":"[REDACTED]","activationUrl":"[REDACTED]"}`,
				"clientId":      "cid_1",
				"clientSecret":  clientSecret,
				"activationUrl": activationURL,
			},
			{
				"status": 200,
				"body":   `{"ok":true}`,
			},
		},
	}
	exec := &Executor{Primitives: seq, Steps: steps}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec pass, got report=%+v", res.Report)
	}

	bodyArg, _ := seq.inputs[1]["body"].(map[string]any)
	if bodyArg["clientSecret"] != clientSecret {
		t.Fatalf("expected step 2 to receive real clientSecret, got %#v", bodyArg["clientSecret"])
	}
	hdrArg, _ := seq.inputs[1]["headers"].(map[string]any)
	if hdrArg["X-Activation"] != activationURL {
		t.Fatalf("expected step 2 to receive real activationUrl, got %#v", hdrArg["X-Activation"])
	}

	reportRaw, err := json.Marshal(res.Report)
	if err != nil {
		t.Fatalf("marshal report: %v", err)
	}
	if strings.Contains(string(reportRaw), clientSecret) || strings.Contains(string(reportRaw), activationURL) {
		t.Fatalf("raw extracted secret leaked into run report: %s", string(reportRaw))
	}

	// Verify a later step echoing the extracted secret fails expect.noSecret.
	leakYAML := `schema: kb.journey-spec/v1
name: http-extracted-secret-leak
scenarios:
  - id: leak
    name: Echoing an extracted secret fails expect.noSecret
    cases:
      - S-045.8
    steps:
      - id: reg
        name: Register machine identity
        http:
          method: POST
          url: http://127.0.0.1:9999/auth/register
        expect:
          status: 201
          noSecret: true
      - id: echo-leak
        name: CLI unexpectedly echoes activationUrl
        cli:
          command: echo
          args: [hello]
        expect:
          exitCode: 0
          noSecret: true
`
	spLeak, stepsLeak, err := ParseAndValidateSpec("leak.journey.yaml", []byte(leakYAML), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec leak: %v", err)
	}
	seqLeak := &sequenceExecutor{
		outs: []map[string]any{
			{
				"status":        201,
				"body":          `{"clientId":"cid_1","activationUrl":"[REDACTED]"}`,
				"activationUrl": activationURL,
			},
			{
				"exitCode": 0,
				"stdout":   "leaked=" + activationURL,
			},
		},
	}
	resLeak, err := (&Executor{Primitives: seqLeak, Steps: stepsLeak}).RunSpec(context.Background(), spLeak, nil)
	if err != nil {
		t.Fatalf("RunSpec leak: %v", err)
	}
	if resLeak.Passed {
		t.Fatal("expected expect.noSecret to fail when a later step echoes an extracted secret")
	}
}

func TestExecutorSupportsFollowRedirectsFalseAndNestedStepRefs(t *testing.T) {
	yamlSpec := `schema: kb.journey-spec/v1
name: oauth-redirect-capture
scenarios:
  - id: s1
    name: Capture live OAuth state and cookie across 302 steps
    cases:
      - S-045.8
    steps:
      - id: start
        name: Start OAuth
        http:
          method: GET
          url: http://127.0.0.1:9999/api/auth/oauth/corp-sso/start
          followRedirects: false
          useAuth: false
        expect:
          status: 302
          noSecret: true
      - id: callback
        name: Callback OAuth
        http:
          method: GET
          url: "http://127.0.0.1:9999/api/auth/oauth/corp-sso/callback?state=${{ steps.start.out.redirectQuery.state }}"
          followRedirects: false
          useAuth: false
          headers:
            Cookie: "kb_auth_tx=${{ steps.start.out.cookies.kb_auth_tx }}"
        expect:
          status: 302
          noSecret: true
      - id: me
        name: Call /auth/me with captured cookieHeader
        http:
          method: GET
          url: http://127.0.0.1:9999/auth/me
          useAuth: false
          headers:
            Cookie: "${{ steps.callback.out.cookieHeader }}"
        expect:
          status: 200
          noSecret: true
`
	sp, steps, err := ParseAndValidateSpec("oauth-redirect.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	seq := &sequenceExecutor{
		outs: []map[string]any{
			{
				"status":        302,
				"location":      "https://idp.test/authorize?state=live-state-123",
				"cookies":       map[string]any{"kb_auth_tx": "tx-cookie-abc"},
				"cookieHeader":  "kb_auth_tx=tx-cookie-abc",
				"redirectQuery": map[string]any{"state": "live-state-123"},
			},
			{
				"status":        302,
				"location":      "/dashboard",
				"cookies":       map[string]any{"kb_access": "acc-xyz", "kb_csrf": "csrf-xyz"},
				"cookieHeader":  "kb_access=acc-xyz; kb_csrf=csrf-xyz",
				"redirectQuery": map[string]any{},
			},
			{
				"status": 200,
				"body":   `{"ok":true}`,
			},
		},
	}
	res, err := (&Executor{Primitives: seq, Steps: steps}).RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec pass, got report=%+v", res.Report)
	}
	if seq.inputs[0]["followRedirects"] != false {
		t.Fatalf("expected followRedirects=false forwarded, got %#v", seq.inputs[0]["followRedirects"])
	}
	if seq.inputs[1]["url"] != "http://127.0.0.1:9999/api/auth/oauth/corp-sso/callback?state=live-state-123" {
		t.Fatalf("unexpected interpolated callback url: %#v", seq.inputs[1]["url"])
	}
	hdr1, _ := seq.inputs[1]["headers"].(map[string]any)
	if hdr1["Cookie"] != "kb_auth_tx=tx-cookie-abc" {
		t.Fatalf("unexpected callback Cookie header: %#v", hdr1["Cookie"])
	}
	hdr2, _ := seq.inputs[2]["headers"].(map[string]any)
	if hdr2["Cookie"] != "kb_access=acc-xyz; kb_csrf=csrf-xyz" {
		t.Fatalf("unexpected /auth/me Cookie header: %#v", hdr2["Cookie"])
	}
}

func TestExecutorNoSecretStillFailsWhenBodyLeaksSecret(t *testing.T) {
	const rawSecret = "csec_body_leak_999999"
	yamlSpec := `schema: kb.journey-spec/v1
name: http-body-leak
scenarios:
  - id: s1
    name: Fail when body itself contains a secret
    cases:
      - S-045.8
    steps:
      - id: bad-http
        name: Leaky HTTP body
        http:
          method: GET
          url: http://127.0.0.1:9999/bad
        expect:
          status: 200
          noSecret: true
`
	sp, steps, err := ParseAndValidateSpec("body-leak.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	capExec := &captureExecutor{
		out: map[string]any{
			"status":       200,
			"body":         `{"clientSecret":"` + rawSecret + `"}`,
			"clientSecret": rawSecret,
		},
	}
	res, err := (&Executor{Primitives: capExec, Steps: steps}).RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if res.Passed {
		t.Fatal("expected expect.noSecret to fail when HTTP body contains a raw secret")
	}
}

func TestValuesEqualExactJSONNumber(t *testing.T) {
	if !valuesEqual(json.Number("77"), 77) {
		t.Fatal("expected json.Number(77) to equal int(77)")
	}
	if !valuesEqual(json.Number("9007199254740993"), int64(9007199254740993)) {
		t.Fatal("expected json.Number(9007199254740993) to equal int64(9007199254740993)")
	}
	if valuesEqual(json.Number("9007199254740993"), int64(9007199254740992)) {
		t.Fatal("expected json.Number(9007199254740993) not to equal rounded int64(9007199254740992)")
	}
	if valuesEqual(json.Number("9007199254740993"), float64(9007199254740992)) {
		t.Fatal("expected json.Number(9007199254740993) not to equal rounded float64(9007199254740992)")
	}
}
