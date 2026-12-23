package workflows

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestWorkflowCLISuiteExecutionAndValidation(t *testing.T) {
	dir := t.TempDir()
	cliScript := filepath.Join(dir, "mock-kb.sh")
	script := `#!/bin/sh
set -eu
case "$*" in
  "workflow run --workflow-id=hello --json")
    echo '{"ok":true,"data":{"runId":"run-hello-1","status":"queued"}}'
    ;;
  "workflow run --workflow-id=journey-hello --json")
    echo '{"ok":true,"data":{"runId":"run-success-1","status":"queued"}}'
    ;;
  "workflow run --workflow-id=journey-hello --input={\"message\":\"hello\"} --json")
    echo '{"ok":true,"data":{"runId":"run-input-1","status":"queued"}}'
    ;;
  "workflow runs view run-input-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-input-1","name":"journey-hello","status":"success","inputs":{"message":"hello"},"jobs":[{"steps":[{"status":"success","output":"hello"}]}]}}'
    ;;
  "workflow runs logs run-input-1 --json")
    echo '{"ok":true,"data":{"logs":[{"level":"info","message":"hello","timestamp":"2026-01-01T00:00:00Z"}]}}'
    ;;
  "config get --scope platform platform.adapters.storage --json")
    echo '{"ok":true,"data":{"value":"@kb-labs/adapters-fs"}}'
    ;;
  "config get --scope platform platform.adapterOptions.storage --json")
    echo '{"ok":true,"data":{"value":{}}}'
    ;;
  "workflow runs list --limit=100 --json")
    echo '{"ok":true,"data":[{"id":"run-hello-1","status":"success"}]}'
    ;;
  "workflow run --workflow-id=journey-fails --json")
    echo '{"ok":true,"data":{"runId":"run-fail-1","status":"queued"}}'
    ;;
  "workflow run --workflow-id=journey-command-fails --json")
    echo '{"ok":true,"data":{"runId":"run-cmd-1","status":"queued"}}'
    ;;
  "workflow run --workflow-id=journey-signal-fails --json")
    echo '{"ok":true,"data":{"runId":"run-sig-1","status":"queued"}}'
    ;;
  "workflow runs view run-hello-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-hello-1","name":"hello","status":"success","jobs":[{"steps":[{"status":"success","output":"hello-workflow","outputs":{}}]}]}}'
    ;;
  "workflow runs list --workflow=hello --json")
    echo '{"ok":true,"data":[{"id":"run-hello-1","name":"hello","workflowId":"hello","status":"success"}]}'
    ;;
  "workflow runs view run-success-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-success-1","name":"journey-hello","status":"success","jobs":[{"steps":[{"status":"success","output":"hello"}]}]}}'
    ;;
  "workflow runs logs run-success-1 --json")
    echo '{"ok":true,"data":{"logs":[{"level":"info","message":"hello from step","timestamp":"2026-01-01T00:00:00Z"}]}}'
    ;;
  "workflow runs view run-fail-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-fail-1","name":"journey-fails","status":"failed","jobs":[{"steps":[{"name":"Deliberate failure","spec":{"id":"deliberate-failure"},"status":"failed","error":{"code":"WORKFLOW_SHELL_COMMAND_FAILED","message":"Command exited with exit code 23","hint":"Check command output.","details":{"exitCode":"23"}}}]}]}}'
    ;;
  "workflow runs logs run-fail-1 --json")
    echo '{"ok":true,"data":{"logs":[{"level":"error","message":"journey-failure-diagnostic","timestamp":"2026-01-01T00:00:00Z"}]}}'
    ;;
  "workflow runs view run-cmd-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-cmd-1","name":"journey-command-fails","status":"failed","jobs":[{"steps":[{"spec":{"id":"command-failure"},"status":"failed","error":{"code":"KB_RUNTIME_COMMAND_FAILED","hint":"Inspect the journey command output.","diagnostics":[{"code":"JOURNEY_COMMAND_FAILED","severity":"error","path":"report.txt","message":"A reported check failed."}]},"outputs":{"stdout":"partial workflow report","stderr":"workflow failure details","exitCode":23}}]}]}}'
    ;;
  "logs query --plugin-id @kb-labs/journey-workflow-command --run-id run-cmd-1 --level error --json")
    echo '{"ok":true,"data":{"data":{"logs":[{"pluginId":"@kb-labs/journey-workflow-command","runId":"run-cmd-1","level":"error","executionId":"exec-step-1"}]}}}'
    ;;
  "workflow runs view run-sig-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-sig-1","name":"journey-signal-fails","status":"failed","jobs":[{"steps":[{"spec":{"id":"signal-termination"},"status":"failed","error":{"code":"WORKFLOW_SHELL_PROCESS_TERMINATED","message":"Process terminated by SIGKILL","hint":"Inspect signal termination.","details":{"signal":"SIGKILL"}},"outputs":{}}]}]}}'
    ;;
  *)
    echo "unexpected args: $*" >&2
    exit 1
    ;;
esac
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	suite := NewWorkflowCLISuite(Config{
		CLIBin:          cliScript,
		ProjectDir:      dir,
		PollInterval:    5 * time.Millisecond,
		HelloTimeout:    2 * time.Second,
		TerminalTimeout: 2 * time.Second,
	})
	if got := len(suite.Steps()); got != 13 {
		t.Fatalf("expected 13 workflow steps, got %d", got)
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}

func TestWorkflowAssertionRejections(t *testing.T) {
	if err := assertFailingLogs("journey-failure-diagnostic\ngoroutine 1 [running]:"); err == nil {
		t.Fatal("expected stack trace marker in logs to fail")
	}
	if err := assertHelloRunListed([]any{map[string]any{"id": "r1", "name": "hello", "status": "success"}}, "r1"); err == nil || !strings.Contains(err.Error(), "workflowId") {
		t.Fatalf("expected missing workflowId error, got %v", err)
	}
	sigWithExit := map[string]any{
		"status": "failed",
		"jobs": []any{map[string]any{
			"steps": []any{map[string]any{
				"spec":   map[string]any{"id": "signal-termination"},
				"status": "failed",
				"error": map[string]any{
					"code":    "WORKFLOW_SHELL_PROCESS_TERMINATED",
					"message": "killed by SIGKILL",
					"hint":    "check memory",
					"details": map[string]any{"signal": "SIGKILL", "exitCode": 0},
				},
			}},
		}},
	}
	if err := assertSignalTerminatedDetail(sigWithExit); err == nil {
		t.Fatal("expected signal failure with exitCode to be rejected")
	}
}

func TestWorkflowNormalizeConfigPrefersInjectedEnv(t *testing.T) {
	t.Setenv("KB_JOURNEY_CLI_PATH", "/proc/kb")
	t.Setenv("KB_JOURNEY_PROJECT_DIR", "/proc/proj")
	t.Setenv("KB_JOURNEY_HELLO_RUN_ID", "proc-hello")
	cfg := normalizeConfig(Config{
		Env: map[string]string{
			"KB_JOURNEY_CLI_PATH":     "/injected/kb",
			"KB_JOURNEY_PROJECT_DIR":  "/injected/proj",
			"KB_JOURNEY_HELLO_RUN_ID": "injected-hello",
		},
	})
	if cfg.CLIBin != "/injected/kb" || cfg.ProjectDir != "/injected/proj" || cfg.HelloRunID != "injected-hello" {
		t.Fatalf("expected injected env to take precedence, got CLIBin=%q ProjectDir=%q HelloRunID=%q", cfg.CLIBin, cfg.ProjectDir, cfg.HelloRunID)
	}
}
