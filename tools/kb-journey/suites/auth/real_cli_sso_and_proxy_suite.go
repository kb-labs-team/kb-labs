// Package auth implements real binary-backed Go Journey suites for custom
// authentication adapters, RFC 8252/8628 CLI SSO, trusted reverse-proxy CIDR
// boundaries, transactional identity provisioning, break-glass recovery,
// live SSE/WS revocation, and workflow authority continuity.
package auth

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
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
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	defaultAuthCLITimeout = 60 * time.Second
	defaultAuthHTTPTime   = 15 * time.Second
)

var (
	authorizeURLRe = regexp.MustCompile(`https?://[^\s]+/auth/oauth/[^\s]+`)
	userCodeRe     = regexp.MustCompile(`enter code:\s*([A-Z0-9-]+)`)
)

// AuthCLISSOAndProxyConfig configures the auth-cli-sso-and-proxy Go Journey suite.
type AuthCLISSOAndProxyConfig struct {
	RepoRoot   string
	CLIScript  string
	HarnessJS  string
	CLITimeout time.Duration
	Env        map[string]string
}

type cliProxyHarnessInfo struct {
	Ready               bool   `json:"ready"`
	GatewayURL          string `json:"gatewayUrl"`
	UntrustedGatewayURL string `json:"untrustedGatewayUrl"`
	TrustedProxyURL     string `json:"trustedProxyUrl"`
	ControlURL          string `json:"controlUrl"`
	PlatformRoot        string `json:"platformRoot"`
	DBPath              string `json:"dbPath"`
	TenantID            string `json:"tenantId"`
	OwnerEmail          string `json:"ownerEmail"`
	OwnerPassword       string `json:"ownerPassword"`
	LDAPUsername        string `json:"ldapUsername"`
	LDAPPassword        string `json:"ldapPassword"`
	LDAPOtp             string `json:"ldapOtp"`
	SSOUserEmail        string `json:"ssoUserEmail"`
	SSOUserExtID        string `json:"ssoUserExtId"`
	ProxyUserEmail      string `json:"proxyUserEmail"`
	ProxyUserExtID      string `json:"proxyUserExtId"`
}

type cliProxySession struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	info   cliProxyHarnessInfo
	stderr *bytes.Buffer
	once   sync.Once
}

func (s *cliProxySession) close() {
	s.once.Do(func() {
		if s.info.ControlURL != "" {
			req, err := http.NewRequest(http.MethodPost, s.info.ControlURL+"/shutdown", nil)
			if err == nil {
				c := &http.Client{Timeout: 3 * time.Second}
				if resp, doErr := c.Do(req); doErr == nil {
					_ = resp.Body.Close()
				}
			}
		}
		done := make(chan struct{})
		go func() {
			_ = s.cmd.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			s.cancel()
			<-done
		}
	})
}

// NewAuthCLISSOAndProxySuite returns the real binary-backed Go Journey suite
// `"auth-cli-sso-and-proxy"` claiming 7 steps:
// S-398.4, S-398.5, S-398.6, S-398.11, S-398.12, S-398.13, S-398.17.
func NewAuthCLISSOAndProxySuite(cfg AuthCLISSOAndProxyConfig) *cases.Suite {
	resolved := normalizeAuthCLIConfig(cfg)
	suite := cases.NewSuite("auth-cli-sso-and-proxy")

	suite.Step("RFC 8252 CLI loopback SSO with PKCE S256, consent, and one-time exchange", []string{"S-398.4"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runCLISSO8252Positive(ctx, resolved, h)
		})
	})

	suite.Step("PAT login via --token-stdin and KB_API_TOKEN with IAM mutation denial", []string{"S-398.5"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runPATTokenStdinAndEnv(ctx, resolved, h)
		})
	})

	suite.Step("dual-listener reverse proxy CIDR trust vs spoofed X-Forwarded-For", []string{"S-398.6"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runDualListenerProxyCIDRTrust(ctx, h)
		})
	})

	suite.Step("RFC 8252 loopback negative cases and clean listener shutdown", []string{"S-398.11"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runCLISSO8252Negatives(ctx, resolved, h)
		})
	})

	suite.Step("RFC 8628 device flow with slow_down, rate limit, denial, expiry, and approval", []string{"S-398.12"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runRFC8628DeviceFlow(ctx, resolved, h)
		})
	})

	suite.Step("malformed proxy assertion headers rejected through trusted proxy peer", []string{"S-398.13"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runMalformedProxyHeaders(ctx, h)
		})
	})

	suite.Step("CLI custom provider corp-ldap stdin login with zero secret leakage", []string{"S-398.17"}, func(ctx *cases.Context) error {
		return withCLIProxyHarness(ctx, resolved, func(h *cliProxySession) error {
			return runCLICorpLDAPStdin(ctx, resolved, h)
		})
	})

	return suite
}

func normalizeAuthCLIConfig(cfg AuthCLISSOAndProxyConfig) AuthCLISSOAndProxyConfig {
	out := cfg
	if strings.TrimSpace(out.RepoRoot) == "" {
		if root, err := detectAuthRepoRoot(); err == nil {
			out.RepoRoot = root
		}
	}
	if strings.TrimSpace(out.CLIScript) == "" && out.RepoRoot != "" {
		out.CLIScript = filepath.Join(out.RepoRoot, "cli", "bin", "dist", "bin.js")
	}
	if strings.TrimSpace(out.HarnessJS) == "" && out.RepoRoot != "" {
		out.HarnessJS = filepath.Join(out.RepoRoot, "tools", "kb-journey", "suites", "auth", "testdata", "cli_sso_proxy_harness.mjs")
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultAuthCLITimeout
	}
	return out
}

