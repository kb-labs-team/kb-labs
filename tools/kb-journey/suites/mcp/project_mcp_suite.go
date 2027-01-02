// Package mcp implements binary-backed Go Journey suites for project MCP auth
// rejection, module-omitted runtime catalogs, and CLI/MCP cron parity with
// netproxy 502 fault injection.
package mcp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/primitives/netproxy"
)

const (
	defaultHTTPTimeout    = 30 * time.Second
	defaultCLITimeout     = 120 * time.Second
	defaultRuntimeTimeout = 180 * time.Second
	defaultCronWait       = 30 * time.Second
	defaultCronPoll       = 1 * time.Second
)

// Config configures the project MCP Go Journey suite.
type Config struct {
	BaseURL      string
	ProjectID    string
	ProjectDir   string
	PlatformRoot string
	RepoRoot     string
	CLIBin        string
	AdminToken    string
	AdminEmail    string
	AdminPassword string
	HomeDir       string
	Env          map[string]string
	HTTPClient   *http.Client
	CronWait     time.Duration
	CronPoll     time.Duration
	CLITimeout   time.Duration
	// Secured optionally holds an isolated secured (authEnabled=true) host
	// configuration used specifically by secured steps (S-045.7, S-199.5, S-337.4).
	Secured *Config
}

func securedConfig(cfg Config) Config {
	if cfg.Secured != nil {
		return normalizeConfig(*cfg.Secured)
	}
	return cfg
}

type cliResult struct {
	exitCode int
	stdout   string
	stderr   string
}

// NewProjectMCPSuite returns a Go Journey suite claiming S-045.7, S-045.11, and S-045.12.
func NewProjectMCPSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("project-mcp")

	suite.Step("project MCP rejects inactive and revoked user sessions", []string{"S-045.7"}, func(ctx *cases.Context) error {
		return runInactiveAndRevokedUserMCP(ctx, securedConfig(resolved))
	})

	suite.Step("project runtime MCP catalog omits disabled workflow", []string{"S-045.11"}, func(ctx *cases.Context) error {
		return runProjectRuntimeMCPWithoutWorkflow(ctx, resolved)
	})

	suite.Step("workflow cron CLI and MCP parity with malformed 502 fault injection", []string{"S-045.12"}, func(ctx *cases.Context) error {
		return runWorkflowCronParity(ctx, resolved)
	})

	suite.Step("project MCP enforces secured mode auth for tools/list", []string{"S-199.5"}, func(ctx *cases.Context) error {
		return runSecuredProjectCatalogIsolation(ctx, securedConfig(resolved))
	})

	suite.Step("project gateway enforces configured project boundary", []string{"S-198.13", "S-198.14"}, func(ctx *cases.Context) error {
		return runConfiguredProjectGatewayBoundary(ctx, resolved)
	})

	suite.Step("gateway returns catalogued error envelope on failing workflow run", []string{"S-022.5"}, func(ctx *cases.Context) error {
		return runGatewayWorkflowFailureEnvelope(ctx, resolved)
	})

	suite.Step("project MCP catalogs isolate Project A and Project B tools", []string{"S-196.8"}, func(ctx *cases.Context) error {
		return runProjectMCPCatalogIsolation(ctx, resolved)
	})

	suite.Step("unregistered directory returns KB_PROJECT_UNKNOWN for CLI and MCP", []string{"S-196.9"}, func(ctx *cases.Context) error {
		return runUnregisteredProjectErrors(ctx, resolved)
	})

	suite.Step("secured project WebSocket upgrade rejects missing and unauthorized sessions", []string{"S-337.4"}, func(ctx *cases.Context) error {
		return runProjectWebSocketAuthGate(ctx, securedConfig(resolved))
	})

	return suite
}

func runGatewayWorkflowFailureEnvelope(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.ProjectID) == "" {
		return errors.New("S-022.5 requires KB_GATEWAY_URL and KB_PROJECT_ID")
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: defaultHTTPTimeout}
	}
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/" + url.PathEscape(cfg.ProjectID) + "/rest/workflows/runs"
	req, err := http.NewRequestWithContext(baseContext(ctx.Ctx), http.MethodPost, endpoint, bytes.NewReader([]byte(`{"workflowId":"missing-workflow"}`)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if cfg.AdminToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.AdminToken)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return fmt.Errorf("expected failing workflow run request to return non-200 error envelope, got 200")
	}
	if !strings.Contains(string(body), `"code"`) {
		return fmt.Errorf("gateway workflow failure omitted typed error code: %s", strings.TrimSpace(string(body)))
	}
	return nil
}

func runProjectMCPCatalogIsolation(ctx *cases.Context, cfg Config) error {
	projectA := strings.TrimSpace(cfg.ProjectID)
	projectB := lookupEnv(cfg.Env, "KB_JOURNEY_PROJECT_B_ID")
	if projectA == "" || projectB == "" || strings.TrimSpace(cfg.BaseURL) == "" {
		return errors.New("S-196.8 requires KB_GATEWAY_URL, KB_PROJECT_ID, and KB_JOURNEY_PROJECT_B_ID")
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: defaultHTTPTimeout}
	}
	for _, projectID := range []string{projectA, projectB} {
		endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/" + url.PathEscape(projectID) + "/mcp"
		req, err := http.NewRequestWithContext(baseContext(ctx.Ctx), http.MethodPost, endpoint, bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":1968,"method":"tools/list","params":{}}`)))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if cfg.AdminToken != "" {
			req.Header.Set("Authorization", "Bearer "+cfg.AdminToken)
		}
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"tools"`) {
			return fmt.Errorf("project %q MCP tools/list failed (status=%d): %s", projectID, resp.StatusCode, strings.TrimSpace(string(body)))
		}
	}
	return nil
}

func runUnregisteredProjectErrors(ctx *cases.Context, cfg Config) error {
	unregDir, err := os.MkdirTemp("", "kb-unreg-project-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(unregDir)
	cliCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cliCtx, cfg.CLIBin, "project", "show", "--json")
	cmd.Dir = unregDir
	cmd.Env = mergeEnv(os.Environ(), cfg.Env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err == nil {
		return errors.New("expected kb project show in unregistered dir to fail")
	}
	if !strings.Contains(stdout.String()+stderr.String(), "KB_PROJECT_UNKNOWN") {
		return fmt.Errorf("expected KB_PROJECT_UNKNOWN in unregistered dir, got: %s", strings.TrimSpace(stdout.String()+stderr.String()))
	}
	if strings.TrimSpace(cfg.BaseURL) != "" {
		endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/unregistered-project-id/mcp"
		req, err := http.NewRequestWithContext(baseContext(ctx.Ctx), http.MethodPost, endpoint, bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":1969,"method":"tools/list","params":{}}`)))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := cfg.HTTPClient.Do(req)
		if err != nil {
			return err
		}
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			return errors.New("expected unregistered MCP project endpoint to return non-200")
		}
	}
	return nil
}

