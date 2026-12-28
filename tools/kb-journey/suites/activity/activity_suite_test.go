package activity

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestActivitySuiteExecution(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()
	stateDir := t.TempDir()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"act-root-1"}]}}`))
	}))
	defer srv.Close()

	cliScript := filepath.Join(t.TempDir(), "mock-kb.sh")
	script := `#!/bin/sh
set -eu
STATE="` + stateDir + `"
case "$1 $2" in
  "activity create")
    case "$4" in
      *'"source":"release"'*) ;;
      *) echo '{"ok":false,"error":{"code":"KB_ACTIVITY_INVALID_INPUT","message":"missing source"}}' >&2; exit 1 ;;
    esac
    case "$4" in
      *'"parentId"'*) echo '{"ok":true,"data":{"id":"act-child-1"}}' ;;
      *) echo '{"ok":true,"data":{"id":"act-root-1"}}' ;;
    esac
    ;;
  "activity read")
    if [ "$(pwd)" = "` + dirB + `" ]; then
      echo '{"ok":false,"error":{"code":"KB_ACTIVITY_NOT_FOUND"}}' >&2
      exit 1
    fi
    echo '{"ok":true,"data":{"record":{"id":"act-root-1"}}}'
    ;;
  "activity update")
    case "$4" in
      *'"unauthorized-source"'*)
        echo '{"ok":false,"error":{"code":"KB_ACTIVITY_FORBIDDEN"}}' >&2
        exit 1
        ;;
      *)
        echo '{"ok":true,"data":{"id":"act-child-1","status":"completed"}}'
        ;;
    esac
    ;;
  "activity control")
    echo '{"ok":true,"data":{"id":"rcpt-retry-1"}}'
    ;;
  "activity changes")
    case "$4" in
      *'"expired-cursor"'*)
        echo '{"ok":false,"error":{"code":"KB_ACTIVITY_CURSOR_EXPIRED"}}' >&2
        exit 1
        ;;
      *)
        echo '{"ok":true,"data":{"cursor":"cur-1","items":[]}}'
        ;;
    esac
    ;;
  "activity interaction-answer")
    case "$4" in
      *'"int-empty"'*)
        case "$4" in
          *'"text":""'*) echo '{"ok":false,"error":{"code":"KB_VALIDATION_FAILED","hint":"Provide non-empty text."}}' >&2; exit 1 ;;
          *) echo '{"ok":true,"data":{"answered":true}}' ;;
        esac
        ;;
      *'"int-human-only"'*)
        echo '{"ok":false,"error":{"code":"KB_AUTH_FORBIDDEN"}}' >&2
        exit 1
        ;;
      *'"int-race-1"'*)
        case "$4" in
          *'"reject"'*) echo '{"ok":false,"error":{"code":"KB_ACTIVITY_ALREADY_RESOLVED"}}' >&2; exit 1 ;;
          *) echo '{"ok":true,"data":{"answered":true}}' ;;
        esac
        ;;
      *)
        echo '{"ok":true,"data":{"answered":true}}'
        ;;
    esac
    ;;
  "activity-fixture publish")
    echo '{"ok":true,"data":{"id":"act-plugin-1"}}'
    ;;
  "activity-fixture ask")
    echo '{"ok":true,"data":{"interactionId":"int-plugin-1"}}'
    ;;
  "activity-fixture read-only"|"activity-fixture scope-own"|"activity-fixture scope-granted")
    echo '{"ok":true,"data":{"ok":true}}'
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

	suite := NewActivitySuite(Config{
		CLIBin:      cliScript,
		BaseURL:     srv.URL,
		ProjectID:   "project-a",
		ProjectDir:  dirA,
		ProjectBDir: dirB,
		ProjectBId:  "project-b",
		HTTPClient:  srv.Client(),
	})
	if len(suite.Steps()) != 24 {
		t.Fatalf("expected 24 activity steps, got %d", len(suite.Steps()))
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}

func TestActivitySuiteRunCLIForwardsCfgEnv(t *testing.T) {
	dir := t.TempDir()
	cliScript := filepath.Join(dir, "env-kb.sh")
	script := `#!/bin/sh
printf '{"ok":true,"data":{"gateway":"%s","home":"%s"}}\n' "${KB_GATEWAY_URL:-}" "${KB_HOME:-}"
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := normalizeConfig(Config{
		CLIBin: cliScript,
		Env: map[string]string{
			"KB_GATEWAY_URL": "http://127.0.0.1:45678",
			"KB_HOME":        "/tmp/isolated-kb-home",
		},
	})
	res, err := runCLI(&cases.Context{Ctx: context.Background()}, cfg, dir, "activity", "changes", "--json")
	if err != nil {
		t.Fatalf("runCLI error: %v", err)
	}
	data, err := requireSuccessData(res, "env-kb")
	if err != nil {
		t.Fatalf("requireSuccessData error: %v", err)
	}
	if data["gateway"] != "http://127.0.0.1:45678" || data["home"] != "/tmp/isolated-kb-home" {
		t.Fatalf("runCLI did not forward cfg.Env: %+v", data)
	}
}