func withCLIProxyHarness(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, fn func(*cliProxySession) error) error {
	if _, err := os.Stat(cfg.HarnessJS); err != nil {
		return fmt.Errorf("missing auth CLI/proxy harness %q: %w", cfg.HarnessJS, err)
	}
	if _, err := os.Stat(cfg.CLIScript); err != nil {
		return fmt.Errorf("missing built CLI binary %q: %w", cfg.CLIScript, err)
	}
	hCtx, cancel := context.WithCancel(safeBaseContext(ctx.Ctx))
	cmd := exec.CommandContext(hCtx, "node", cfg.HarnessJS)
	cmd.Env = mergeEnvSlice(os.Environ(), cfg.Env)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		cancel()
		return fmt.Errorf("start auth CLI/proxy harness: %w", err)
	}
	reader := bufio.NewReader(stdout)
	line, err := reader.ReadString('\n')
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("read harness readiness line: %w (stderr=%s)", err, trimOut(stderr.String()))
	}
	var info cliProxyHarnessInfo
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &info); err != nil || !info.Ready {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("invalid harness readiness payload %q (stderr=%s)", line, trimOut(stderr.String()))
	}
	sess := &cliProxySession{cmd: cmd, cancel: cancel, info: info, stderr: &stderr}
	defer sess.close()
	return fn(sess)
}

func makeIsolatedCLIHome(baseLabel string) (homeDir, projDir string, cleanup func(), err error) {
	root, err := os.MkdirTemp("", "kb-auth-"+baseLabel+"-*")
	if err != nil {
		return "", "", nil, err
	}
	homeDir = filepath.Join(root, "home")
	projDir = filepath.Join(root, "proj")
	if err := os.MkdirAll(homeDir, 0o700); err != nil {
		_ = os.RemoveAll(root)
		return "", "", nil, err
	}
	if err := os.MkdirAll(filepath.Join(projDir, ".kb"), 0o700); err != nil {
		_ = os.RemoveAll(root)
		return "", "", nil, err
	}
	if err := os.WriteFile(filepath.Join(projDir, ".kb", "kb.config.json"), []byte("{}\n"), 0o600); err != nil {
		_ = os.RemoveAll(root)
		return "", "", nil, err
	}
	return homeDir, projDir, func() { _ = os.RemoveAll(root) }, nil
}

type authCLIResult struct {
	exitCode int
	stdout   string
	stderr   string
}

func execNodeCLI(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, homeDir, projDir, stdinData string, extraEnv map[string]string, args ...string) (authCLIResult, error) {
	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	argv := append([]string{cfg.CLIScript}, args...)
	cmd := exec.CommandContext(cmdCtx, "node", argv...)
	cmd.Dir = projDir
	envOverrides := map[string]string{
		"HOME":               homeDir,
		"KB_PLATFORM_ROOT":   projDir,
		"KB_PROJECT_ROOT":    projDir,
		"KB_AUTH_NO_BROWSER": "1",
		"KB_HEADLESS":        "1",
		"NO_COLOR":           "1",
	}
	for k, v := range cfg.Env {
		envOverrides[k] = v
	}
	for k, v := range extraEnv {
		envOverrides[k] = v
	}
	cmd.Env = mergeEnvSlice(os.Environ(), envOverrides)
	if stdinData != "" {
		cmd.Stdin = strings.NewReader(stdinData)
	}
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
			return authCLIResult{}, fmt.Errorf("run CLI %v: %w", args, err)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    "node",
		Argv:       argv,
		Cwd:        projDir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     trimOut(stdout.String()),
		Stderr:     trimOut(stderr.String()),
	})
	return authCLIResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func runCLISSO8252Positive(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, h *cliProxySession) error {
	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("sso-ok")
	if err != nil {
		return err
	}
	defer cleanup()

	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	argv := []string{cfg.CLIScript, "auth", "login", "--gateway-url", h.info.GatewayURL, "--sso", "--provider", "corp-sso", "--json"}
	cmd := exec.CommandContext(cmdCtx, "node", argv...)
	cmd.Dir = projDir
	cmd.Env = mergeEnvSlice(os.Environ(), map[string]string{
		"HOME":               homeDir,
		"KB_PLATFORM_ROOT":   projDir,
		"KB_PROJECT_ROOT":    projDir,
		"KB_AUTH_NO_BROWSER": "1",
		"KB_HEADLESS":        "1",
		"NO_COLOR":           "1",
	})
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	var stdout, stderrBuf bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start kb auth login --sso: %w", err)
	}

	authURLCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stderrPipe)
		for sc.Scan() {
			line := sc.Text()
			stderrBuf.WriteString(line + "\n")
			if m := authorizeURLRe.FindString(line); m != "" {
				select {
				case authURLCh <- m:
				default:
				}
			}
		}
	}()

	var authorizeURL string
	select {
	case authorizeURL = <-authURLCh:
	case <-time.After(20 * time.Second):
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("timed out waiting for CLI SSO authorize URL (stderr=%s)", trimOut(stderrBuf.String()))
	}

	jar, _ := cookiejar.New(nil)
	noRedirect := &http.Client{
		Jar:     jar,
		Timeout: defaultAuthHTTPTime,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// Browser hits Gateway authorize URL -> 302 to IdP
	resp, err := noRedirect.Get(authorizeURL)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("GET authorizeUrl: %w", err)
	}
	idpLoc := resp.Header.Get("Location")
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusFound || idpLoc == "" {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("expected 302 to IdP from authorizeUrl, got %d loc=%q", resp.StatusCode, idpLoc)
	}
	idpParsed, _ := url.Parse(idpLoc)
	state := idpParsed.Query().Get("state")

	// Browser completes IdP callback using the canonical /api/auth/oauth/... path
	cbURL := fmt.Sprintf("%s/api/auth/oauth/corp-sso/callback?code=%s&state=%s",
		h.info.GatewayURL, url.QueryEscape("valid-idp-code:ivanov"), url.QueryEscape(state))
	resp, err = noRedirect.Get(cbURL)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("GET oauth callback: %w", err)
	}
	consentLoc := resp.Header.Get("Location")
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusFound || !strings.Contains(consentLoc, "/auth/cli/sso/consent?consentId=") {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("expected redirect to CLI consent page, got %d loc=%q", resp.StatusCode, consentLoc)
	}
	consentURL := consentLoc
	if strings.HasPrefix(consentURL, "/") {
		consentURL = h.info.GatewayURL + consentURL
	}
	consentParsed, _ := url.Parse(consentURL)
	consentID := consentParsed.Query().Get("consentId")

	// Verify consent HTML explicitly names authenticated user / CLI session
	resp, err = noRedirect.Get(consentURL)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	consentHTML, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(consentHTML), "Authorize CLI Session") {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("expected 200 consent HTML, got %d", resp.StatusCode)
	}

	// Approve consent with CSRF header + same-origin metadata (Wave R2 H1)
	gwParsed, _ := url.Parse(h.info.GatewayURL)
	csrf := cookieValue(jar.Cookies(gwParsed), "kb_csrf")
	approveBody, _ := json.Marshal(map[string]string{"consentId": consentID, "decision": "approve"})
	approveReq, _ := http.NewRequest(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/consent", bytes.NewReader(approveBody))
	approveReq.Header.Set("Content-Type", "application/json")
	approveReq.Header.Set("X-CSRF-Token", csrf)
	approveReq.Header.Set("Origin", h.info.GatewayURL)
	approveReq.Header.Set("Sec-Fetch-Site", "same-origin")
	resp, err = noRedirect.Do(approveReq)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	approveRaw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("consent approve returned %d: %s", resp.StatusCode, string(approveRaw))
	}
	var approveResp struct {
		Data struct {
			RedirectTo string `json:"redirectTo"`
		} `json:"data"`
		RedirectTo string `json:"redirectTo"`
	}
	_ = json.Unmarshal(approveRaw, &approveResp)
	redirectTo := approveResp.Data.RedirectTo
	if redirectTo == "" {
		redirectTo = approveResp.RedirectTo
	}
	redirParsed, err := url.Parse(redirectTo)
	if err != nil || redirParsed.Query().Get("code") == "" {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("invalid consent redirectTo %q", redirectTo)
	}
	for _, forbidden := range []string{"access_token", "refresh_token", "id_token", "token"} {
		if redirParsed.Query().Has(forbidden) {
			cancel()
			_ = cmd.Wait()
			return fmt.Errorf("loopback redirect leaked forbidden token param %q", forbidden)
		}
	}

	// Deliver one-time code to the REAL CLI loopback listener
	resp, err = noRedirect.Get(redirectTo)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("GET CLI loopback callback: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("CLI loopback callback returned %d", resp.StatusCode)
	}

	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("kb auth login --sso failed: %w (stdout=%s stderr=%s)", err, trimOut(stdout.String()), trimOut(stderrBuf.String()))
	}

	// Verify loopback listener closed immediately after exchange
	if _, err := (&http.Client{Timeout: 500 * time.Millisecond}).Get(redirectTo); err == nil {
		return errors.New("CLI loopback listener stayed open after exchange completed")
	}

	// Verify saved CLI session works via GET /auth/me
	statusRes, err := execNodeCLI(ctx, cfg, homeDir, projDir, "", nil, "auth", "status", "--json")
	if err != nil || statusRes.exitCode != 0 {
		return fmt.Errorf("kb auth status after SSO failed: exit=%d err=%v out=%s", statusRes.exitCode, err, trimOut(statusRes.stdout))
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    "node",
		Argv:       argv,
		Cwd:        projDir,
		StartedAt:  time.Now().UTC(),
		FinishedAt: time.Now().UTC(),
		ExitCode:   0,
		Stdout:     trimOut(stdout.String()),
	})
	return nil
}