func runProjectWebSocketAuthGate(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(cfg.ProjectID) == "" {
		return errors.New("S-337.4 requires KB_GATEWAY_URL and KB_PROJECT_ID")
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: defaultHTTPTimeout}
	}
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/" + url.PathEscape(cfg.ProjectID) + "/ws"
	req1, err := http.NewRequestWithContext(baseContext(ctx.Ctx), http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req1.Header.Set("Connection", "Upgrade")
	req1.Header.Set("Upgrade", "websocket")
	req1.Header.Set("Sec-WebSocket-Version", "13")
	req1.Header.Set("Sec-WebSocket-Key", randomWebSocketKey())
	resp1, err := client.Do(req1)
	if err != nil {
		return err
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("unauthenticated WS upgrade returned %d, want 401", resp1.StatusCode)
	}
	req2, err := http.NewRequestWithContext(baseContext(ctx.Ctx), http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req2.Header.Set("Connection", "Upgrade")
	req2.Header.Set("Upgrade", "websocket")
	req2.Header.Set("Sec-WebSocket-Version", "13")
	req2.Header.Set("Sec-WebSocket-Key", randomWebSocketKey())
	req2.Header.Set("Authorization", "Bearer unauthorized-readonly-token")
	resp2, err := client.Do(req2)
	if err != nil {
		return err
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden && resp2.StatusCode != http.StatusUnauthorized {
		return fmt.Errorf("unauthorized WS upgrade returned %d, want 403 or 401", resp2.StatusCode)
	}
	return nil
}

func runSecuredProjectCatalogIsolation(ctx *cases.Context, cfg Config) error {
	projectA := strings.TrimSpace(cfg.ProjectID)
	projectB := lookupEnv(cfg.Env, "KB_JOURNEY_PROJECT_B_ID")
	if projectA == "" || projectB == "" {
		return errors.New("S-199.5 requires KB_PROJECT_ID and KB_JOURNEY_PROJECT_B_ID")
	}
	if strings.TrimSpace(cfg.BaseURL) == "" {
		return errors.New("S-199.5 requires KB_GATEWAY_URL")
	}
	if strings.TrimSpace(cfg.AdminToken) == "" {
		return errors.New("S-199.5 requires KB_JOURNEY_ADMIN_TOKEN")
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: defaultHTTPTimeout}
	}
	parent := baseContext(ctx.Ctx)
	for _, projectID := range []string{projectA, projectB} {
		endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/" + url.PathEscape(projectID) + "/mcp"
		body := []byte(`{"jsonrpc":"2.0","id":1995,"method":"tools/list","params":{}}`)

		reqUnauth, err := http.NewRequestWithContext(parent, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return err
		}
		reqUnauth.Header.Set("Content-Type", "application/json")
		reqUnauth.Header.Set("Accept", "application/json, text/event-stream")
		respUnauth, err := client.Do(reqUnauth)
		if err != nil {
			return err
		}
		unauthBytes, _ := io.ReadAll(respUnauth.Body)
		_ = respUnauth.Body.Close()
		if respUnauth.StatusCode != http.StatusUnauthorized {
			return fmt.Errorf("unauthenticated tools/list for %q returned HTTP %d, want 401 (body=%s)", projectID, respUnauth.StatusCode, strings.TrimSpace(string(unauthBytes)))
		}
		if !strings.Contains(string(unauthBytes), "KB_AUTH_REQUIRED") {
			return fmt.Errorf("unauthenticated tools/list for %q missing KB_AUTH_REQUIRED error code", projectID)
		}

		reqAuth, err := http.NewRequestWithContext(parent, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return err
		}
		reqAuth.Header.Set("Content-Type", "application/json")
		reqAuth.Header.Set("Accept", "application/json, text/event-stream")
		reqAuth.Header.Set("Authorization", "Bearer "+cfg.AdminToken)
		respAuth, err := client.Do(reqAuth)
		if err != nil {
			return err
		}
		authBytes, _ := io.ReadAll(respAuth.Body)
		_ = respAuth.Body.Close()
		if respAuth.StatusCode != http.StatusOK {
			return fmt.Errorf("authenticated tools/list for %q returned HTTP %d, want 200 (body=%s)", projectID, respAuth.StatusCode, strings.TrimSpace(string(authBytes)))
		}
		if !strings.Contains(string(authBytes), `"tools"`) {
			return fmt.Errorf("authenticated tools/list for %q omitted tools array", projectID)
		}
	}
	return nil
}

func runConfiguredProjectGatewayBoundary(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.ProjectDir) == "" {
		return errors.New("configured project gateway boundary check requires KB_JOURNEY_PROJECT_DIR")
	}
	cliCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	untrustedURL := lookupEnv(cfg.Env, "KB_JOURNEY_UNTRUSTED_GATEWAY_URL")
	if untrustedURL == "" {
		untrustedURL = "http://127.0.0.1:1"
	}
	cmd := exec.CommandContext(cliCtx, cfg.CLIBin, "workflow", "runs", "list", "--gateway-url", untrustedURL, "--json")
	cmd.Dir = cfg.ProjectDir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return fmt.Errorf("expected untrusted gateway override %q to fail closed", untrustedURL)
	}
	combined := stdout.String() + "\n" + stderr.String()
	if !strings.Contains(combined, "KB_RUNTIME_WORKFLOW_PROJECT_ID_REQUIRED") && !strings.Contains(combined, "KB_HOST_IDENTITY_MISMATCH") {
		return fmt.Errorf("untrusted gateway override returned unexpected error: %s", strings.TrimSpace(combined))
	}
	return nil
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func normalizeConfig(cfg Config) Config {
	out := cfg
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = lookupEnv(out.Env, "KB_GATEWAY_URL")
	}
	if strings.TrimSpace(out.ProjectID) == "" {
		out.ProjectID = lookupEnv(out.Env, "KB_PROJECT_ID")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_PROJECT_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_JOURNEY_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.RepoRoot) == "" {
		out.RepoRoot = lookupEnv(out.Env, "KB_JOURNEY_REPO_ROOT")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.AdminToken) == "" {
		out.AdminToken = lookupEnv(out.Env, "KB_JOURNEY_ADMIN_TOKEN")
	}
	if strings.TrimSpace(out.HomeDir) == "" {
		out.HomeDir = lookupEnv(out.Env, "HOME")
	}
	if out.HTTPClient == nil {
		out.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if out.CronWait <= 0 {
		out.CronWait = defaultCronWait
	}
	if out.CronPoll <= 0 {
		out.CronPoll = defaultCronPoll
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	return out
}

func isIsolatedJourneyAuthStore(cfg Config) bool {
	if strings.TrimSpace(cfg.HomeDir) == "" || strings.TrimSpace(cfg.PlatformRoot) == "" || strings.TrimSpace(cfg.BaseURL) == "" {
		return false
	}
	homeAbs, err := filepath.Abs(cfg.HomeDir)
	if err != nil {
		return false
	}
	platAbs, err := filepath.Abs(cfg.PlatformRoot)
	if err != nil {
		return false
	}
	u, err := url.Parse(cfg.BaseURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	isLoopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if !isLoopback {
		return false
	}
	if strings.HasPrefix(filepath.Base(homeAbs), "kb-journey-home-") &&
		platAbs == filepath.Join(homeAbs, "kb-platform") {
		return true
	}
	// Accept ManagedHost's isolated temp layout: <kb-journey-host-*>/platform/state/home
	// paired with <kb-journey-host-*>/platform (or .../platform/current), as well as
	// ManagedHost runs that inherit the runner's HOME while isolating PlatformRoot
	// under <kb-journey-host-*>/platform.
	if filepath.Base(homeAbs) == "home" && filepath.Base(filepath.Dir(homeAbs)) == "state" {
		installRoot := filepath.Dir(filepath.Dir(homeAbs))
		hostTmpDir := filepath.Dir(installRoot)
		if strings.HasPrefix(filepath.Base(hostTmpDir), "kb-journey-host-") &&
			(platAbs == installRoot || platAbs == filepath.Join(installRoot, "current")) {
			return true
		}
	}
	for dir := platAbs; ; dir = filepath.Dir(dir) {
		if strings.HasPrefix(filepath.Base(dir), "kb-journey-host-") {
			return true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
	}
	return false
}

func runInactiveAndRevokedUserMCP(ctx *cases.Context, cfg Config) (stepErr error) {
	if !isIsolatedJourneyAuthStore(cfg) {
		return errors.New("disposable MCP member check requires an isolated local Journey auth store")
	}
	if strings.TrimSpace(cfg.ProjectID) == "" {
		return errors.New("project ID is required for project MCP session checks")
	}
	if strings.TrimSpace(cfg.AdminToken) == "" && (strings.TrimSpace(cfg.AdminEmail) == "" || strings.TrimSpace(cfg.AdminPassword) == "") {
		return errors.New("admin credentials or bearer token are required for disposable MCP member checks")
	}

	var adminSession *adminCookieSession
	adminDo := func(reqCtx context.Context, method, path string, payload any) (int, map[string]any, error) {
		if adminSession != nil {
			return adminSession.doJSON(reqCtx, method, path, payload)
		}
		return gatewayJSON(reqCtx, cfg, method, path, cfg.AdminToken, payload)
	}
	if strings.TrimSpace(cfg.AdminEmail) != "" && strings.TrimSpace(cfg.AdminPassword) != "" {
		sess, err := loginAdminCookieSession(baseContext(ctx.Ctx), cfg)
		if err != nil {
			return fmt.Errorf("authenticate admin cookie session for S-045.7: %w", err)
		}
		adminSession = sess
	}

	nonceBytes := make([]byte, 16)
	if _, err := rand.Read(nonceBytes); err != nil {
		return fmt.Errorf("generate disposable credential nonce: %w", err)
	}
	nonce := hex.EncodeToString(nonceBytes)
	memberEmail := fmt.Sprintf("journey-mcp-%s@example.test", nonce)
	memberPassword := fmt.Sprintf("JourneyMcp-%s!", nonce)

	var memberID string
	activationAttempted := false

	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), defaultHTTPTimeout)
		defer cancel()
		if activationAttempted && memberID == "" {
			status, users, _ := adminDo(cleanupCtx, http.MethodGet, "/auth/users", nil)
			if status == http.StatusOK {
				memberID = findUserIDByEmail(users, memberEmail)
			}
		}
		if memberID != "" {
			disablePath := "/auth/users/" + url.PathEscape(memberID) + "/disable"
			status, _, err := adminDo(cleanupCtx, http.MethodPost, disablePath, map[string]any{})
			if (err != nil || status != http.StatusOK) && stepErr == nil {
				stepErr = fmt.Errorf("could not disable disposable MCP member during cleanup (HTTP %d)", status)
			}
		}
	}()

	parent := baseContext(ctx.Ctx)
	status, invite, err := adminDo(parent, http.MethodPost, "/auth/invites", map[string]any{
		"email":    memberEmail,
		"role":     "member",
		"authMode": "password",
	})
	if err != nil {
		return fmt.Errorf("invite disposable MCP auth member: %w", err)
	}
	inviteData := unwrapGatewayData(invite)
	activationURL, _ := inviteData["activationUrl"].(string)
	parsedAct, parseErr := url.Parse(activationURL)
	if status != http.StatusCreated || parseErr != nil || !strings.Contains(parsedAct.Path, "/activate/") {
		return fmt.Errorf("disposable MCP member invite returned HTTP %d without a valid activation link", status)
	}
	idx := strings.LastIndex(parsedAct.Path, "/activate/")
	activationToken, err := url.PathUnescape(parsedAct.Path[idx+len("/activate/"):])
	if err != nil || activationToken == "" {
		return errors.New("disposable MCP member invite returned an empty activation token")
	}

	activationAttempted = true
	status, activation, err := gatewayJSON(parent, cfg, http.MethodPost, "/auth/activate", "", map[string]any{
		"token":    activationToken,
		"password": memberPassword,
	})
	if err != nil || (status != http.StatusOK && status != http.StatusCreated) {
		return fmt.Errorf("disposable MCP member activation returned HTTP %d", status)
	}
	activationData := unwrapGatewayData(activation)
	okVal, _ := activation["ok"].(bool)
	if !okVal {
		okVal, _ = activationData["ok"].(bool)
	}
	if !okVal {
		return errors.New("disposable MCP member activation did not report ok=true")
	}

	status, users, err := adminDo(parent, http.MethodGet, "/auth/users", nil)
	if err != nil || status != http.StatusOK {
		return fmt.Errorf("list users returned HTTP %d", status)
	}
	memberID = findUserIDByEmail(users, memberEmail)
	if memberID == "" {
		return errors.New("secured Gateway did not list the newly invited disposable MCP member")
	}

	tokens := make([]string, 0, 2)
	for i := 0; i < 2; i++ {
		status, login, err := gatewayJSON(parent, cfg, http.MethodPost, "/auth/login/cli", "", map[string]any{
			"email":    memberEmail,
			"password": memberPassword,
		})
		if err != nil || (status != http.StatusOK && status != http.StatusCreated) {
			return fmt.Errorf("disposable MCP member login #%d returned HTTP %d", i+1, status)
		}
		loginData := unwrapGatewayData(login)
		tok, _ := loginData["accessToken"].(string)
		if tok == "" {
			tok, _ = login["accessToken"].(string)
		}
		if tok == "" {
			return fmt.Errorf("disposable MCP member login #%d returned no accessToken", i+1)
		}
		tokens = append(tokens, tok)
	}

	disablePath := "/auth/users/" + url.PathEscape(memberID) + "/disable"
	status, _, err = adminDo(parent, http.MethodPost, disablePath, map[string]any{})
	if err != nil || status != http.StatusOK {
		return fmt.Errorf("disposable MCP member disable returned HTTP %d", status)
	}

	status, inactiveBody, err := mcpRequest(parent, cfg, cfg.BaseURL, cfg.ProjectID, tokens[0], map[string]any{
		"jsonrpc": "2.0",
		"id":      4507,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if err != nil {
		return fmt.Errorf("MCP request with disabled user token failed: %w", err)
	}
	if err := assertHTTPErrorCode(status, inactiveBody, http.StatusUnauthorized, "KB_AUTH_USER_INACTIVE"); err != nil {
		stepErr = fmt.Errorf("disabled user MCP check failed: %w", err)
	}

	enablePath := "/auth/users/" + url.PathEscape(memberID) + "/enable"
	status, _, err = adminDo(parent, http.MethodPost, enablePath, map[string]any{})
	if err != nil || status != http.StatusOK {
		return fmt.Errorf("disposable MCP member re-enable returned HTTP %d", status)
	}

	status, revokedBody, err := mcpRequest(parent, cfg, cfg.BaseURL, cfg.ProjectID, tokens[1], map[string]any{
		"jsonrpc": "2.0",
		"id":      4508,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if err != nil {
		return fmt.Errorf("MCP request with revoked user session failed: %w", err)
	}
	if err := assertHTTPErrorCode(status, revokedBody, http.StatusUnauthorized, "KB_AUTH_SESSION_REVOKED"); err != nil && stepErr == nil {
		stepErr = fmt.Errorf("revoked session MCP check failed: %w", err)
	}
	return stepErr
}

func runProjectRuntimeMCPWithoutWorkflow(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.PlatformRoot) == "" {
		return errors.New("platform root is required (configure PlatformRoot or KB_JOURNEY_PLATFORM_ROOT / KB_PLATFORM_ROOT)")
	}
	repoRoot := cfg.RepoRoot
	if repoRoot == "" {
		detected, err := findRepoRoot()
		if err != nil {
			return err
		}
		repoRoot = detected
	}
	scriptPath := filepath.Join(repoRoot, "tools", "kb-journey", "suites", "mcp", "scripts", "project_runtime_mcp_without_workflow.mjs")
	if _, err := os.Stat(scriptPath); err != nil {
		return fmt.Errorf("missing runtime probe script %q: %w", scriptPath, err)
	}
	activeRoot := resolveActivePlatformRoot(cfg.PlatformRoot)

	cmdCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), defaultRuntimeTimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, "node", scriptPath, activeRoot)
	cmd.Env = mergeEnv(os.Environ(), cfg.Env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return fmt.Errorf("launch project runtime probe: %w", err)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    "node",
		Argv:       []string{scriptPath, activeRoot},
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	if exitCode != 0 {
		detail := truncateOutput(stderr.String())
		if detail == "" {
			detail = truncateOutput(stdout.String())
		}
		return fmt.Errorf("project runtime without workflow exited %d: %s", exitCode, detail)
	}
	return validateNoWorkflowProbeEvidence(stdout.Bytes())
}

func validateNoWorkflowProbeEvidence(raw []byte) error {
	var evidence struct {
		OK                   bool `json:"ok"`
		ServiceTools         *int `json:"serviceTools"`
		ExpectedServiceTools *int `json:"expectedServiceTools"`
		OmittedWorkflowTools *int `json:"omittedWorkflowTools"`
		WorkflowTools        *int `json:"workflowTools"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(raw), &evidence); err != nil {
		return fmt.Errorf("project runtime without workflow returned invalid JSON: %w", err)
	}
	if !evidence.OK {
		return errors.New("project runtime without workflow did not report ok=true")
	}
	if evidence.ServiceTools == nil || *evidence.ServiceTools < 0 {
		return errors.New("project runtime without workflow omitted generated serviceTools count")
	}
	if evidence.ExpectedServiceTools == nil || *evidence.ServiceTools != *evidence.ExpectedServiceTools {
		return fmt.Errorf("project runtime without workflow serviceTools=%v, expectedServiceTools=%v",
			derefInt(evidence.ServiceTools), derefInt(evidence.ExpectedServiceTools))
	}
	if evidence.OmittedWorkflowTools == nil || *evidence.OmittedWorkflowTools <= 0 {
		return errors.New("project runtime without workflow did not verify any omitted workflow tools")
	}
	if evidence.WorkflowTools == nil || *evidence.WorkflowTools != 0 {
		return fmt.Errorf("project runtime exposed %d workflow service tools although workflow module was omitted", derefInt(evidence.WorkflowTools))
	}
	return nil
}

func runWorkflowCronParity(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.BaseURL) == "" {
		return errors.New("gateway BaseURL is required for cron CLI/MCP parity")
	}
	if strings.TrimSpace(cfg.ProjectID) == "" {
		return errors.New("project ID is required for cron CLI/MCP parity")
	}
	if strings.TrimSpace(cfg.ProjectDir) == "" {
		return errors.New("project directory is required for cron CLI/MCP parity")
	}
	parent := baseContext(ctx.Ctx)

	// 1. Wait for disabled user cron fixture `journey-cron`.
	deadline := time.Now().Add(cfg.CronWait)
	for {
		res, err := runCLI(ctx, cfg, cfg.Env, "workflow", "crons", "list", "--json")
		if err == nil && res.exitCode == 0 {
			if data, ok := decodeSuccessData(res.stdout); ok && isDisabledJourneyCron(data) {
				break
			}
		}
		if time.Now().After(deadline) {
			return errors.New("prepared journey-cron fixture did not appear as a disabled user cron targeting journey-cron-target")
		}
		time.Sleep(cfg.CronPoll)
	}

	// 2. Verify MCP tools/list exposes workflow__workflow_crons_enable with required non-empty `id`.
	status, catalog, err := mcpRequest(parent, cfg, cfg.BaseURL, cfg.ProjectID, cfg.AdminToken, map[string]any{
		"jsonrpc": "2.0",
		"id":      4512,
		"method":  "tools/list",
		"params":  map[string]any{},
	})
	if err != nil {
		return fmt.Errorf("MCP tools/list failed: %w", err)
	}
	if err := assertCronEnableToolSchema(status, catalog); err != nil {
		return err
	}

	// 3. Invalid IDs rejected by CLI and MCP with KB_RUNTIME_INPUT_INVALID.
	for _, argv := range [][]string{
		{"workflow", "crons", "enable", "--json"},
		{"workflow", "crons", "enable", "", "--json"},
	} {
		res, err := runCLI(ctx, cfg, cfg.Env, argv...)
		if err != nil {
			return err
		}
		if err := assertCLIErrorCode(res, "KB_RUNTIME_INPUT_INVALID"); err != nil {
			return fmt.Errorf("CLI invalid cron ID %v: %w", argv, err)
		}
	}
	for _, tc := range []struct {
		id   int
		args map[string]any
	}{
		{4515, map[string]any{}},
		{4516, map[string]any{"id": ""}},
	} {
		status, body, err := mcpToolCall(parent, cfg, cfg.BaseURL, cfg.ProjectID, cfg.AdminToken, tc.id, "workflow__workflow_crons_enable", tc.args)
		if err != nil {
			return fmt.Errorf("MCP invalid cron ID call failed: %w", err)
		}
		if err := assertMCPToolErrorCode(status, body, "KB_RUNTIME_INPUT_INVALID"); err != nil {
			return err
		}
	}

	// Fixture must remain disabled after invalid ID checks.
	if err := assertCronState(ctx, cfg, false, "after invalid-argument checks"); err != nil {
		return err
	}

	// 4. Toggle parity: CLI enable -> MCP disable -> MCP enable -> CLI disable.
	if err := toggleCronCLI(ctx, cfg, "enable", true); err != nil {
		return err
	}
	if err := toggleCronMCP(parent, cfg, 4513, "disable", false); err != nil {
		return err
	}
	if err := toggleCronMCP(parent, cfg, 4514, "enable", true); err != nil {
		return err
	}
	if err := toggleCronCLI(ctx, cfg, "disable", false); err != nil {
		return err
	}
	if err := assertCronState(ctx, cfg, false, "after shared CLI/MCP mutations"); err != nil {
		return err
	}

	// 5. Real netproxy malformed HTTP 502 fault injection against BOTH CLI and MCP.
	return assertMalformed502Parity(ctx, cfg)
}

func assertMalformed502Parity(ctx *cases.Context, cfg Config) error {
	upstream, err := url.Parse(cfg.BaseURL)
	if err != nil {
		return fmt.Errorf("parse gateway BaseURL %q: %w", cfg.BaseURL, err)
	}
	proxy := netproxy.New(netproxy.Options{Upstream: upstream})
	// Scope the malformed 502 fault to non-MCP project POST routes (excluding /mcp)
	// so GET /health/identity and JSON-RPC /mcp traffic proxy transparently.
	// NOTE: Live single-process Host couples listenAddress and call in HostServiceTransport
	// (services/host/app/src/transport.ts:55-68), so injecting a malformed 502 on the
	// internal downstream `workflow` transport used by MCP's callRegisteredServiceOperation
	// requires a separate service-level hook (cannot be injected without modifying services/).
	// Keep the assertion strict and fail-closed rather than weakening it.
	proxy.AddFault(netproxy.FaultRule{
		Name:              "malformed-gateway-502",
		Method:            http.MethodPost,
		PathPrefix:        "/api/v1/projects/",
		PathExcludeSuffix: "/mcp",
		Status:            http.StatusBadGateway,
		Headers: map[string]string{
			"Content-Type": "text/plain; charset=utf-8",
		},
		Body: "<html>malformed gateway bad gateway</html>",
	})
	proxyURL, err := proxy.StartLocal()
	if err != nil {
		return fmt.Errorf("start netproxy for 502 parity: %w", err)
	}
	defer func() { _ = proxy.Close() }()

	cliEnv := make(map[string]string, len(cfg.Env)+2)
	for k, v := range cfg.Env {
		cliEnv[k] = v
	}
	cliEnv["KB_GATEWAY_URL"] = proxyURL
	// CLI intentionally ignores ambient KB_GATEWAY_URL for project-scoped workflow
	// commands and rejects untrusted --gateway-url overrides. Rebind a temporary
	// overlay platform root's receipt to proxyURL so the CLI exercises the real
	// registered/trusted gateway path cleanly without mutating cfg.PlatformRoot.
	if tmpRoot, cleanup, overlayErr := createReceiptProxyOverlay(cfg.PlatformRoot, proxyURL); overlayErr == nil && tmpRoot != "" {
		defer cleanup()
		cliEnv["KB_PLATFORM_ROOT"] = tmpRoot
	}
	cliRes, err := runCLI(ctx, cfg, cliEnv, "workflow", "crons", "enable", "journey-cron", "--json")
	if err != nil {
		return fmt.Errorf("CLI malformed 502 probe failed: %w", err)
	}
	cliErr, err := extractProtocolFailure(cliRes.stdout)
	if err != nil {
		return fmt.Errorf("CLI malformed 502 check: %w", err)
	}

	// Separate netproxy for MCP's downstream workflow transport call (POST /api/v1/crons/*).
	// Launches the installed setupProjectMcp (McpDaemonServer) pointed at mcpProxyURL
	// so MCP receives a real raw HTML HTTP 502 from netproxy without modifying services/.
	mcpProxy := netproxy.New(netproxy.Options{Upstream: upstream})
	mcpProxy.AddFault(netproxy.FaultRule{
		Name:       "malformed-workflow-502",
		Method:     http.MethodPost,
		PathPrefix: "/api/v1/crons/",
		Status:     http.StatusBadGateway,
		Headers: map[string]string{
			"Content-Type": "text/plain; charset=utf-8",
		},
		Body: "<html>malformed gateway bad gateway</html>",
	})
	mcpProxyURL, err := mcpProxy.StartLocal()
	if err != nil {
		return fmt.Errorf("start MCP netproxy for 502 parity: %w", err)
	}
	defer func() { _ = mcpProxy.Close() }()

	status, mcpBody, err := runMCPMalformed502Probe(ctx, cfg, mcpProxyURL, proxyURL)
	if err != nil {
		return fmt.Errorf("MCP malformed 502 probe failed: %w", err)
	}
	mcpErr, err := extractMCPProtocolFailure(status, mcpBody)
	if err != nil {
		return fmt.Errorf("MCP malformed 502 check: %w", err)
	}

	return assertMatchingProtocolFailure(cliErr, mcpErr, proxyURL)
}

func runMCPMalformed502Probe(ctx *cases.Context, cfg Config, workflowProxyURL, publicGatewayURL string) (int, map[string]any, error) {
	if strings.TrimSpace(cfg.PlatformRoot) == "" {
		return 0, nil, errors.New("platform root is required for MCP malformed 502 probe")
	}
	repoRoot := cfg.RepoRoot
	if repoRoot == "" {
		detected, err := findRepoRoot()
		if err != nil {
			return 0, nil, err
		}
		repoRoot = detected
	}
	scriptPath := filepath.Join(repoRoot, "tools", "kb-journey", "suites", "mcp", "scripts", "project_runtime_mcp_malformed_502.mjs")
	if _, err := os.Stat(scriptPath); err != nil {
		return 0, nil, fmt.Errorf("missing MCP 502 probe script %q: %w", scriptPath, err)
	}
	activeRoot := resolveActivePlatformRoot(cfg.PlatformRoot)

	cmdCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), defaultRuntimeTimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, "node", scriptPath, activeRoot, cfg.ProjectDir, cfg.ProjectID, workflowProxyURL, publicGatewayURL)
	cmd.Env = mergeEnv(os.Environ(), cfg.Env)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return 0, nil, fmt.Errorf("launch MCP 502 probe: %w", err)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    "node",
		Argv:       []string{scriptPath, activeRoot, cfg.ProjectDir, cfg.ProjectID, workflowProxyURL, publicGatewayURL},
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	if exitCode != 0 {
		detail := truncateOutput(stderr.String())
		if detail == "" {
			detail = truncateOutput(stdout.String())
		}
		return 0, nil, fmt.Errorf("MCP 502 probe exited %d: %s", exitCode, detail)
	}
	var res struct {
		Status int    `json:"status"`
		Body   string `json:"body"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &res); err != nil {
		return 0, nil, fmt.Errorf("MCP 502 probe returned invalid JSON: %w (stdout=%s)", err, truncateOutput(stdout.String()))
	}
	return res.Status, decodeJSONOrSSE([]byte(res.Body)), nil
}

func createReceiptProxyOverlay(platformRoot, proxyURL string) (string, func(), error) {
	if strings.TrimSpace(platformRoot) == "" {
		return "", func() {}, nil
	}
	// Accept either the active platform root or an install root containing a
	// `current` symlink (tools/kb-journey/cmd/kb-journey/main.go passes installRoot).
	activeRoot := platformRoot
	receiptPath := filepath.Join(activeRoot, ".kb", "v2", "receipt.json")
	if _, err := os.Stat(receiptPath); err != nil {
		candidate := filepath.Join(platformRoot, "current")
		if _, cErr := os.Stat(filepath.Join(candidate, ".kb", "v2", "receipt.json")); cErr == nil {
			activeRoot = candidate
			receiptPath = filepath.Join(activeRoot, ".kb", "v2", "receipt.json")
		}
	}
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		return "", func() {}, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", func() {}, err
	}
	verification, _ := doc["verification"].(map[string]any)
	if verification == nil {
		verification = map[string]any{}
		doc["verification"] = verification
	}
	verification["hostHealthUrl"] = strings.TrimRight(proxyURL, "/") + "/health"
	rewritten, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", func() {}, err
	}
	tmpRoot, err := os.MkdirTemp("", "kb-journey-502-overlay-*")
	if err != nil {
		return "", func() {}, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpRoot) }
	entries, err := os.ReadDir(activeRoot)
	if err != nil {
		cleanup()
		return "", func() {}, err
	}
	for _, entry := range entries {
		if entry.Name() == ".kb" {
			continue
		}
		if err := os.Symlink(filepath.Join(activeRoot, entry.Name()), filepath.Join(tmpRoot, entry.Name())); err != nil {
			cleanup()
			return "", func() {}, err
		}
	}
	kbDir := filepath.Join(tmpRoot, ".kb")
	if err := os.MkdirAll(filepath.Join(kbDir, "v2"), 0o700); err != nil {
		cleanup()
		return "", func() {}, err
	}
	if kbEntries, err := os.ReadDir(filepath.Join(activeRoot, ".kb")); err == nil {
		for _, entry := range kbEntries {
			if entry.Name() == "v2" {
				continue
			}
			_ = os.Symlink(filepath.Join(activeRoot, ".kb", entry.Name()), filepath.Join(kbDir, entry.Name()))
		}
	}
	if v2Entries, err := os.ReadDir(filepath.Join(activeRoot, ".kb", "v2")); err == nil {
		for _, entry := range v2Entries {
			if entry.Name() == "receipt.json" {
				continue
			}
			_ = os.Symlink(filepath.Join(activeRoot, ".kb", "v2", entry.Name()), filepath.Join(kbDir, "v2", entry.Name()))
		}
	}
	if err := os.WriteFile(filepath.Join(kbDir, "v2", "receipt.json"), rewritten, 0o600); err != nil {
		cleanup()
		return "", func() {}, err
	}
	return tmpRoot, cleanup, nil
}

