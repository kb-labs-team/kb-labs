package installer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestP0CoreSuiteExecution(t *testing.T) {
	dir := t.TempDir()
	platformRoot := t.TempDir()
	updatedIndex := filepath.Join(dir, "updated-index.json")
	if err := os.WriteFile(updatedIndex, []byte(`{"schema":"kb.release-index/v1"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/auth/tokens" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"KB_AUTH_FORBIDDEN"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true,"user":"local-admin"}`))
	}))
	defer srv.Close()

	kbScript := filepath.Join(dir, "mock-kb.sh")
	if err := os.WriteFile(kbScript, []byte(`#!/bin/sh
set -eu
case "$*" in
  "--help")
    echo "Commands: commit, marketplace, workflow, project"
    ;;
  "marketplace install nonexistent-entity-invalid-pkg --json")
    echo '{"ok":false,"error":{"code":"KB_INVALID_ENTITY"}}' >&2
    exit 1
    ;;
  "marketplace install @kb-labs/commit --json")
    mkdir -p .kb
    echo '{"packages":{"@kb-labs/commit":{"version":"1.0.0","integrity":"sha256-abc"}}}' > .kb/marketplace.lock
    echo '{"ok":true,"data":{"installed":"@kb-labs/commit"}}'
    ;;
  "config get --scope platform platform.adapters.storage --json")
    echo '{"ok":true,"data":{"value":"@kb-labs/adapters-fs"}}'
    ;;
  "adapter list --json")
    echo '{"ok":true,"data":[{"id":"storage","provider":"@kb-labs/adapters-fs"}]}'
    ;;
  "workflow run --workflow-id=e2e-hello --json")
    echo '{"ok":true,"data":{"runId":"run-e2e-hello-1","status":"queued"}}'
    ;;
  "workflow runs view run-e2e-hello-1 --json=all")
    echo '{"ok":true,"data":{"id":"run-e2e-hello-1","status":"success"}}'
    ;;
  "project add "*)
    echo '{"ok":true,"data":{"id":"proj-s187-1"}}'
    ;;
  "project show --json")
    echo '{"ok":true,"data":{"id":"proj-s187-1"}}'
    ;;
  "project list --json")
    echo '{"ok":true,"data":[{"id":"proj-s187-1"}]}'
    ;;
  *)
    echo '{"ok":true,"data":[{"id":"default"}]}'
    ;;
esac
`), 0o700); err != nil {
		t.Fatal(err)
	}

	kbCreateScript := filepath.Join(dir, "mock-kb-create.sh")
	if err := os.WriteFile(kbCreateScript, []byte(`#!/bin/sh
set -eu
case "$*" in
  *"missing-index.json"*|*"tampered-release-index.json"*)
    echo '{"ok":false,"error":{"code":"KB_INDEX_INVALID"}}' >&2
    exit 1
    ;;
  *"rollback"*"nonexistent-journey-snapshot"*)
    echo '{"ok":false,"error":{"code":"KB_SNAPSHOT_NOT_FOUND"}}' >&2
    exit 1
    ;;
  *"update --plan"*)
    echo '{"ok":true,"data":{"actions":["update-core"]}}'
    ;;
  *"plan"*"--json"*)
    root=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--platform-root" ]; then root="$arg"; fi
      prev="$arg"
    done
    if [ -n "$root" ]; then
      printf '{"ok":true,"data":{"platformRoot":"%s"}}\n' "$root"
    elif [ -n "${KB_PLATFORM_ROOT:-}" ]; then
      printf '{"ok":true,"data":{"platformRoot":"%s"}}\n' "$KB_PLATFORM_ROOT"
    else
      echo '{"ok":true,"data":{"platformRoot":"/default/kb-labs"}}'
    fi
    ;;
  *)
    echo '{"ok":true,"data":{"status":"healthy"}}'
    ;;
esac
`), 0o700); err != nil {
		t.Fatal(err)
	}

	suite := NewP0CoreSuite(P0CoreConfig{
		KBCreateBin:      kbCreateScript,
		CLIBin:           kbScript,
		PlatformRoot:     platformRoot,
		ProjectDir:       dir,
		BaseURL:          srv.URL,
		UpdatedIndexPath: updatedIndex,
		APIToken:         "kbl_pat_test_token",
		HTTPClient:       srv.Client(),
	})
	if got := len(suite.Steps()); got != 13 {
		t.Fatalf("expected 13 installer p0 core steps, got %d", got)
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass, steps=%+v", res.Report.Steps)
	}
}

func TestP0CoreRunCLIForwardsCfgEnv(t *testing.T) {
	dir := t.TempDir()
	cliScript := filepath.Join(dir, "env-kb.sh")
	script := `#!/bin/sh
printf '%s|%s|%s' "${KB_GATEWAY_URL:-}" "${KB_HOME:-}" "${KB_EXTRA:-}"
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := normalizeP0CoreConfig(P0CoreConfig{
		CLIBin: cliScript,
		Env: map[string]string{
			"KB_GATEWAY_URL": "http://127.0.0.1:45679",
			"KB_HOME":        "/tmp/p0-isolated-home",
		},
	})
	res, err := runP0CLI(&cases.Context{Ctx: context.Background()}, cfg, cliScript, dir, "probe")
	if err != nil {
		t.Fatalf("runP0CLI error: %v", err)
	}
	if res.stdout != "http://127.0.0.1:45679|/tmp/p0-isolated-home|" {
		t.Fatalf("runP0CLI stdout = %q, want cfg.Env forwarded", res.stdout)
	}
	resExtra, err := runP0CLIWithEnv(&cases.Context{Ctx: context.Background()}, cfg, cliScript, dir, []string{"KB_EXTRA=override"}, "probe")
	if err != nil {
		t.Fatalf("runP0CLIWithEnv error: %v", err)
	}
	if resExtra.stdout != "http://127.0.0.1:45679|/tmp/p0-isolated-home|override" {
		t.Fatalf("runP0CLIWithEnv stdout = %q, want cfg.Env + extraEnv forwarded", resExtra.stdout)
	}
}

func TestExtractPlatformRoot(t *testing.T) {
	nested := map[string]any{
		"ok": true,
		"data": map[string]any{
			"plan": map[string]any{
				"request": map[string]any{
					"platformRoot": " /srv/kb-nested ",
				},
			},
			"platformRoot": "/srv/kb-legacy",
		},
	}
	if got := extractPlatformRoot(nested); got != "/srv/kb-nested" {
		t.Fatalf("extractPlatformRoot(nested) = %q, want /srv/kb-nested", got)
	}
	legacy := map[string]any{
		"ok": true,
		"data": map[string]any{
			"platformRoot": " /srv/kb-legacy ",
		},
	}
	if got := extractPlatformRoot(legacy); got != "/srv/kb-legacy" {
		t.Fatalf("extractPlatformRoot(legacy) = %q, want /srv/kb-legacy", got)
	}
}
