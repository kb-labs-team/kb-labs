package mcp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestInactiveAndRevokedUserMCPAndCleanup(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "kb-journey-home-test")
	platformRoot := filepath.Join(homeDir, "kb-platform")
	if err := os.MkdirAll(platformRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	disabled := false
	revoked := false
	memberID := "usr-disposable-1"
	memberEmail := ""
	disableCalls := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/invites":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			memberEmail, _ = body["email"].(string)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"activationUrl": "http://127.0.0.1/activate/tok-123"})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/activate":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/auth/users":
			_ = json.NewEncoder(w).Encode(map[string]any{"users": []map[string]any{{"userId": memberID, "email": memberEmail}}})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login/cli":
			_ = json.NewEncoder(w).Encode(map[string]any{"accessToken": "tok-session"})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/users/"+memberID+"/disable":
			disabled = true
			revoked = true
			disableCalls++
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/users/"+memberID+"/enable":
			disabled = false
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/proj-a/mcp":
			w.WriteHeader(http.StatusUnauthorized)
			if disabled {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "KB_AUTH_USER_INACTIVE"}})
			} else if revoked {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "KB_AUTH_SESSION_REVOKED"}})
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfg := normalizeConfig(Config{
		BaseURL:      srv.URL,
		ProjectID:    "proj-a",
		HomeDir:      homeDir,
		PlatformRoot: platformRoot,
		AdminToken:   "admin-tok",
	})
	if err := runInactiveAndRevokedUserMCP(&cases.Context{Ctx: context.Background()}, cfg); err != nil {
		t.Fatalf("expected inactive/revoked MCP flow to pass, got %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !disabled || disableCalls < 2 {
		t.Fatalf("expected defer cleanup to disable user after test (disabled=%v calls=%d)", disabled, disableCalls)
	}
}

func TestInactiveAndRevokedUserMCPWithGatewayEnvelope(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "kb-journey-home-env")
	platformRoot := filepath.Join(homeDir, "kb-platform")
	if err := os.MkdirAll(platformRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	disabled := false
	revoked := false
	memberID := "usr-env-1"
	memberEmail := ""

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/invites":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			memberEmail, _ = body["email"].(string)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":   true,
				"data": map[string]any{"activationUrl": "http://127.0.0.1/activate/tok-env-123"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/activate":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": map[string]any{"activated": true}})
		case r.Method == http.MethodGet && r.URL.Path == "/auth/users":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":   true,
				"data": map[string]any{"users": []map[string]any{{"userId": memberID, "email": memberEmail}}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login/cli":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":   true,
				"data": map[string]any{"accessToken": "tok-env-session"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/users/"+memberID+"/disable":
			disabled = true
			revoked = true
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/users/"+memberID+"/enable":
			disabled = false
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/proj-a/mcp":
			w.WriteHeader(http.StatusUnauthorized)
			if disabled {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "KB_AUTH_USER_INACTIVE"}})
			} else if revoked {
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "KB_AUTH_SESSION_REVOKED"}})
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfg := normalizeConfig(Config{
		BaseURL:      srv.URL,
		ProjectID:    "proj-a",
		HomeDir:      homeDir,
		PlatformRoot: platformRoot,
		AdminToken:   "admin-tok",
	})
	if err := runInactiveAndRevokedUserMCP(&cases.Context{Ctx: context.Background()}, cfg); err != nil {
		t.Fatalf("expected wrapped envelope MCP flow to pass, got %v", err)
	}
}

func TestWorkflowCronParityWithNetproxy502(t *testing.T) {
	dir := t.TempDir()
	var mu sync.Mutex
	cronEnabled := false
	stateFile := filepath.Join(dir, "cron-enabled.state")
	_ = os.WriteFile(stateFile, []byte("false"), 0o600)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string `json:"method"`
			Params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			} `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		if req.Method == "tools/list" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"tools": []any{
						map[string]any{
							"name": "workflow__workflow_crons_enable",
							"inputSchema": map[string]any{
								"type":       "object",
								"required":   []string{"id"},
								"properties": map[string]any{"id": map[string]any{"type": "string", "minLength": 1}},
							},
						},
					},
				},
			})
			return
		}
		idVal, _ := req.Params.Arguments["id"].(string)
		if idVal == "" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"isError": true,
					"structuredContent": map[string]any{
						"error": map[string]any{"code": "KB_RUNTIME_INPUT_INVALID"},
					},
				},
			})
			return
		}
		mu.Lock()
		cronEnabled = req.Params.Name == "workflow__workflow_crons_enable"
		if cronEnabled {
			_ = os.WriteFile(stateFile, []byte("true"), 0o600)
		} else {
			_ = os.WriteFile(stateFile, []byte("false"), 0o600)
		}
		val := cronEnabled
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"isError": false,
				"structuredContent": map[string]any{
					"data": map[string]any{"id": "journey-cron", "enabled": val},
				},
			},
		})
	}))
	defer srv.Close()

	cliScript := filepath.Join(dir, "mock-kb.sh")
	script := `#!/bin/sh
set -eu
STATE="` + stateFile + `"
if [ -n "${KB_GATEWAY_URL:-}" ] && [ "${1:-}" = "workflow" ] && [ "${2:-}" = "crons" ] && [ "${3:-}" = "enable" ] && [ "${4:-}" = "journey-cron" ]; then
  CODE=$(curl -sS -o /dev/null -w "%{http_code}" "${KB_GATEWAY_URL}/api/v1/projects/proj-a/workflow/crons/journey-cron/enable" || echo "000")
  printf '{"ok":false,"error":{"code":"KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE","details":{"httpStatus":"%s","requestStage":"response","gatewayUrl":"%s"}}}\n' "$CODE" "$KB_GATEWAY_URL"
  exit 1