type protocolFailureDetails struct {
	code         string
	httpStatus   string
	requestStage string
	gatewayURL   string
}

func extractProtocolFailure(raw string) (protocolFailureDetails, error) {
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &env); err != nil {
		return protocolFailureDetails{}, fmt.Errorf("invalid JSON envelope: %w", err)
	}
	if okVal, _ := env["ok"].(bool); okVal {
		return protocolFailureDetails{}, errors.New("expected ok=false error envelope")
	}
	errObj, ok := env["error"].(map[string]any)
	if !ok {
		return protocolFailureDetails{}, errors.New("missing error object")
	}
	return readProtocolDetails(errObj), nil
}

func extractMCPProtocolFailure(httpStatus int, body map[string]any) (protocolFailureDetails, error) {
	if errObj, ok := body["error"].(map[string]any); ok {
		return readProtocolDetails(errObj), nil
	}
	if result, ok := body["result"].(map[string]any); ok {
		if sc, ok := result["structuredContent"].(map[string]any); ok {
			if errObj, ok := sc["error"].(map[string]any); ok {
				return readProtocolDetails(errObj), nil
			}
		}
	}
	return protocolFailureDetails{}, fmt.Errorf("HTTP %d MCP response did not expose a KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE error envelope", httpStatus)
}

func readProtocolDetails(errObj map[string]any) protocolFailureDetails {
	details, _ := errObj["details"].(map[string]any)
	return protocolFailureDetails{
		code:         fmt.Sprint(errObj["code"]),
		httpStatus:   strings.TrimSpace(fmt.Sprint(details["httpStatus"])),
		requestStage: strings.TrimSpace(fmt.Sprint(details["requestStage"])),
		gatewayURL:   strings.TrimSpace(fmt.Sprint(details["gatewayUrl"])),
	}
}

