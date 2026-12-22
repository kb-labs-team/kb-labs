package spec_test

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/primitives"
	"github.com/kb-labs/kb-journey/internal/spec"
)

type directPTYExecutor struct {
	state *primitives.State
}

func (d *directPTYExecutor) SetPTYArtifactDir(dir string) {
	d.state.PTYArtifactDir = dir
}

func (d *directPTYExecutor) Execute(ctx context.Context, primitive string, input map[string]any, _ *spec.AuthSpec) (map[string]any, error) {
	res, err := primitives.Dispatch(ctx, primitive, input, d.state)
	if res == nil {
		return nil, err
	}
	if m, ok := res.(map[string]any); ok {
		return m, err
	}
	return map[string]any{"result": res}, err
}

func TestValidatePTYActionsStrict(t *testing.T) {
	validYAML := `schema: kb.journey-spec/v1
name: valid-pty-actions
scenarios:
  - id: full-pty
    name: Exercise all declarative PTY actions
    cases: [S-040.1]
    steps:
      - id: s1
        name: Start target binary
        pty:
          sessionId: main
          action: start
          command: kb-create
          args: ["install", "--platform-root", "root"]
          rows: 40
          cols: 120
      - id: s2
        name: Wait for prompt
        pty:
          sessionId: main
          action: wait-for
          pattern: "Password:"
          timeoutMs: 5000
      - id: s3
        name: Type secret from env var name only
        pty:
          sessionId: main
          action: type-secret
          secretEnv: KB_TEST_SECRET
          timeoutMs: 5000
      - id: s4
        name: Press Enter
        pty:
          sessionId: main
          action: press
          key: Enter
      - id: s5
        name: Press CtrlC
        pty:
          sessionId: main
          action: press
          key: CtrlC
      - id: s6
        name: Send public line
        pty:
          sessionId: main
          action: send-line
          text: ""
      - id: s7
        name: Wait for exit
        pty:
          sessionId: main
          action: wait
          timeoutMs: 5000
        expect:
          exitCode: 0
      - id: s8
        name: Assert no secret leaked
        pty:
          sessionId: main
          action: assert-no-secret
      - id: s9
        name: Close session
        pty:
          sessionId: main
          action: close
`
	if _, _, err := spec.ParseAndValidateSpec("valid.journey.yaml", []byte(validYAML), "", nil); err != nil {
		t.Fatalf("expected valid PTY spec, got: %v", err)
	}

	invalidCases := []struct {
		name    string
		ptyYAML string
		wantErr string
	}{
		{
			name:    "start rejects raw shell binary before interpolation",
			ptyYAML: "{action: start, command: /bin/bash, args: ['-c', 'echo hi']}",
			wantErr: "raw shell invocation",
		},
		{
			name:    "type-secret rejects inline text",
			ptyYAML: "{action: type-secret, text: 'hunter2', secretEnv: MY_SECRET}",
			wantErr: "not allowed for pty action \"type-secret\"",
		},
		{
			name:    "type-secret requires secretEnv",
			ptyYAML: "{action: type-secret}",
			wantErr: "requires secretEnv",
		},
		{
			name:    "type-secret rejects invalid env var name",
			ptyYAML: "{action: type-secret, secretEnv: 'not-valid-env'}",
			wantErr: "invalid secretEnv",
		},
		{
			name:    "press rejects invalid key",
			ptyYAML: "{action: press, key: CtrlD}",
			wantErr: "unsupported pty key",
		},
		{
			name:    "close rejects extra fields",
			ptyYAML: "{action: close, timeoutMs: 1000}",
			wantErr: "not allowed for pty action \"close\"",
		},
		{
			name:    "assert-no-secret rejects extra fields",
			ptyYAML: "{action: assert-no-secret, pattern: 'foo'}",
			wantErr: "not allowed for pty action \"assert-no-secret\"",
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			doc := "schema: kb.journey-spec/v1\nname: bad\nscenarios:\n  - id: s\n    name: s\n    cases: [S-040.1]\n    steps:\n      - name: bad\n        pty: " + tc.ptyYAML + "\n"
			_, _, err := spec.ParseAndValidateSpec("bad.journey.yaml", []byte(doc), "", nil)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got %v", tc.wantErr, err)
			}
		})
	}
}

func TestExecutorRejectsShellInPTYAfterInterpolation(t *testing.T) {
	doc := `schema: kb.journey-spec/v1
name: pty-interp-shell
vars:
  bin: /bin/sh
scenarios:
  - id: s
    name: interpolated shell rejected
    cases: [S-040.1]
    steps:
      - name: launch
        pty:
          action: start
          command: "${{ vars.bin }}"
`
	sp, loaded, err := spec.ParseAndValidateSpec("interp.journey.yaml", []byte(doc), "", nil)
	if err != nil {
		t.Fatalf("expected static parse to defer interpolated command, got: %v", err)
	}
	state := &primitives.State{WorkspaceRoot: t.TempDir()}
	defer func() { _ = state.Close() }()
	exec := &spec.Executor{
		Primitives: &directPTYExecutor{state: state},
		Steps:      loaded,
		RunConfig:  cases.RunConfig{RunID: "pty-interp-shell", Mode: "local", ReportDir: t.TempDir()},
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec unexpected error: %v", err)
	}
	if res.Passed {
		t.Fatal("expected scenario to fail on interpolated shell binary in pty.start")
	}
	if len(res.Report.Steps) == 0 || !strings.Contains(res.Report.Steps[0].Message, "raw shell invocation") {
		t.Fatalf("expected raw shell rejection message, got %+v", res.Report.Steps)
	}
}