func runPATTokenStdinAndEnv(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, h *cliProxySession) error {
	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("pat")
	if err != nil {
		return err
	}
	defer cleanup()

	jar, csrf, err := browserPasswordLogin(h.info.GatewayURL, h.info.OwnerEmail, h.info.OwnerPassword)
	if err != nil {
		return err
	}

	// Mint a real kbl_pat_* token from the human browser session
	status, body, err := doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/tokens", map[string]any{
		"name": "journey-cli-pat",
	}, map[string]string{
		"X-CSRF-Token":   csrf,
		"Origin":         h.info.GatewayURL,
		"Sec-Fetch-Site": "same-origin",
	})
	if err != nil || status != http.StatusCreated {
		return fmt.Errorf("mint PAT failed: status=%d err=%v body=%v", status, err, body)
	}
	data := unwrapJSONData(body)
	patToken, _ := data["token"].(string)
	if !strings.HasPrefix(patToken, "kbl_pat_") {
		return fmt.Errorf("expected kbl_pat_* token, got prefix %q", safePrefix(patToken))
	}

	// 1. CLI --token-stdin (zero secret leakage in stdout/stderr/JSON)
	loginRes, err := execNodeCLI(ctx, cfg, homeDir, projDir, patToken+"\n", nil,
		"auth", "login", "--gateway-url", h.info.GatewayURL, "--token-stdin", "--json")
	if err != nil || loginRes.exitCode != 0 {
		return fmt.Errorf("kb auth login --token-stdin failed: exit=%d err=%v stderr=%s", loginRes.exitCode, err, trimOut(loginRes.stderr))
	}
	if strings.Contains(loginRes.stdout, patToken) || strings.Contains(loginRes.stderr, patToken) {
		return errors.New("INV-08 violation: raw PAT leaked in CLI stdout or stderr")
	}

	// 2. KB_API_TOKEN env var authorizes GET /auth/me via CLI and direct API
	statusRes, err := execNodeCLI(ctx, cfg, homeDir, projDir, "", map[string]string{
		"KB_API_TOKEN":   patToken,
		"KB_GATEWAY_URL": h.info.GatewayURL,
	}, "auth", "status", "--json")
	if err != nil || statusRes.exitCode != 0 {
		return fmt.Errorf("kb auth status with KB_API_TOKEN failed: exit=%d err=%v", statusRes.exitCode, err)
	}

	meStatus, _, err := doBearerJSON(http.MethodGet, h.info.GatewayURL+"/auth/me", patToken, nil)
	if err != nil || meStatus != http.StatusOK {
		return fmt.Errorf("GET /auth/me with PAT expected 200, got %d err=%v", meStatus, err)
	}

	// 3. Attempting IAM/token/role mutations with PAT MUST fail 403 KB_AUTH_FORBIDDEN
	for _, tc := range []struct {
		path    string
		payload map[string]any
	}{
		{"/auth/tokens", map[string]any{"name": "should-fail"}},
		{"/auth/roles", map[string]any{"slug": "should-fail", "title": "Should Fail", "scope": "organization", "permissions": []string{}}},
	} {
		mStatus, mBody, mErr := doBearerJSON(http.MethodPost, h.info.GatewayURL+tc.path, patToken, tc.payload)
		if mErr != nil {
			return mErr
		}
		if mStatus != http.StatusForbidden || extractErrCode(mBody) != "KB_AUTH_FORBIDDEN" {
			return fmt.Errorf("PAT mutation %s expected 403 KB_AUTH_FORBIDDEN, got %d code=%q", tc.path, mStatus, extractErrCode(mBody))
		}
	}
	return nil
}