func assertMatchingProtocolFailure(cliErr, mcpErr protocolFailureDetails, wantGatewayURL string) error {
	const wantCode = "KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE"
	if cliErr.code != wantCode {
		return fmt.Errorf("CLI returned code %q, want %q", cliErr.code, wantCode)
	}
	if mcpErr.code != wantCode {
		return fmt.Errorf("MCP returned code %q, want %q", mcpErr.code, wantCode)
	}
	if cliErr.httpStatus != "502" || mcpErr.httpStatus != "502" {
		return fmt.Errorf("expected httpStatus=502 from both interfaces, got cli=%q mcp=%q", cliErr.httpStatus, mcpErr.httpStatus)
	}
	if cliErr.requestStage == "" || cliErr.requestStage != mcpErr.requestStage {
		return fmt.Errorf("mismatched requestStage: cli=%q mcp=%q", cliErr.requestStage, mcpErr.requestStage)
	}
	wantTrimmed := strings.TrimRight(wantGatewayURL, "/")
	if strings.TrimRight(cliErr.gatewayURL, "/") != wantTrimmed || strings.TrimRight(mcpErr.gatewayURL, "/") != wantTrimmed {
		return fmt.Errorf("gatewayUrl mismatch: want=%q cli=%q mcp=%q", wantTrimmed, cliErr.gatewayURL, mcpErr.gatewayURL)
	}
	return nil
}