func TestExecutorPTYSidecarsAndSecretEnvSafety(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skipf("real PTY unsupported on %s", runtime.GOOS)
	}
	f, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("sandbox blocks /dev/ptmx: %v", err)
	}
	_ = f.Close()

	work := t.TempDir()
	helper := filepath.Join(work, "ask-secret")
	script := `#!/bin/sh
printf 'TOKEN> '
stty -echo
read val
stty echo
printf '\nOK len=%s\n' "${#val}"
exit "${EXIT_CODE:-0}"
`
	if err := os.WriteFile(helper, []byte(script), 0o755); err != nil {
		t.Fatalf("write helper: %v", err)
	}

	const secretVal = "journey-super-secret-env-918273"
	reportDir := filepath.Join(work, "report")
	specDir := filepath.Join(reportDir, "pty-spec")

	doc := `schema: kb.journey-spec/v1
name: pty-secret-sidecar
scenarios:
  - id: secret-flow
    name: Secret resolved inside primitive and sidecars verified
    cases: [S-040.2]
    steps:
      - id: start
        name: Start helper
        pty:
          sessionId: s1
          action: start
          command: "` + helper + `"
      - id: prompt
        name: Wait for prompt
        pty:
          sessionId: s1
          action: wait-for
          pattern: "TOKEN>"
          timeoutMs: 5000
      - id: type
        name: Type secret from env
        pty:
          sessionId: s1
          action: type-secret
          secretEnv: KB_JOURNEY_PTY_TEST_SECRET
          timeoutMs: 5000
      - id: enter
        name: Submit secret
        pty:
          sessionId: s1
          action: press
          key: Enter
      - id: ok
        name: Wait for confirmation
        pty:
          sessionId: s1
          action: wait-for
          pattern: "OK len=31"
          timeoutMs: 5000
      - id: wait
        name: Wait for exit 0 and restored tty
        pty:
          sessionId: s1
          action: wait
          timeoutMs: 5000
        expect:
          exitCode: 0
          equals:
            ttyRestored: true
      - id: clean
        name: Verify no secret leaked on raw stream
        pty:
          sessionId: s1
          action: assert-no-secret
      - id: close
        name: Close session
        pty:
          sessionId: s1
          action: close
`
	sp, loaded, err := spec.ParseAndValidateSpec("pty-secret.journey.yaml", []byte(doc), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	state := &primitives.State{
		WorkspaceRoot: work,
		Env: map[string]string{
			"KB_JOURNEY_PTY_TEST_SECRET": secretVal,
		},
	}
	defer func() { _ = state.Close() }()

	exec := &spec.Executor{
		Primitives: &directPTYExecutor{state: state},
		Steps:      loaded,
		RunConfig: cases.RunConfig{
			RunID:     "pty-sidecar-1",
			Mode:      "local",
			ReportDir: specDir,
			Env:       state.Env,
		},
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		t.Fatalf("RunSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected pass, got report=%+v", res.Report)
	}
	if err := cases.WriteCaseRunJSON(filepath.Join(specDir, "case-run.json"), res.CaseRun, specDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	if _, err := cases.VerifyShardEvidence(reportDir); err != nil {
		t.Fatalf("VerifyShardEvidence failed: %v", err)
	}

	// Ensure raw secret never hit any evidence artifact (case-run, logs, snapshots, cast).
	var sidecarPaths []string
	if err := filepath.WalkDir(specDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if strings.Contains(string(data), secretVal) {
			t.Errorf("evidence file %s leaked raw secret value", path)
		}
		if strings.HasSuffix(path, ".txt") || strings.HasSuffix(path, ".cast") {
			sidecarPaths = append(sidecarPaths, path)
		}
		return nil
	}); err != nil {
		t.Fatalf("walk report dir: %v", err)
	}
	if len(sidecarPaths) < 2 {
		t.Fatalf("expected snapshot and cast sidecars, got %v", sidecarPaths)
	}

	// Tampering with a sidecar referenced in the step log manifest must fail closed.
	logFull := filepath.Join(specDir, filepath.FromSlash(res.CaseRun.Claims[0].LogRef))
	logData, err := os.ReadFile(logFull)
	if err != nil {
		t.Fatalf("read step log: %v", err)
	}
	if !strings.Contains(string(logData), `"pty-snapshot"`) || !strings.Contains(string(logData), `"pty-cast"`) {
		t.Fatalf("expected step log manifest to list pty-snapshot and pty-cast sidecars, got:\n%s", string(logData))
	}
	if err := os.WriteFile(sidecarPaths[0], []byte("tampered"), 0o600); err != nil {
		t.Fatalf("tamper sidecar: %v", err)
	}
	if _, err := cases.VerifyShardEvidence(reportDir); err == nil || !strings.Contains(err.Error(), "Digest mismatch") {
		t.Fatalf("expected VerifyShardEvidence digest mismatch after tampering sidecar, got %v", err)
	}
}
