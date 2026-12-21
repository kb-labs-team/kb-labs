package primitives

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/playwright"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
	"github.com/kb-labs/kb-journey/internal/primitives/pty"
)

type rtFunc func(*http.Request) (*http.Response, error)

func (f rtFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCanonicalNamesAndUnknownPrimitive(t *testing.T) {
	names := CanonicalNames()
	want := []string{"cli", "http", "mcp", "pty", "auth", "host", "git", "fs", "logs", "playwright"}
	if len(names) != len(want) {
		t.Fatalf("got %d canonical names, want %d: %v", len(names), len(want), names)
	}
	for i := range want {
		if names[i] != want[i] {
			t.Errorf("names[%d]=%q, want %q", i, names[i], want[i])
		}
	}
	if _, err := Dispatch(context.Background(), "shell", map[string]any{}, &State{}); !errors.Is(err, ErrUnknownPrimitive) {
		t.Fatalf("expected ErrUnknownPrimitive, got %v", err)
	}
	if _, err := Dispatch(context.Background(), "fs", map[string]any{"action": "read", "path": "a", "bogus": true}, &State{WorkspaceRoot: t.TempDir()}); err == nil {
		t.Fatalf("expected strict unknown field rejection")
	}
}

func TestFSAndTraversalAndSymlinkProtection(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	state := &State{WorkspaceRoot: root}

	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "mkdir", Path: "sub/dir"}, state); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "write", Path: "sub/dir/hello.txt", Content: "kb-labs-journey"}, state); err != nil {
		t.Fatalf("write: %v", err)
	}
	readOut, err := Dispatch(context.Background(), NameFS, FSParams{Action: "read", Path: "sub/dir/hello.txt"}, state)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if readOut.(*FSResult).Content != "kb-labs-journey" {
		t.Fatalf("unexpected content: %+v", readOut)
	}
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "assert-contains", Path: "sub/dir/hello.txt", Text: "journey"}, state); err != nil {
		t.Fatalf("assert-contains: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "assert-absent", Path: "sub/dir/hello.txt", Text: "forbidden"}, state); err != nil {
		t.Fatalf("assert-absent content: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "assert-absent", Path: "missing.txt"}, state); err != nil {
		t.Fatalf("assert-absent missing: %v", err)
	}

	// Reject traversal and absolute paths.
	for _, bad := range []string{"../escape.txt", "/etc/passwd", "sub/../../escape.txt"} {
		if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "read", Path: bad}, state); !errors.Is(err, ErrPathTraversal) {
			t.Errorf("expected ErrPathTraversal for %q, got %v", bad, err)
		}
	}

	// Reject symlink escape even when target file does not yet exist.
	linkPath := filepath.Join(root, "escape-link")
	if err := os.Symlink(outside, linkPath); err == nil {
		if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "write", Path: "escape-link/new.txt", Content: "nope"}, state); !errors.Is(err, ErrPathTraversal) {
			t.Errorf("expected ErrPathTraversal through symlink, got %v", err)
		}
	}
}