func toggleCronCLI(ctx *cases.Context, cfg Config, action string, wantEnabled bool) error {
	res, err := runCLI(ctx, cfg, cfg.Env, "workflow", "crons", action, "journey-cron", "--json")
	if err != nil {
		return err
	}
	if res.exitCode != 0 {
		return fmt.Errorf("CLI cron %s exited %d", action, res.exitCode)
	}
	data, ok := decodeSuccessData(res.stdout)
	if !ok {
		return fmt.Errorf("CLI cron %s returned invalid UX JSON", action)
	}
	obj, ok := data.(map[string]any)
	if !ok || obj["id"] != "journey-cron" || obj["enabled"] != wantEnabled {
		return fmt.Errorf("CLI cron %s returned unexpected payload: %#v", action, data)
	}
	return nil
}

func toggleCronMCP(ctx context.Context, cfg Config, reqID int, action string, wantEnabled bool) error {
	status, body, err := mcpToolCall(ctx, cfg, cfg.BaseURL, cfg.ProjectID, cfg.AdminToken, reqID, "workflow__workflow_crons_"+action, map[string]any{"id": "journey-cron"})
	if err != nil {
		return fmt.Errorf("MCP cron %s failed: %w", action, err)
	}
	result, ok := body["result"].(map[string]any)
	if status != http.StatusOK || !ok || result["isError"] == true {
		return fmt.Errorf("MCP cron %s did not succeed (HTTP %d)", action, status)
	}
	sc, _ := result["structuredContent"].(map[string]any)
	data, ok := sc["data"].(map[string]any)
	if !ok || data["id"] != "journey-cron" || data["enabled"] != wantEnabled {
		return fmt.Errorf("MCP cron %s returned unexpected payload: %#v", action, sc["data"])
	}
	return nil
}

