package workflows

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestWorkflowActivitySuiteExecution(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(filepath.Join(dir, ".kb"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o750); err != nil {
		t.Fatal(err)
	}

	cliScript := filepath.Join(dir, "mock-kb.sh")
	script := `#!/bin/sh
set -eu
STATE="` + stateDir + `"
KB_DIR="` + filepath.Join(dir, ".kb") + `"
case "$1 $2 ${3:-}" in
  "workflow run --workflow-id=journey-controls")
    count=$(cat "$STATE/count" 2>/dev/null || echo 0)
    count=$((count + 1))
    echo "$count" > "$STATE/count"
    if [ "$count" -eq 1 ]; then
      echo "running" > "$STATE/r1"
      echo '{"ok":true,"data":{"runId":"run-ctrl-1","status":"running"}}'
    elif [ "$count" -eq 2 ]; then
      echo "running" > "$STATE/r2"
      echo '{"ok":true,"data":{"runId":"run-ctrl-2","status":"running"}}'
    else
      echo "waiting_approval" > "$STATE/r3"
      echo '{"ok":true,"data":{"runId":"run-ctrl-3","status":"waiting_approval"}}'
    fi
    ;;
  "workflow run --workflow-id=journey-control-failure")
    echo '{"ok":true,"data":{"runId":"run-fail-orig","status":"failed"}}'
    ;;
  "workflow runs view")
    run_id="$4"
    case "$run_id" in
      run-ctrl-1)
        st=$(cat "$STATE/r1")
        if [ "$st" = "running" ]; then
          echo '{"ok":true,"data":{"id":"run-ctrl-1","activityId":"act-1","status":"running","jobs":[{"steps":[{"status":"running"}]}]}}'
        elif [ "$st" = "paused" ]; then
          echo "first" > "$KB_DIR/workflow-control-first"
          echo '{"ok":true,"data":{"id":"run-ctrl-1","activityId":"act-1","status":"running","activityControlState":"paused","jobs":[{"steps":[{"status":"paused"}]}]}}'
        elif [ "$st" = "waiting_approval" ]; then
          echo '{"ok":true,"data":{"id":"run-ctrl-1","activityId":"act-1","status":"waiting_approval","jobs":[{"steps":[{"status":"waiting_approval","approvalInteractionId":"int-1"}]}]}}'
        else
          echo '{"ok":true,"data":{"id":"run-ctrl-1","name":"journey-controls","activityId":"act-1","status":"success","jobs":[{"steps":[{"status":"success"}]}]}}'
        fi
        ;;
      run-ctrl-2)
        st=$(cat "$STATE/r2")
        if [ "$st" = "cancelled" ]; then
          echo '{"ok":true,"data":{"id":"run-ctrl-2","activityId":"act-2","status":"cancelled","jobs":[{"steps":[{"status":"cancelled"}]}]}}'
        else
          echo '{"ok":true,"data":{"id":"run-ctrl-2","activityId":"act-2","status":"running","jobs":[{"steps":[{"status":"running"}]}]}}'
        fi
        ;;
      run-ctrl-3)
        st=$(cat "$STATE/r3")
        if [ "$st" = "cancelled" ]; then
          echo '{"ok":true,"data":{"id":"run-ctrl-3","activityId":"act-3","status":"cancelled","jobs":[{"steps":[{"status":"cancelled"}]}]}}'
        else
          echo '{"ok":true,"data":{"id":"run-ctrl-3","activityId":"act-3","status":"waiting_approval","jobs":[{"steps":[{"status":"waiting_approval","approvalInteractionId":"int-3"}]}]}}'
        fi
        ;;
      run-fail-orig)
        echo '{"ok":true,"data":{"id":"run-fail-orig","activityId":"act-fail","status":"failed","jobs":[{"steps":[{"status":"failed"}]}]}}'
        ;;
      run-retry-1)
        echo '{"ok":true,"data":{"id":"run-retry-1","name":"journey-control-failure","activityId":"act-retry-1","status":"success","jobs":[{"steps":[{"status":"success"}]}]}}'
        ;;
    esac
    ;;
  "workflow runs approve")
    echo "success" > "$STATE/r1"
    echo '{"ok":true,"data":{"approved":true}}'
    ;;
  "activity control --input")
    payload="$4"
    case "$payload" in
      *'"action":"pause"'*) echo "paused" > "$STATE/r1"; echo '{"ok":true,"data":{"id":"rcpt-pause"}}' ;;
      *'"action":"resume"'*) echo "waiting_approval" > "$STATE/r1"; echo '{"ok":true,"data":{"id":"rcpt-resume"}}' ;;
      *'"action":"cancel"'*'"act-2"'*) echo "cancelled" > "$STATE/r2"; echo '{"ok":true,"data":{"id":"rcpt-cancel-2"}}' ;;
      *'"action":"cancel"'*'"act-3"'*) echo "cancelled" > "$STATE/r3"; echo '{"ok":true,"data":{"id":"rcpt-cancel-3"}}' ;;
      *'"action":"retry"'*) echo '{"ok":true,"data":{"id":"rcpt-retry"}}' ;;
    esac
    ;;
  "activity control-pull --input")
    payload="$4"
    id=$(node -e 'console.log(JSON.parse(process.argv[1]).id || "")' "$payload")
    echo "{\"ok\":true,\"data\":{\"records\":[{\"id\":\"$id\",\"status\":\"applied\",\"attemptId\":\"act-retry-1\"}]}}"
    ;;
  "activity read --input")
    echo '{"ok":true,"data":{"record":{"id":"act-fail","version":2}}}'
    ;;
  "activity children --input")
    echo '{"ok":true,"data":{"records":[{"id":"act-retry-1","references":[{"entityRef":{"kind":"workflow-run","id":"run-retry-1"}}]}]}}'
    ;;
  "activity interaction-answer --input")
    echo '{"ok":false,"error":{"code":"KB_ACTIVITY_CANCELLED"}}' >&2
    exit 1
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

	suite := NewWorkflowActivitySuite(Config{
		CLIBin:          cliScript,
		ProjectDir:      dir,
		PollInterval:    5 * time.Millisecond,
		TerminalTimeout: 2 * time.Second,
	})
	if len(suite.Steps()) != 3 {
		t.Fatalf("expected 3 workflow activity steps, got %d", len(suite.Steps()))
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}