func runDualListenerProxyCIDRTrust(_ *cases.Context, h *cliProxySession) error {
	assertion, err := signProxyAssertion(h.info.ControlURL, map[string]any{
		"sub":   h.info.ProxyUserExtID,
		"email": h.info.ProxyUserEmail,
		"aud":   "kb-labs-gateway",
	})
	if err != nil {
		return err
	}

	// 1. Untrusted direct peer (with spoofed X-Forwarded-For claiming trusted IP 10.200.0.1) -> 401
	untrustedStatus, untrustedBody, err := doHTTPJSON(http.MethodGet, h.info.UntrustedGatewayURL+"/auth/me", map[string]string{
		"x-auth-request-user":  h.info.ProxyUserExtID,
		"x-auth-request-email": h.info.ProxyUserEmail,
		"x-proxy-assertion":    assertion,
		"x-forwarded-for":      "10.200.0.1",
	}, nil)
	if err != nil {
		return err
	}
	if untrustedStatus != http.StatusUnauthorized || extractErrCode(untrustedBody) != "KB_AUTH_REQUIRED" {
		return fmt.Errorf("untrusted peer with spoofed XFF expected 401 KB_AUTH_REQUIRED, got %d code=%q", untrustedStatus, extractErrCode(untrustedBody))
	}

	// 2. Trusted reverse proxy peer (real socket 127.0.0.1 in trustedProxyCidrs) -> 200
	trustedStatus, trustedBody, err := doHTTPJSON(http.MethodGet, h.info.TrustedProxyURL+"/auth/me", map[string]string{
		"x-auth-request-user":  h.info.ProxyUserExtID,
		"x-auth-request-email": h.info.ProxyUserEmail,
		"x-proxy-assertion":    assertion,
	}, nil)
	if err != nil {
		return err
	}
	if trustedStatus != http.StatusOK {
		return fmt.Errorf("trusted proxy peer expected 200, got %d body=%v", trustedStatus, trustedBody)
	}
	if email, _ := unwrapJSONData(trustedBody)["email"].(string); email != h.info.ProxyUserEmail {
		return fmt.Errorf("trusted proxy /auth/me email=%q, want %q", email, h.info.ProxyUserEmail)
	}
	return nil
}