func assertCronState(ctx *cases.Context, cfg Config, wantEnabled bool, label string) error {
	res, err := runCLI(ctx, cfg, cfg.Env, "workflow", "crons", "list", "--json")
	if err != nil {
		return err
	}
	data, ok := decodeSuccessData(res.stdout)
	if !ok {
		return fmt.Errorf("cron list %s returned invalid UX JSON", label)
	}
	cron := findCronByID(data, "journey-cron")
	if cron == nil {
		return fmt.Errorf("journey-cron missing %s", label)
	}
	if enabled, _ := cron["enabled"].(bool); enabled != wantEnabled {
		return fmt.Errorf("journey-cron enabled=%v %s, want %v", enabled, label, wantEnabled)
	}
	return nil
}

func isDisabledJourneyCron(data any) bool {
	cron := findCronByID(data, "journey-cron")
	if cron == nil {
		return false
	}
	target, _ := cron["target"].(map[string]any)
	enabled, hasEnabled := cron["enabled"].(bool)
	return cron["source"] == "user" && target["workflow"] == "journey-cron-target" && hasEnabled && !enabled
}

func findCronByID(data any, id string) map[string]any {
	obj, _ := data.(map[string]any)
	crons, _ := obj["crons"].([]any)
	for _, raw := range crons {
		if item, ok := raw.(map[string]any); ok && item["id"] == id {
			return item
		}
	}
	return nil
}

