package workflows

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestWorkflowResilienceSuiteExecution(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	cliScript := filepath.Join(dirA, "mock-kb.sh")
	script := `#!/bin/sh
set -eu
case "$*" in
  *"unsupported-action"*)
    echo '{"ok":false,"error":{"code":"KB_ACTIVITY_INVALID_ACTION"}}' >&2
    exit 1
    ;;
  "project remove "*" --yes --json"|"project add "*" --json")
    echo '{"ok":true,"data":{"ok":true}}'
    ;;
  "workflow run --workflow-id=journey-hello --json")
    if [ -f "` + filepath.Join(dirA, ".disabled") + `" ]; then
      echo '{"ok":false,"error":{"code":"KB_PROJECT_UNKNOWN"}}' >&2
      exit 1
    fi
    echo '{"ok":true,"data":{"runId":"run-live-1","status":"queued"}}'
    ;;
  "workflow runs list --json"|"workflow runs list --limit=100 --json")
    if [ "$(cd "$(pwd)" && pwd -P)" = "$(cd "` + dirB + `" && pwd -P)" ]; then
      echo '{"ok":true,"data":[{"id":"run-proj-b-1","status":"success"}]}'
    else
      echo '{"ok":true,"data":[{"id":"run-proj-a-1","status":"success"}]}'
    fi
    ;;
  "logs query --json"|"logs query --level warn --limit 100 --json")
    echo '{"ok":true,"data":{"data":{"logs":[{"msg":"Preserved workflow worktree for recovery","workspaceId":"ws-1","status":"preserved","path":"/tmp/preserved-ws","reason":"dirty"}]}}}'
    ;;
  "project list --json")
    echo '{"ok":true,"data":{"projects":[{"id":"proj-a","path":"/tmp/proj-a"},{"id":"proj-b","path":"/tmp/proj-b"}],"total":2}}'
    ;;
  "workflow runs view legacy-queued-run --json=all")
    echo '{"ok":true,"data":{"id":"legacy-queued-run","name":"legacy","status":"queued","inputs":{},"jobs":[]}}'
    ;;
  "workflow runs view run-live-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-live-1","activityId":"act-live-1","name":"journey-hello","status":"running","jobs":[]}}'
    ;;
  "activity read --input"*)
    echo '{"ok":true,"data":{"record":{"id":"act-live-1","status":"running"}}}'
    ;;
  "activity control-pull --input"*)
    echo '{"ok":true,"data":{"commands":[]}}'
    ;;
  "logs query --level error --json")
    echo '{"ok":true,"data":{"data":{"logs":[{"code":"KB_PROJECT_RUNTIME_IDENTITY_MISMATCH"}]}}}'
    ;;
  *)
    echo "unexpected args: $*" >&2
    exit 1
    ;;
esac
`
	// Wrap project disable/enable state cleanly.
	wrapper := `#!/bin/sh
set -eu
case "$*" in
  "project remove "*" --yes --json") touch "` + filepath.Join(dirA, ".disabled") + `"; echo '{"ok":true,"data":{"project":{"id":"proj-a"}}}'; exit 0 ;;
  "project add "*" --json") rm -f "` + filepath.Join(dirA, ".disabled") + `"; echo '{"ok":true,"data":{"project":{"id":"proj-a"}}}'; exit 0 ;;
esac
exec "` + cliScript + `" "$@"
`
	wrapperPath := filepath.Join(dirA, "mock-kb-wrap.sh")
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(wrapperPath, []byte(wrapper), 0o700); err != nil {
		t.Fatal(err)
	}

	suite := NewWorkflowResilienceSuite(Config{
		CLIBin:          wrapperPath,
		ProjectDir:      dirA,
		ProjectBDir:     dirB,
		PollInterval:    5 * time.Millisecond,
		TerminalTimeout: 2 * time.Second,
	})
	if got := len(suite.Steps()); got != 9 {
		t.Fatalf("expected 9 workflow resilience steps, got %d", got)
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}

func TestAssertNoIdentityMismatchStackTrace(t *testing.T) {
	// Unrelated Fastify/host error stack trace must not trip the identity mismatch check.
	unrelated := []any{
		map[string]any{"code": "KB_RUNTIME_UNEXPECTED", "correlationId": "corr-other", "msg": "Error: boom at Object.handler (/app/server.js:12:3)"},
		map[string]any{"code": "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH", "correlationId": "corr-mm", "msg": "identity mismatch"},
	}
	if err := assertNoIdentityMismatchStackTrace(unrelated); err != nil {
		t.Fatalf("unexpected failure for unrelated stack trace: %v", err)
	}
	// Stack trace sharing the identity-mismatch correlation ID must fail.
	correlated := []any{
		map[string]any{"code": "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH", "correlationId": "corr-mm", "msg": "identity mismatch"},
		map[string]any{"code": "KB_RUNTIME_UNEXPECTED", "correlationId": "corr-mm", "msg": "at Object.verify (/app/auth.js:5:1)"},
	}
	if err := assertNoIdentityMismatchStackTrace(correlated); err == nil {
		t.Fatal("expected correlated stack trace to fail")
	}
}