func runCLISSO8252Negatives(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, h *cliProxySession) error {
	verifierBytes := make([]byte, 32)
	_, _ = rand.Read(verifierBytes)
	verifier := base64.RawURLEncoding.EncodeToString(verifierBytes)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	// 1. Non-loopback & DNS localhost redirect URIs rejected 400
	for _, badURI := range []string{"http://evil.example:9999/callback", "http://localhost:54321/callback"} {
		st, _, err := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/start", nil, map[string]any{
			"providerId":          "corp-sso",
			"redirectUri":         badURI,
			"codeChallenge":       challenge,
			"codeChallengeMethod": "S256",
			"cliState":            "cli-state-neg-12345678",
		})
		if err != nil || st != http.StatusBadRequest {
			return fmt.Errorf("expected 400 for non-literal loopback URI %q, got %d err=%v", badURI, st, err)
		}
	}

	// Helper to run one browser IdP roundtrip up to consent page
	issueConsent := func(redirectURI, cliState, tag string) (jar *cookiejar.Jar, consentID, csrf, txID string, err error) {
		st, body, reqErr := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/start", nil, map[string]any{
			"providerId":          "corp-sso",
			"redirectUri":         redirectURI,
			"codeChallenge":       challenge,
			"codeChallengeMethod": "S256",
			"cliState":            cliState,
		})
		if reqErr != nil || st != http.StatusOK {
			return nil, "", "", "", fmt.Errorf("sso start failed: %d %v", st, reqErr)
		}
		d := unwrapJSONData(body)
		authURL, _ := d["authorizeUrl"].(string)
		txID, _ = d["txId"].(string)
		jar, _ = cookiejar.New(nil)
		client := &http.Client{
			Jar:     jar,
			Timeout: defaultAuthHTTPTime,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		resp, reqErr := client.Get(authURL)
		if reqErr != nil {
			return nil, "", "", "", reqErr
		}
		idpLoc := resp.Header.Get("Location")
		_ = resp.Body.Close()
		idpParsed, _ := url.Parse(idpLoc)
		state := idpParsed.Query().Get("state")

		resp, reqErr = client.Get(fmt.Sprintf("%s/api/auth/oauth/corp-sso/callback?code=%s&state=%s",
			h.info.GatewayURL, url.QueryEscape("valid-idp-code:"+tag), url.QueryEscape(state)))
		if reqErr != nil {
			return nil, "", "", "", reqErr
		}
		consentLoc := resp.Header.Get("Location")
		_ = resp.Body.Close()
		parsed, _ := url.Parse(consentLoc)
		gwParsed, _ := url.Parse(h.info.GatewayURL)
		return jar, parsed.Query().Get("consentId"), cookieValue(jar.Cookies(gwParsed), "kb_csrf"), txID, nil
	}

	// 2. Wrong PKCE code_verifier, mismatched loopback port, mismatched cliState — each with a FRESH approved code (T7)!
	approveFreshCode := func(redirectURI, cliState, tag string) (string, string, error) {
		jar, consentID, csrf, txID, err := issueConsent(redirectURI, cliState, tag)
		if err != nil {
			return "", "", err
		}
		st, body, err := doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/consent",
			map[string]any{"consentId": consentID, "decision": "approve"},
			map[string]string{
				"X-CSRF-Token":   csrf,
				"Origin":         h.info.GatewayURL,
				"Sec-Fetch-Site": "same-origin",
			})
		if err != nil || st != http.StatusOK {
			return "", "", fmt.Errorf("consent approve (%s) failed: %d %v", tag, st, err)
		}
		redirStr, _ := unwrapJSONData(body)["redirectTo"].(string)
		redirParsed, _ := url.Parse(redirStr)
		code := redirParsed.Query().Get("code")
		if code == "" {
			return "", "", fmt.Errorf("consent approve (%s) returned empty one-time code", tag)
		}
		return txID, code, nil
	}

	for _, tc := range []struct {
		name         string
		tag          string
		startRedir   string
		startState   string
		exchangeVer  string
		exchangeRedir string
		exchangeState string
	}{
		{
			name:          "wrong verifier",
			tag:           "neg-verifier",
			startRedir:    "http://127.0.0.1:54321/callback",
			startState:    "cli-state-neg-ver-123456",
			exchangeVer:   "wrong-pkce-verifier-value-that-does-not-match",
			exchangeRedir: "http://127.0.0.1:54321/callback",
			exchangeState: "cli-state-neg-ver-123456",
		},
		{
			name:          "mismatched port",
			tag:           "neg-port",
			startRedir:    "http://127.0.0.1:54321/callback",
			startState:    "cli-state-neg-prt-123456",
			exchangeVer:   verifier,
			exchangeRedir: "http://127.0.0.1:54322/callback",
			exchangeState: "cli-state-neg-prt-123456",
		},
		{
			name:          "mismatched cliState",
			tag:           "neg-state",
			startRedir:    "http://127.0.0.1:54321/callback",
			startState:    "cli-state-neg-sta-123456",
			exchangeVer:   verifier,
			exchangeRedir: "http://127.0.0.1:54321/callback",
			exchangeState: "wrong-cli-state-99999999",
		},
	} {
		freshTxID, freshCode, err := approveFreshCode(tc.startRedir, tc.startState, tc.tag)
		if err != nil {
			return err
		}
		exSt, exBody, exErr := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/exchange", nil, map[string]any{
			"txId":         freshTxID,
			"code":         freshCode,
			"codeVerifier": tc.exchangeVer,
			"redirectUri":  tc.exchangeRedir,
			"cliState":     tc.exchangeState,
		})
		if exErr != nil || exSt != http.StatusUnauthorized {
			return fmt.Errorf("negative SSO exchange (%s) expected 401, got %d err=%v body=%v", tc.name, exSt, exErr, exBody)
		}
		if tok, _ := unwrapJSONData(exBody)["accessToken"].(string); tok != "" {
			return fmt.Errorf("negative SSO exchange (%s) unexpectedly issued an accessToken", tc.name)
		}
		// Verify that even presenting the correct parameters afterwards fails because the code was atomically burned on the failed attempt.
		retrySt, _, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/exchange", nil, map[string]any{
			"txId":         freshTxID,
			"code":         freshCode,
			"codeVerifier": verifier,
			"redirectUri":  tc.startRedir,
			"cliState":     tc.startState,
		})
		if retrySt != http.StatusUnauthorized {
			return fmt.Errorf("negative SSO exchange (%s) did not consume code after failure: retry got %d", tc.name, retrySt)
		}
	}

	// 3. Replayed / consumed code (fresh approve -> valid exchange -> replay rejected 401 with zero token issuance)
	txID2, code2, err := approveFreshCode("http://127.0.0.1:54323/callback", "cli-state-replay-123456", "neg-replay")
	if err != nil {
		return err
	}
	okSt, okBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/exchange", nil, map[string]any{
		"txId": txID2, "code": code2, "codeVerifier": verifier, "redirectUri": "http://127.0.0.1:54323/callback", "cliState": "cli-state-replay-123456",
	})
	if okSt != http.StatusOK {
		return fmt.Errorf("expected initial valid exchange 200, got %d body=%v", okSt, okBody)
	}
	replaySt, replayBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/exchange", nil, map[string]any{
		"txId": txID2, "code": code2, "codeVerifier": verifier, "redirectUri": "http://127.0.0.1:54323/callback", "cliState": "cli-state-replay-123456",
	})
	if replaySt != http.StatusUnauthorized {
		return fmt.Errorf("expected replayed code exchange 401, got %d body=%v", replaySt, replayBody)
	}
	if tok, _ := unwrapJSONData(replayBody)["accessToken"].(string); tok != "" {
		return errors.New("replayed SSO exchange unexpectedly issued an accessToken")
	}

	// 4. Denied consent shuts down real CLI loopback listener cleanly & exits non-zero
	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("sso-deny")
	if err != nil {
		return err
	}
	defer cleanup()
	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, "node", cfg.CLIScript, "auth", "login", "--gateway-url", h.info.GatewayURL, "--sso", "--provider", "corp-sso", "--json")
	cmd.Dir = projDir
	cmd.Env = mergeEnvSlice(os.Environ(), map[string]string{
		"HOME": homeDir, "KB_PLATFORM_ROOT": projDir, "KB_PROJECT_ROOT": projDir,
		"KB_AUTH_NO_BROWSER": "1", "KB_HEADLESS": "1", "NO_COLOR": "1",
	})
	stderrPipe, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		return err
	}
	authURLCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stderrPipe)
		for sc.Scan() {
			if m := authorizeURLRe.FindString(sc.Text()); m != "" {
				select {
				case authURLCh <- m:
				default:
				}
			}
		}
	}()
	authURL := <-authURLCh
	dJar, _ := cookiejar.New(nil)
	dClient := &http.Client{Jar: dJar, Timeout: defaultAuthHTTPTime, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := dClient.Get(authURL)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	idpP, _ := url.Parse(resp.Header.Get("Location"))
	_ = resp.Body.Close()
	resp, err = dClient.Get(fmt.Sprintf("%s/api/auth/oauth/corp-sso/callback?code=valid-idp-code:denyuser&state=%s", h.info.GatewayURL, url.QueryEscape(idpP.Query().Get("state"))))
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	dConsentP, _ := url.Parse(resp.Header.Get("Location"))
	_ = resp.Body.Close()
	gwParsed, _ := url.Parse(h.info.GatewayURL)
	_, dBody, err := doJSONWithJar(dJar, http.MethodPost, h.info.GatewayURL+"/auth/cli/sso/consent",
		map[string]any{"consentId": dConsentP.Query().Get("consentId"), "decision": "deny"},
		map[string]string{
			"X-CSRF-Token":   cookieValue(dJar.Cookies(gwParsed), "kb_csrf"),
			"Origin":         h.info.GatewayURL,
			"Sec-Fetch-Site": "same-origin",
		})
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	denyRedir, _ := unwrapJSONData(dBody)["redirectTo"].(string)
	resp, err = dClient.Get(denyRedir)
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return err
	}
	_ = resp.Body.Close()
	if err := cmd.Wait(); err == nil {
		return errors.New("expected kb auth login --sso to exit non-zero on denied consent")
	}
	// Listener must be closed after denial
	if _, err := (&http.Client{Timeout: 500 * time.Millisecond}).Get(denyRedir); err == nil {
		return errors.New("CLI loopback listener stayed open after denied consent")
	}
	return nil
}