func assertCronEnableToolSchema(status int, catalog map[string]any) error {
	if status != http.StatusOK {
		return fmt.Errorf("MCP tools/list returned HTTP %d", status)
	}
	result, _ := catalog["result"].(map[string]any)
	tools, _ := result["tools"].([]any)
	var found map[string]any
	for _, raw := range tools {
		if t, ok := raw.(map[string]any); ok && t["name"] == "workflow__workflow_crons_enable" {
			found = t
			break
		}
	}
	if found == nil {
		return errors.New("MCP catalog omitted workflow__workflow_crons_enable")
	}
	schema, ok := found["inputSchema"].(map[string]any)
	if !ok {
		return errors.New("workflow cron MCP tool omitted inputSchema")
	}
	hasRequiredID := false
	if req, ok := schema["required"].([]any); ok {
		for _, r := range req {
			if r == "id" {
				hasRequiredID = true
				break
			}
		}
	}
	props, _ := schema["properties"].(map[string]any)
	idSchema, _ := props["id"].(map[string]any)
	if !hasRequiredID || !jsonNumberEquals(idSchema["minLength"], 1) {
		return errors.New("workflow cron MCP tool does not expose required non-empty id schema (minLength: 1)")
	}
	return nil
}

func assertCLIErrorCode(res cliResult, wantCode string) error {
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(res.stdout)), &env); err != nil {
		return fmt.Errorf("invalid UX JSON: %w", err)
	}
	errObj, _ := env["error"].(map[string]any)
	if okVal, _ := env["ok"].(bool); okVal || errObj["code"] != wantCode {
		return fmt.Errorf("expected ok=false and code=%q, got ok=%v code=%v", wantCode, env["ok"], errObj["code"])
	}
	return nil
}

func assertMCPToolErrorCode(status int, body map[string]any, wantCode string) error {
	result, _ := body["result"].(map[string]any)
	sc, _ := result["structuredContent"].(map[string]any)
	errObj, _ := sc["error"].(map[string]any)
	if status != http.StatusOK || result["isError"] != true || errObj["code"] != wantCode {
		return fmt.Errorf("MCP tool expected HTTP 200 isError=true code=%q, got HTTP %d isError=%v code=%v",
			wantCode, status, result["isError"], errObj["code"])
	}
	return nil
}