func TestHTTPAndMCPWithAuthAndErrorEnvelope(t *testing.T) {
	secret := "bearer-dispatch-secret-12345"
	mgr := auth.NewManager(auth.Config{
		Login: func(_ context.Context, role auth.Role, mode auth.Mode) (*auth.Session, error) {
			return &auth.Session{Role: role, Mode: mode, AccessToken: secret, ExpiresAt: time.Now().Add(time.Hour)}, nil
		},
	})
	var seenAuth string
	client := &http.Client{
		Transport: rtFunc(func(r *http.Request) (*http.Response, error) {
			seenAuth = r.Header.Get("Authorization")
			switch r.URL.Path {
			case "/api/err":
				return &http.Response{
					StatusCode: http.StatusUnauthorized,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"code":"AUTH_REQUIRED","message":"bad token ` + secret + `"}`)),
				}, nil
			case "/mcp":
				raw, _ := io.ReadAll(r.Body)
				var req map[string]any
				_ = json.Unmarshal(raw, &req)
				body := `{"jsonrpc":"2.0","id":1,"result":{"method":"` + req["method"].(string) + `","ok":true}}`
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
				}, nil
			default:
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
				}, nil
			}
		}),
	}
	state := &State{BaseURL: "http://host.local", Auth: mgr, HTTPClient: client}

	// Authenticate via `auth` primitive first.
	if _, err := Dispatch(context.Background(), NameAuth, AuthParams{Action: "session", Role: auth.RoleAdmin, Mode: auth.ModeBearer}, state); err != nil {
		t.Fatalf("auth session: %v", err)
	}

	// HTTP error envelope decoded and secret redacted.
	httpRes, err := Dispatch(context.Background(), NameHTTP, HTTPParams{Method: "GET", URL: "/api/err"}, state)
	if err == nil {
		t.Fatal("expected error for 401 without AllowErrorHTTP")
	}
	if strings.Contains(err.Error(), secret) {
		t.Errorf("http error leaked secret: %v", err)
	}
	if seenAuth != "Bearer "+secret {
		t.Errorf("expected Authorization header injected, got %q", seenAuth)
	}
	env := httpRes.(*HTTPResult).ErrorEnvelope
	if env == nil || env.Code != "AUTH_REQUIRED" {
		t.Errorf("expected decoded AUTH_REQUIRED envelope, got %+v", env)
	}

	// MCP JSON-RPC 2.0 POST with auth injection.
	mcpOut, err := Dispatch(context.Background(), NameMCP, MCPParams{URL: "/mcp", Method: "tools/list"}, state)
	if err != nil {
		t.Fatalf("mcp dispatch: %v", err)
	}
	res := mcpOut.(*MCPResult)
	if res.JSONRPC != "2.0" || res.StatusCode != 200 {
		t.Fatalf("unexpected MCPResult: %+v", res)
	}
}

func TestGitIsolatedAndCLIAndHostAndLogsAndPTYAndPlaywright(t *testing.T) {
	root := t.TempDir()
	hostSess, err := host.NewSession(host.Config{InstallRoot: root})
	if err != nil {
		t.Fatalf("host.NewSession: %v", err)
	}
	secret := "log-secret-token-abcdef"
	state := &State{
		WorkspaceRoot: root,
		LogDir:        root,
		Host:          hostSess,
		Env:           map[string]string{"API_TOKEN": secret},
		PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
			return &playwright.ParsedReport{}, nil
		},
	}
	defer func() { _ = state.Close() }()

	// Host status works even when stopped/never installed.
	if _, err := Dispatch(context.Background(), NameHost, HostParams{Action: "status"}, state); err != nil {
		t.Fatalf("host status: %v", err)
	}

	// CLI executes via host.Session using argv slice.
	cliOut, err := Dispatch(context.Background(), NameCLI, CLIParams{Command: "echo", Args: []string{"hello-cli"}}, state)
	if err != nil {
		t.Fatalf("cli dispatch: %v", err)
	}
	if !strings.Contains(cliOut.(*CLIResult).Stdout, "hello-cli") {
		t.Fatalf("unexpected cli stdout: %+v", cliOut)
	}

	// Git isolated repo lifecycle (init -> add -> commit -> status -> rev-parse).
	if _, err := Dispatch(context.Background(), NameGit, GitParams{Action: "init"}, state); err != nil {
		t.Fatalf("git init: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "write", Path: "README.md", Content: "hello\n"}, state); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameGit, GitParams{Action: "add", Paths: []string{"README.md"}}, state); err != nil {
		t.Fatalf("git add: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameGit, GitParams{Action: "commit", Message: "init"}, state); err != nil {
		t.Fatalf("git commit: %v", err)
	}
	revOut, err := Dispatch(context.Background(), NameGit, GitParams{Action: "rev-parse", Ref: "HEAD"}, state)
	if err != nil || strings.TrimSpace(revOut.(*GitResult).Stdout) == "" {
		t.Fatalf("git rev-parse: %+v err=%v", revOut, err)
	}

	// Logs read/window/assert with redaction.
	logLines := strings.Join([]string{
		`{"time":"2026-01-01T10:00:00Z","msg":"early"}`,
		`{"time":"2026-01-01T10:05:00Z","msg":"in-window token=` + secret + `"}`,
		`{"time":"2026-01-01T10:15:00Z","msg":"late"}`,
	}, "\n") + "\n"
	if _, err := Dispatch(context.Background(), NameFS, FSParams{Action: "write", Path: "host.jsonl", Content: logLines}, state); err != nil {
		t.Fatalf("write log: %v", err)
	}
	winOut, err := Dispatch(context.Background(), NameLogs, LogsParams{
		Action: "window",
		Path:   "host.jsonl",
		Since:  "2026-01-01T10:04:00Z",
		Until:  "2026-01-01T10:06:00Z",
	}, state)
	if err != nil {
		t.Fatalf("logs window: %v", err)
	}
	lr := winOut.(*LogsResult)
	if len(lr.Lines) != 1 || strings.Contains(lr.Content, secret) {
		t.Fatalf("unexpected logs window result: %+v", lr)
	}
	if _, err := Dispatch(context.Background(), NameLogs, LogsParams{Action: "assert-contains", Path: "host.jsonl", Text: "in-window"}, state); err != nil {
		t.Fatalf("logs assert-contains: %v", err)
	}
	if _, err := Dispatch(context.Background(), NameLogs, LogsParams{Action: "assert-absent", Path: "host.jsonl", Text: "never-here"}, state); err != nil {
		t.Fatalf("logs assert-absent: %v", err)
	}

	// PTY dispatch using pipe-backed session registered in State.
	pr, pw := io.Pipe()
	_, iw := io.Pipe()
	pipeSess := pty.NewPipeSession(pr, iw, pty.Options{ExtraSecrets: []string{secret}})
	state.SetPTYSession("p1", pipeSess)
	go func() {
		_, _ = io.WriteString(pw, "READY token="+secret+"\n")
		_ = pw.Close()
	}()
	if _, err := Dispatch(context.Background(), NamePTY, PTYParams{SessionID: "p1", Action: "expect", Pattern: "READY", TimeoutMs: 2000}, state); err != nil {
		t.Fatalf("pty expect dispatch: %v", err)
	}
	trOut, err := Dispatch(context.Background(), NamePTY, PTYParams{SessionID: "p1", Action: "transcript"}, state)
	if err != nil {
		t.Fatalf("pty transcript: %v", err)
	}
	if strings.Contains(trOut.(map[string]any)["transcript"].(string), secret) {
		t.Errorf("pty transcript leaked secret: %v", trOut)
	}
	if _, err := Dispatch(context.Background(), NamePTY, PTYParams{SessionID: "p1", Action: "close"}, state); err != nil {
		t.Fatalf("pty close: %v", err)
	}

	// Playwright dispatch via injected runner.
	if _, err := Dispatch(context.Background(), NamePlaywright, PlaywrightParams{Args: []string{"smoke.spec.ts"}}, state); err != nil {
		t.Fatalf("playwright dispatch: %v", err)
	}
}

func TestResolveSafePathWithAllowed(t *testing.T) {
	wsRoot := t.TempDir()
	allowedRoot := t.TempDir()
	outsideRoot := t.TempDir()

	// Relative path inside WorkspaceRoot succeeds.
	got, err := ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, "sub/file.txt")
	if err != nil {
		t.Fatalf("expected relative path inside workspace root allowed, got: %v", err)
	}
	if !strings.HasSuffix(filepath.ToSlash(got), "/sub/file.txt") {
		t.Fatalf("unexpected resolved path: %q", got)
	}

	// Absolute path inside AllowedRoots succeeds.
	allowedFile := filepath.Join(allowedRoot, "logs", "host.log")
	got, err = ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, allowedFile)
	if err != nil {
		t.Fatalf("expected path inside allowed root to succeed, got: %v", err)
	}
	if !strings.HasSuffix(filepath.ToSlash(got), "/logs/host.log") {
		t.Fatalf("unexpected resolved allowed path: %q", got)
	}

	// Outside absolute path is rejected.
	outsideFile := filepath.Join(outsideRoot, "secret.txt")
	if _, err := ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, outsideFile); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for outside absolute path, got: %v", err)
	}

	// Dot-dot traversal escaping AllowedRoots is rejected.
	escaped := filepath.Join(allowedRoot, "..", filepath.Base(outsideRoot), "secret.txt")
	if _, err := ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, escaped); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for traversal escaping allowed root, got: %v", err)
	}

	// Symlink inside AllowedRoots pointing outside is rejected.
	linkPath := filepath.Join(allowedRoot, "escape-link")
	if err := os.Symlink(outsideRoot, linkPath); err == nil {
		if _, err := ResolveSafePathWithAllowed(wsRoot, []string{allowedRoot}, filepath.Join(linkPath, "new.txt")); !errors.Is(err, ErrPathTraversal) {
			t.Fatalf("expected ErrPathTraversal for symlink escaping allowed root, got: %v", err)
		}
	}
}

func TestCLIPerStepEnvUnsetAndAllowNonZero(t *testing.T) {
	root := t.TempDir()
	hostSess, err := host.NewSession(host.Config{
		InstallRoot: root,
		Env: map[string]string{
			"KB_PROJECT_ID": "proj-session",
			"SESSION_FLAG":  "original",
		},
	})
	if err != nil {
		t.Fatalf("host.NewSession: %v", err)
	}
	state := &State{
		WorkspaceRoot: root,
		Host:          hostSess,
		Env:           map[string]string{"SESSION_FLAG": "original"},
	}

	raw, err := Dispatch(context.Background(), NameCLI, map[string]any{
		"command":      "/bin/sh",
		"args":         []string{"-c", "printf 'FLAG=%s|PROJ=%s' \"$SESSION_FLAG\" \"${KB_PROJECT_ID-UNSET}\"; exit 3"},
		"env":          map[string]any{"SESSION_FLAG": "override"},
		"unsetEnv":     []any{"KB_PROJECT_ID"},
		"allowNonZero": true,
	}, state)
	if err != nil {
		t.Fatalf("expected cli dispatch with allowNonZero=true to succeed, got: %v", err)
	}
	res := raw.(*CLIResult)
	if res.ExitCode != 3 {
		t.Fatalf("expected exitCode 3, got %d", res.ExitCode)
	}
	if res.Stdout != "FLAG=override|PROJ=UNSET" {
		t.Fatalf("unexpected stdout: %q", res.Stdout)
	}

	// Verify session env was not mutated by the previous step.
	verifyRaw, err := Dispatch(context.Background(), NameCLI, map[string]any{
		"command": "/bin/sh",
		"args":    []string{"-c", "printf 'FLAG=%s|PROJ=%s' \"$SESSION_FLAG\" \"${KB_PROJECT_ID-UNSET}\""},
	}, state)
	if err != nil {
		t.Fatalf("verify cli dispatch: %v", err)
	}
	if got := verifyRaw.(*CLIResult).Stdout; got != "FLAG=original|PROJ=proj-session" {
		t.Fatalf("session env mutated after per-step overrides: got %q", got)
	}

	// Without allowNonZero, non-zero exit returns an error.
	if _, err := Dispatch(context.Background(), NameCLI, map[string]any{
		"command": "/bin/sh",
		"args":    []string{"-c", "exit 3"},
	}, state); err == nil {
		t.Fatal("expected error for non-zero exit without allowNonZero")
	}
}

func TestHTTPSecretScalarExtractionAndRedaction(t *testing.T) {
	const (
		clientSecret  = "csec_live_value_123456"
		accessToken   = "at_live_value_234567"
		refreshToken  = "rt_live_value_345678"
		machineToken  = "mt_live_value_456789"
		activationURL = "https://example.test/verify/act_tok_567890"
		topToken      = "tok_live_value_678901"
		dataSecret    = "sec_nested_value_789012"
	)

	client := &http.Client{
		Transport: rtFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/auth/register":
				body := `{"clientId":"cid_public_1","clientSecret":"` + clientSecret + `","token":"` + topToken + `","data":{"accessToken":"` + accessToken + `","refreshToken":"` + refreshToken + `","machineToken":"` + machineToken + `","activationUrl":"` + activationURL + `","secret":"` + dataSecret + `"}}`
				return &http.Response{
					StatusCode: http.StatusCreated,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
				}, nil
			case "/echo":
				body := `{"note":"echoed ` + activationURL + ` and ` + clientSecret + `"}`
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
				}, nil
			case "/mcp":
				body := `{"jsonrpc":"2.0","id":1,"result":{"data":{"machineToken":"` + machineToken + `","activationUrl":"` + activationURL + `"}}}`
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
				}, nil
			default:
				return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			}
		}),
	}
	state := &State{BaseURL: "http://host.local", HTTPClient: client}

	rawRes, err := Dispatch(context.Background(), NameHTTP, HTTPParams{Method: "POST", URL: "/auth/register"}, state)
	if err != nil {
		t.Fatalf("http register: %v", err)
	}
	res := rawRes.(*HTTPResult)

	allRaw := []string{clientSecret, accessToken, refreshToken, machineToken, activationURL, topToken, dataSecret}
	marshaled, err := json.Marshal(res)
	if err != nil {
		t.Fatalf("marshal HTTPResult: %v", err)
	}
	for _, secret := range allRaw {
		if strings.Contains(res.Body, secret) {
			t.Errorf("HTTPResult.Body leaked secret %q: %s", secret, res.Body)
		}
		if strings.Contains(string(marshaled), secret) {
			t.Errorf("JSON-marshaled HTTPResult leaked secret %q: %s", secret, string(marshaled))
		}
	}
	if !strings.Contains(res.Body, "[REDACTED]") {
		t.Errorf("expected [REDACTED] in HTTPResult.Body: %s", res.Body)
	}

	wantExtracted := map[string]string{
		"clientSecret":  clientSecret,
		"accessToken":   accessToken,
		"refreshToken":  refreshToken,
		"machineToken":  machineToken,
		"activationUrl": activationURL,
		"token":         topToken,
		"secret":        dataSecret,
	}
	for k, want := range wantExtracted {
		if got := res.ExtractedSecrets[k]; got != want {
			t.Errorf("ExtractedSecrets[%q] = %q, want %q", k, got, want)
		}
	}

	// Follow-up HTTP call echoing extracted secrets must redact them via State.ExtraSecrets.
	echoRaw, err := Dispatch(context.Background(), NameHTTP, HTTPParams{Method: "GET", URL: "/echo"}, state)
	if err != nil {
		t.Fatalf("http echo: %v", err)
	}
	echoRes := echoRaw.(*HTTPResult)
	if strings.Contains(echoRes.Body, activationURL) || strings.Contains(echoRes.Body, clientSecret) {
		t.Errorf("follow-up response leaked previously extracted secret: %s", echoRes.Body)
	}
	if !strings.Contains(echoRes.Body, "[REDACTED]") {
		t.Errorf("expected [REDACTED] in follow-up echo body: %s", echoRes.Body)
	}

	// MCP result carries ExtractedSecrets with json:"-" while Result remains redacted.
	mcpRaw, err := Dispatch(context.Background(), NameMCP, MCPParams{URL: "/mcp", Method: "tools/call"}, state)
	if err != nil {
		t.Fatalf("mcp dispatch: %v", err)
	}
	mcpRes := mcpRaw.(*MCPResult)
	mcpJSON, err := json.Marshal(mcpRes)
	if err != nil {
		t.Fatalf("marshal MCPResult: %v", err)
	}
	if strings.Contains(string(mcpJSON), machineToken) || strings.Contains(string(mcpJSON), activationURL) {
		t.Errorf("JSON-marshaled MCPResult leaked secret: %s", string(mcpJSON))
	}
	if mcpRes.ExtractedSecrets["machineToken"] != machineToken || mcpRes.ExtractedSecrets["activationUrl"] != activationURL {
		t.Errorf("unexpected MCP ExtractedSecrets: %#v", mcpRes.ExtractedSecrets)
	}
}

func TestRunPlaywrightForwardsGatewayAndStudioURLFromStateEnv(t *testing.T) {
	var gotEnv map[string]string
	state := &State{
		BaseURL: "http://127.0.0.1:45123",
		Env: map[string]string{
			"GATEWAY_URL": "http://127.0.0.1:45123",
		},
		PlaywrightRunner: func(_ context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error) {
			gotEnv = make(map[string]string, len(cfg.Env))
			for _, e := range cfg.Env {
				if k, v, ok := strings.Cut(e, "="); ok {
					gotEnv[k] = v
				}
			}
			return &playwright.ParsedReport{}, nil
		},
	}
	t.Setenv("STUDIO_URL", "")
	t.Setenv("KB_STUDIO_URL", "")
	t.Setenv("GATEWAY_URL", "")
	t.Setenv("KB_GATEWAY_URL", "")

	if _, err := RunPlaywright(context.Background(), PlaywrightParams{Args: []string{"smoke.spec.ts"}}, state); err != nil {
		t.Fatalf("RunPlaywright: %v", err)
	}
	if gotEnv["GATEWAY_URL"] != "http://127.0.0.1:45123" {
		t.Fatalf("expected GATEWAY_URL forwarded, got %q", gotEnv["GATEWAY_URL"])
	}
	if gotEnv["STUDIO_URL"] != "http://127.0.0.1:45123" {
		t.Fatalf("expected STUDIO_URL defaulted to GATEWAY_URL, got %q", gotEnv["STUDIO_URL"])
	}
}