func extractDeviceStatus(body map[string]any) string {
	if body == nil {
		return ""
	}
	if errObj, ok := body["error"].(map[string]any); ok {
		if details, ok := errObj["details"].(map[string]any); ok {
			if ds, ok := details["deviceStatus"].(string); ok {
				return ds
			}
		}
	}
	return ""
}

func runRFC8628DeviceFlow(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, h *cliProxySession) error {
	jar, csrf, err := browserPasswordLogin(h.info.GatewayURL, h.info.OwnerEmail, h.info.OwnerPassword)
	if err != nil {
		return err
	}
	browserHeaders := map[string]string{
		"X-CSRF-Token":   csrf,
		"Origin":         h.info.GatewayURL,
		"Sec-Fetch-Site": "same-origin",
	}

	// 1. Single device authorization through pending -> slow_down -> approve INSIDE penalized interval -> exchange -> replay rejected (T8, M1, M3)
	st, body, err := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/start", nil, map[string]any{"providerId": "corp-sso"})
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("device start failed: %d %v", st, err)
	}
	d := unwrapJSONData(body)
	deviceCode, _ := d["device_code"].(string)
	userCode, _ := d["user_code"].(string)

	st1, p1, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/poll", nil, map[string]any{"deviceCode": deviceCode})
	st2, p2, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/poll", nil, map[string]any{"deviceCode": deviceCode})
	if st1 != http.StatusAccepted || unwrapJSONData(p1)["error"] != "authorization_pending" {
		return fmt.Errorf("expected 202 authorization_pending, got %d %v", st1, p1)
	}
	if st2 != http.StatusAccepted || unwrapJSONData(p2)["error"] != "slow_down" {
		return fmt.Errorf("expected 202 slow_down on fast poll, got %d %v", st2, p2)
	}

	// Approve this SAME previously penalized device authorization while STILL inside its penalized poll interval!
	apSt, _, err := doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/device/approve",
		map[string]any{"userCode": userCode, "decision": "approve"},
		browserHeaders)
	if err != nil || apSt != http.StatusOK {
		return fmt.Errorf("device approve on penalized code failed: %d %v", apSt, err)
	}
	// Poll immediately (still inside slow_down interval) — Wave R1 M3 fix checks approved BEFORE slow_down!
	issSt, issBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/poll", nil, map[string]any{"deviceCode": deviceCode})
	if issSt != http.StatusOK {
		return fmt.Errorf("expected 200 approved exchange inside slow_down interval, got %d %v", issSt, issBody)
	}
	if tok, _ := unwrapJSONData(issBody)["accessToken"].(string); tok == "" {
		return fmt.Errorf("expected non-empty accessToken on approved device poll, got %v", issBody)
	}
	// Replay of consumed device code MUST return 401 KB_AUTH_INVALID_CREDENTIALS (normalized by ux-boundary) with structured error.details.deviceStatus == "invalid_grant"
	dupSt, dupBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/poll", nil, map[string]any{"deviceCode": deviceCode})
	if dupSt != http.StatusUnauthorized && dupSt != http.StatusBadRequest {
		return fmt.Errorf("expected 401/400 on device replay, got %d deviceStatus=%q body=%v", dupSt, extractDeviceStatus(dupBody), dupBody)
	}
	if extractErrCode(dupBody) != "KB_AUTH_INVALID_CREDENTIALS" || extractDeviceStatus(dupBody) != "invalid_grant" {
		return fmt.Errorf("expected KB_AUTH_INVALID_CREDENTIALS with error.details.deviceStatus=invalid_grant on replay, got code=%q deviceStatus=%q body=%v", extractErrCode(dupBody), extractDeviceStatus(dupBody), dupBody)
	}

	// 2. Deny flow on fresh device code -> poll returns 400 KB_AUTH_FORBIDDEN with structured error.details.deviceStatus == "access_denied"
	_, denyStart, err := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/start", nil, map[string]any{"providerId": "corp-sso"})
	if err != nil {
		return err
	}
	denyDevCode, _ := unwrapJSONData(denyStart)["device_code"].(string)
	denyUserCode, _ := unwrapJSONData(denyStart)["user_code"].(string)
	dst, _, err := doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/device/approve",
		map[string]any{"userCode": denyUserCode, "decision": "deny"},
		browserHeaders)
	if err != nil || dst != http.StatusOK {
		return fmt.Errorf("device deny failed: %d %v", dst, err)
	}
	denyPollSt, denyPollBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/device/poll", nil, map[string]any{"deviceCode": denyDevCode})
	if denyPollSt != http.StatusBadRequest && denyPollSt != http.StatusForbidden {
		return fmt.Errorf("expected 400/403 after device deny, got %d %v", denyPollSt, denyPollBody)
	}
	if extractErrCode(denyPollBody) != "KB_AUTH_FORBIDDEN" || extractDeviceStatus(denyPollBody) != "access_denied" {
		return fmt.Errorf("expected structured KB_AUTH_FORBIDDEN + error.details.deviceStatus=access_denied, got code=%q deviceStatus=%q body=%v",
			extractErrCode(denyPollBody), extractDeviceStatus(denyPollBody), denyPollBody)
	}

	// 3. Natural expiry via controlled clock + real short-TTL KV grace period (Wave R1 M2 fix — NO KV mutation!)
	expSt, expBody, err := doHTTPJSON(http.MethodPost, h.info.ControlURL+"/run/device-natural-expiry", nil, map[string]any{})
	if err != nil || expSt != http.StatusOK {
		return fmt.Errorf("device natural expiry check failed: %d err=%v body=%v", expSt, err, expBody)
	}
	if expBody["controlledStatus"] != "expired_token" || expBody["wallClockStatus"] != "expired_token" || expBody["afterExpiredStatus"] != "invalid_grant" {
		return fmt.Errorf("unexpected natural expiry statuses: %v", expBody)
	}

	// 4. Real CLI `kb auth login --device --provider corp-sso --json` end-to-end
	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("device-cli")
	if err != nil {
		return err
	}
	defer cleanup()
	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, "node", cfg.CLIScript, "auth", "login", "--gateway-url", h.info.GatewayURL, "--device", "--provider", "corp-sso", "--json")
	cmd.Dir = projDir
	cmd.Env = mergeEnvSlice(os.Environ(), map[string]string{
		"HOME": homeDir, "KB_PLATFORM_ROOT": projDir, "KB_PROJECT_ROOT": projDir,
		"KB_AUTH_NO_BROWSER": "1", "KB_HEADLESS": "1", "NO_COLOR": "1",
	})
	stderrPipe, _ := cmd.StderrPipe()
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	if err := cmd.Start(); err != nil {
		return err
	}
	codeCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stderrPipe)
		for sc.Scan() {
			if m := userCodeRe.FindStringSubmatch(sc.Text()); len(m) == 2 {
				select {
				case codeCh <- m[1]:
				default:
				}
			}
		}
	}()
	select {
	case cliUserCode := <-codeCh:
		_, _, err = doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/device/approve",
			map[string]any{"userCode": cliUserCode, "decision": "approve"},
			browserHeaders)
		if err != nil {
			cancel()
			_ = cmd.Wait()
			return err
		}
	case <-time.After(15 * time.Second):
		cancel()
		_ = cmd.Wait()
		return errors.New("timed out waiting for CLI device user_code prompt")
	}
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("kb auth login --device failed: %w (stdout=%s)", err, trimOut(stdout.String()))
	}

	// 5. Brute-force invalid user_code attempts hit HTTP 429 rate limit
	rateLimited := false
	for i := 0; i < 15; i++ {
		rst, _, _ := doJSONWithJar(jar, http.MethodPost, h.info.GatewayURL+"/auth/device/approve",
			map[string]any{"userCode": fmt.Sprintf("BAD-%04d", i), "decision": "approve"},
			browserHeaders)
		if rst == http.StatusTooManyRequests {
			rateLimited = true
			break
		}
	}
	if !rateLimited {
		return errors.New("expected HTTP 429 rate limit after repeated invalid device user_code attempts")
	}
	return nil
}