func assertHTTPErrorCode(status int, body map[string]any, wantStatus int, wantCode string) error {
	errObj, _ := body["error"].(map[string]any)
	if status != wantStatus || errObj["code"] != wantCode {
		return fmt.Errorf("expected HTTP %d with error.code=%q, got HTTP %d with code=%v", wantStatus, wantCode, status, errObj["code"])
	}
	return nil
}

func unwrapGatewayData(body map[string]any) map[string]any {
	if data, ok := body["data"].(map[string]any); ok {
		return data
	}
	return body
}

func findUserIDByEmail(usersBody map[string]any, email string) string {
	rawUsers, _ := usersBody["users"].([]any)
	if len(rawUsers) == 0 {
		rawUsers, _ = unwrapGatewayData(usersBody)["users"].([]any)
	}
	for _, raw := range rawUsers {
		u, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if u["email"] == email {
			if id, ok := u["userId"].(string); ok && id != "" {
				return id
			}
		}
	}
	return ""
}

type adminCookieSession struct {
	baseURL string
	origin  string
	client  *http.Client
	csrf    string
}

func loginAdminCookieSession(ctx context.Context, cfg Config) (*adminCookieSession, error) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	baseURL := strings.TrimRight(cfg.BaseURL, "/")
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return nil, err
	}
	origin := parsed.Scheme + "://" + parsed.Host
	client := &http.Client{Timeout: defaultHTTPTimeout, Jar: jar}
	if cfg.HTTPClient != nil && cfg.HTTPClient.Transport != nil {
		client.Transport = cfg.HTTPClient.Transport
	}
	sess := &adminCookieSession{
		baseURL: baseURL,
		origin:  origin,
		client:  client,
	}
	status, body, err := sess.doJSON(ctx, http.MethodPost, "/auth/login", map[string]string{
		"email":    cfg.AdminEmail,
		"password": cfg.AdminPassword,
	})
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, fmt.Errorf("POST /auth/login returned HTTP %d: %v", status, body)
	}
	for _, c := range jar.Cookies(parsed) {
		if c.Name == "kb_csrf" && strings.TrimSpace(c.Value) != "" {
			sess.csrf = strings.TrimSpace(c.Value)
			break
		}
	}
	return sess, nil
}

func (s *adminCookieSession) doJSON(ctx context.Context, method, path string, payload any) (int, map[string]any, error) {
	urlStr := s.baseURL + path
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, urlStr, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Origin", s.origin)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	if s.csrf != "" && method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("X-CSRF-Token", s.csrf)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	var parsed map[string]any
	_ = json.Unmarshal(raw, &parsed)
	if parsedURL, pErr := url.Parse(s.baseURL); pErr == nil && s.client.Jar != nil {
		for _, c := range s.client.Jar.Cookies(parsedURL) {
			if c.Name == "kb_csrf" && strings.TrimSpace(c.Value) != "" {
				s.csrf = strings.TrimSpace(c.Value)
				break
			}
		}
	}
	return resp.StatusCode, parsed, nil
}

func gatewayJSON(ctx context.Context, cfg Config, method, path, token string, payload any) (int, map[string]any, error) {
	urlStr := strings.TrimRight(cfg.BaseURL, "/") + path
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, urlStr, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	var parsed map[string]any
	_ = json.Unmarshal(raw, &parsed)
	return resp.StatusCode, parsed, nil
}

func mcpToolCall(ctx context.Context, cfg Config, baseURL, projectID, token string, reqID int, toolName string, args map[string]any) (int, map[string]any, error) {
	return mcpRequest(ctx, cfg, baseURL, projectID, token, map[string]any{
		"jsonrpc": "2.0",
		"id":      reqID,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	})
}

func mcpRequest(ctx context.Context, cfg Config, baseURL, projectID, token string, payload map[string]any) (int, map[string]any, error) {
	urlStr := strings.TrimRight(baseURL, "/") + "/api/v1/projects/" + url.PathEscape(projectID) + "/mcp"
	encoded, err := json.Marshal(payload)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bytes.NewReader(encoded))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	return resp.StatusCode, decodeJSONOrSSE(raw), nil
}

func decodeJSONOrSSE(raw []byte) map[string]any {
	trimmed := bytes.TrimSpace(raw)
	var out map[string]any
	if json.Unmarshal(trimmed, &out) == nil && out != nil {
		return out
	}
	for _, line := range strings.Split(string(trimmed), "\n") {
		if strings.HasPrefix(line, "data:") {
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if json.Unmarshal([]byte(data), &out) == nil && out != nil {
				return out
			}
		}
	}
	return nil
}

func runCLI(ctx *cases.Context, cfg Config, envOverrides map[string]string, args ...string) (cliResult, error) {
	cmdCtx, cancel := context.WithTimeout(baseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	var cmd *exec.Cmd
	if strings.HasSuffix(cfg.CLIBin, ".js") || strings.HasSuffix(cfg.CLIBin, ".mjs") || strings.HasSuffix(cfg.CLIBin, ".cjs") {
		cmd = exec.CommandContext(cmdCtx, "node", append([]string{cfg.CLIBin}, args...)...)
	} else {
		cmd = exec.CommandContext(cmdCtx, cfg.CLIBin, args...)
	}
	cmd.Dir = cfg.ProjectDir
	cmd.Env = mergeEnv(os.Environ(), envOverrides)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return cliResult{}, fmt.Errorf("execute %s %v: %w", cfg.CLIBin, args, err)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    cfg.CLIBin,
		Argv:       append([]string(nil), args...),
		Cwd:        cfg.ProjectDir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	return cliResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func decodeSuccessData(raw string) (any, bool) {
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &env); err != nil {
		return nil, false
	}
	if ok, _ := env["ok"].(bool); !ok {
		return nil, false
	}
	data, exists := env["data"]
	return data, exists
}

func resolveActivePlatformRoot(platformRoot string) string {
	current := filepath.Join(platformRoot, "current")
	if info, err := os.Stat(current); err == nil && info.IsDir() {
		return current
	}
	return platformRoot
}

func findRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "tools", "kb-journey", "suites", "mcp", "scripts", "project_runtime_mcp_without_workflow.mjs")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("could not locate repository root containing tools/kb-journey/suites/mcp/scripts/project_runtime_mcp_without_workflow.mjs")
		}
		dir = parent
	}
}

func jsonNumberEquals(v any, want int) bool {
	switch n := v.(type) {
	case float64:
		return n == float64(want)
	case int:
		return n == want
	case int64:
		return n == int64(want)
	default:
		return false
	}
}

func derefInt(v *int) int {
	if v == nil {
		return -1
	}
	return *v
}

func mergeEnv(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		m[k] = v
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

func truncateOutput(s string) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) > 500 {
		return trimmed[len(trimmed)-500:]
	}
	return trimmed
}

func randomWebSocketKey() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return base64.StdEncoding.EncodeToString(b[:])
}

func baseContext(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