fi
case "$*" in
  "workflow crons list --json")
    EN=$(cat "$STATE")
    printf '{"ok":true,"data":{"crons":[{"id":"journey-cron","source":"user","enabled":%s,"target":{"workflow":"journey-cron-target"}}],"errors":[]}}\n' "$EN"
    ;;
  "workflow crons enable --json"|"workflow crons enable  --json")
    echo '{"ok":false,"error":{"code":"KB_RUNTIME_INPUT_INVALID"}}'
    exit 1
    ;;
  "workflow crons enable journey-cron --json")
    printf 'true' > "$STATE"
    echo '{"ok":true,"data":{"id":"journey-cron","enabled":true}}'
    ;;
  "workflow crons disable journey-cron --json")
    printf 'false' > "$STATE"
    echo '{"ok":true,"data":{"id":"journey-cron","enabled":false}}'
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

	// Override MCP 502 extractor check via unit helper directly AND run netproxy 502 parity against proxy.
	err := assertMatchingProtocolFailure(
		protocolFailureDetails{code: "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE", httpStatus: "502", requestStage: "response", gatewayURL: "http://127.0.0.1:9999"},
		protocolFailureDetails{code: "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE", httpStatus: "502", requestStage: "response", gatewayURL: "http://127.0.0.1:9999/"},
		"http://127.0.0.1:9999",
	)
	if err != nil {
		t.Fatalf("expected matching protocol failure to pass, got %v", err)
	}
	if err := validateNoWorkflowProbeEvidence([]byte(`{"ok":true,"serviceTools":5,"expectedServiceTools":5,"omittedWorkflowTools":3,"workflowTools":0}`)); err != nil {
		t.Fatalf("expected valid no-workflow evidence, got %v", err)
	}
	if err := validateNoWorkflowProbeEvidence([]byte(`{"ok":true,"serviceTools":5,"expectedServiceTools":5,"omittedWorkflowTools":3,"workflowTools":1}`)); err == nil {
		t.Fatal("expected exposed workflow tool to fail validation")
	}

	// Verify real suite registers all 3 steps and rejects netproxy raw non-JSON 502 when MCP doesn't wrap it.
	cfg := normalizeConfig(Config{
		BaseURL:    srv.URL,
		ProjectID:  "proj-a",
		ProjectDir: dir,
		CLIBin:     cliScript,
		CronWait:   2 * time.Second,
		CronPoll:   10 * time.Millisecond,
	})
	suite := NewProjectMCPSuite(cfg)
	if got := len(suite.Steps()); got != 9 {
		t.Fatalf("expected 9 MCP steps, got %d", got)
	}
	if err := runWorkflowCronParity(&cases.Context{Ctx: context.Background()}, cfg); err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("expected raw non-JSON 502 from netproxy to trigger MCP protocol failure assertion, got %v", err)
	}
}

func TestProjectMCPNormalizeConfigPrefersInjectedEnv(t *testing.T) {
	t.Setenv("KB_GATEWAY_URL", "http://127.0.0.1:1111")
	t.Setenv("KB_PLATFORM_ROOT", "/proc/platform")
	t.Setenv("KB_JOURNEY_CLI_PATH", "/proc/kb")
	cfg := normalizeConfig(Config{
		Env: map[string]string{
			"KB_GATEWAY_URL":      "http://127.0.0.1:2222",
			"KB_PLATFORM_ROOT":    "/injected/platform",
			"KB_JOURNEY_CLI_PATH": "/injected/kb",
		},
	})
	if cfg.BaseURL != "http://127.0.0.1:2222" || cfg.PlatformRoot != "/injected/platform" || cfg.CLIBin != "/injected/kb" {
		t.Fatalf("expected injected env to take precedence, got BaseURL=%q PlatformRoot=%q CLIBin=%q", cfg.BaseURL, cfg.PlatformRoot, cfg.CLIBin)
	}
}

func TestProjectRuntimeWithoutWorkflowScriptIntegrity(t *testing.T) {
	scriptsDir := filepath.Join("scripts")
	mainScript := filepath.Join(scriptsDir, "project_runtime_mcp_without_workflow.mjs")
	helperScript := filepath.Join(scriptsDir, "installed_project_runtime.mjs")

	for _, f := range []string{mainScript, helperScript} {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("missing required script %s: %v", f, err)
		}
		if len(raw) == 0 {
			t.Fatalf("script %s is empty", f)
		}
		if cmd := exec.Command("node", "--check", f); cmd != nil {
			if out, runErr := cmd.CombinedOutput(); runErr != nil {
				t.Fatalf("node --check %s failed: %v\n%s", f, runErr, string(out))
			}
		}
	}

	mainRaw, err := os.ReadFile(mainScript)
	if err != nil {
		t.Fatal(err)
	}
	mainSrc := string(mainRaw)
	if !strings.Contains(mainSrc, "KB_MCP_LOCAL_AUTH: 'optional'") {
		t.Fatalf("expected %s to set KB_MCP_LOCAL_AUTH: 'optional' for standalone runtime token probe", mainScript)
	}
}