func runMalformedProxyHeaders(_ *cases.Context, h *cliProxySession) error {
	expiredAssertion, err := signProxyAssertion(h.info.ControlURL, map[string]any{
		"sub": h.info.ProxyUserExtID,
		"aud": "kb-labs-gateway",
		"exp": time.Now().Add(-5 * time.Minute).Unix(),
	})
	if err != nil {
		return err
	}
	wrongAudAssertion, err := signProxyAssertion(h.info.ControlURL, map[string]any{
		"sub": h.info.ProxyUserExtID,
		"aud": "some-other-service",
	})
	if err != nil {
		return err
	}

	casesList := []struct {
		name    string
		headers map[string]string
	}{
		{
			name: "missing upstream signature",
			headers: map[string]string{
				"x-auth-request-user":  h.info.ProxyUserExtID,
				"x-auth-request-email": h.info.ProxyUserEmail,
			},
		},
		{
			name: "expired proxy assertion timestamp",
			headers: map[string]string{
				"x-auth-request-user":  h.info.ProxyUserExtID,
				"x-auth-request-email": h.info.ProxyUserEmail,
				"x-proxy-assertion":    expiredAssertion,
			},
		},
		{
			name: "wrong audience",
			headers: map[string]string{
				"x-auth-request-user":  h.info.ProxyUserExtID,
				"x-auth-request-email": h.info.ProxyUserEmail,
				"x-proxy-assertion":    wrongAudAssertion,
			},
		},
	}

	for _, tc := range casesList {
		st, body, reqErr := doHTTPJSON(http.MethodGet, h.info.TrustedProxyURL+"/auth/me", tc.headers, nil)
		if reqErr != nil {
			return reqErr
		}
		if st != http.StatusUnauthorized || extractErrCode(body) != "KB_AUTH_REQUIRED" {
			return fmt.Errorf("malformed proxy case %q expected 401 KB_AUTH_REQUIRED, got %d code=%q", tc.name, st, extractErrCode(body))
		}
	}

	// Duplicate conflicting identity header (comma-joined / multi-value)
	req, _ := http.NewRequest(http.MethodGet, h.info.TrustedProxyURL+"/auth/me", nil)
	req.Header.Add("x-auth-request-user", "alice")
	req.Header.Add("x-auth-request-user", "bob")
	resp, err := (&http.Client{Timeout: defaultAuthHTTPTime}).Do(req)
	if err != nil {
		return err
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var dupBody map[string]any
	_ = json.Unmarshal(raw, &dupBody)
	if resp.StatusCode != http.StatusUnauthorized || extractErrCode(dupBody) != "KB_AUTH_REQUIRED" {
		return fmt.Errorf("duplicate conflicting identity headers expected 401 KB_AUTH_REQUIRED, got %d code=%q", resp.StatusCode, extractErrCode(dupBody))
	}
	return nil
}

func runCLICorpLDAPStdin(ctx *cases.Context, cfg AuthCLISSOAndProxyConfig, h *cliProxySession) error {
	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("ldap")
	if err != nil {
		return err
	}
	defer cleanup()

	stdinPayload := h.info.LDAPPassword + "\n" + h.info.LDAPOtp + "\n"
	res, err := execNodeCLI(ctx, cfg, homeDir, projDir, stdinPayload, nil,
		"auth", "login", "--gateway-url", h.info.GatewayURL, "--provider", "corp-ldap", "--username", h.info.LDAPUsername, "--password-stdin", "--json")
	if err != nil || res.exitCode != 0 {
		return fmt.Errorf("corp-ldap CLI login failed: exit=%d err=%v out=%s err=%s", res.exitCode, err, trimOut(res.stdout), trimOut(res.stderr))
	}
	// INV-08: zero password/OTP bytes in stdout, stderr, or JSON!
	for _, secret := range []string{h.info.LDAPPassword, h.info.LDAPOtp} {
		if strings.Contains(res.stdout, secret) || strings.Contains(res.stderr, secret) {
			return errors.New("INV-08 violation: LDAP password or OTP leaked in CLI stdout/stderr")
		}
	}

	// Read saved CLI session token and verify GET /auth/me returns mapped userId
	sessBytes, err := os.ReadFile(filepath.Join(homeDir, ".kb", "session.json"))
	if err != nil {
		return fmt.Errorf("expected ~/.kb/session.json after corp-ldap login: %w", err)
	}
	var saved map[string]any
	if err := json.Unmarshal(sessBytes, &saved); err != nil {
		return err
	}
	accessToken := findAccessToken(saved)
	if accessToken == "" {
		return errors.New("saved session.json missing accessToken")
	}
	meStatus, meBody, err := doBearerJSON(http.MethodGet, h.info.GatewayURL+"/auth/me", accessToken, nil)
	if err != nil || meStatus != http.StatusOK {
		return fmt.Errorf("GET /auth/me with corp-ldap session returned %d err=%v", meStatus, err)
	}
	if userID, _ := unwrapJSONData(meBody)["userId"].(string); userID == "" {
		return errors.New("GET /auth/me returned empty userId")
	}
	return nil
}

// ── Shared HTTP / JSON / env helpers ─────────────────────────────────────────

func signProxyAssertion(controlURL string, claims map[string]any) (string, error) {
	st, body, err := doHTTPJSON(http.MethodPost, controlURL+"/sign-proxy-assertion", nil, claims)
	if err != nil || st != http.StatusOK {
		return "", fmt.Errorf("sign-proxy-assertion failed: %d %v", st, err)
	}
	tok, _ := body["assertion"].(string)
	if tok == "" {
		return "", errors.New("empty proxy assertion")
	}
	return tok, nil
}

func browserPasswordLogin(gatewayURL, email, password string) (*cookiejar.Jar, string, error) {
	jar, _ := cookiejar.New(nil)
	st, body, err := doJSONWithJar(jar, http.MethodPost, gatewayURL+"/auth/login", map[string]any{
		"email":    email,
		"password": password,
	}, nil)
	if err != nil || st != http.StatusOK {
		return nil, "", fmt.Errorf("browser login failed: %d %v body=%v", st, err, body)
	}
	parsed, _ := url.Parse(gatewayURL)
	csrf := cookieValue(jar.Cookies(parsed), "kb_csrf")
	return jar, csrf, nil
}

func cookieValue(cookies []*http.Cookie, name string) string {
	for _, c := range cookies {
		if c.Name == name {
			return c.Value
		}
	}
	return ""
}

func doBearerJSON(method, targetURL, token string, payload any) (int, map[string]any, error) {
	return doHTTPJSON(method, targetURL, map[string]string{"Authorization": "Bearer " + token}, payload)
}

func doHTTPJSON(method, targetURL string, headers map[string]string, payload any) (int, map[string]any, error) {
	return doJSONWithClient(&http.Client{Timeout: defaultAuthHTTPTime}, method, targetURL, headers, payload)
}

func doJSONWithJar(jar *cookiejar.Jar, method, targetURL string, payload any, headers map[string]string) (int, map[string]any, error) {
	return doJSONWithClient(&http.Client{Jar: jar, Timeout: defaultAuthHTTPTime}, method, targetURL, headers, payload)
}

func doJSONWithClient(client *http.Client, method, targetURL string, headers map[string]string, payload any) (int, map[string]any, error) {
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequest(method, targetURL, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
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

func unwrapJSONData(body map[string]any) map[string]any {
	if body == nil {
		return map[string]any{}
	}
	if d, ok := body["data"].(map[string]any); ok {
		return d
	}
	return body
}

func extractErrCode(body map[string]any) string {
	if body == nil {
		return ""
	}
	if errObj, ok := body["error"].(map[string]any); ok {
		if code, ok := errObj["code"].(string); ok {
			return code
		}
	}
	return ""
}

func findAccessToken(doc map[string]any) string {
	if tok, ok := doc["accessToken"].(string); ok && tok != "" {
		return tok
	}
	if sessions, ok := doc["sessions"].([]any); ok {
		for _, item := range sessions {
			if m, ok := item.(map[string]any); ok {
				if tok, ok := m["accessToken"].(string); ok && tok != "" {
					return tok
				}
			}
		}
	}
	if entries, ok := doc["entries"].(map[string]any); ok {
		for _, item := range entries {
			if m, ok := item.(map[string]any); ok {
				if tok, ok := m["accessToken"].(string); ok && tok != "" {
					return tok
				}
			}
		}
	}
	for _, v := range doc {
		if m, ok := v.(map[string]any); ok {
			if tok := findAccessToken(m); tok != "" {
				return tok
			}
		}
	}
	return ""
}

func safePrefix(s string) string {
	if len(s) > 12 {
		return s[:12] + "..."
	}
	return s
}

func detectAuthRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "services", "gateway", "app", "dist", "index.js")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("could not locate worktree root containing services/gateway/app/dist/index.js")
		}
		dir = parent
	}
}

func mergeEnvSlice(base []string, overrides map[string]string) []string {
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

func trimOut(s string) string {
	t := strings.TrimSpace(s)
	if len(t) > 600 {
		return t[len(t)-600:]
	}
	return t
}

func safeBaseContext(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
