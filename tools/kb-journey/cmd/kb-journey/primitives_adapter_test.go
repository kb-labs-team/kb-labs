package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/primitives"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
	"github.com/kb-labs/kb-journey/internal/spec"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestRunSpecEndToEndViaCLI(t *testing.T) {
	work := t.TempDir()
	wsRoot := filepath.Join(work, "workspace")
	if err := os.MkdirAll(wsRoot, 0o755); err != nil {
		t.Fatalf("mkdir workspace: %v", err)
	}
	reportDir := filepath.Join(work, "reports")
	specPath := filepath.Join(work, "foreign-repo-e2e.journey.yaml")
	specYAML := `schema: kb.journey-spec/v1
name: foreign-repo-e2e
vars:
  repoPath: foreign-repo
scenarios:
  - id: foreign-repo-init
    name: Create foreign Git repository and verify clean workspace
    cases:
      - S-199.2
    steps:
      - id: repo
        name: Initialize clean foreign repo
        uses: steps/create-foreign-repo
        with:
          repoPath: "${{ vars.repoPath }}"
          branch: main
          readmeContent: "# Foreign TS Project\n"
          commitMessage: "chore: init foreign repo"
      - id: write-pkg
        name: Add minimal package.json without devkit.yaml
        fs:
          action: write
          path: "${{ vars.repoPath }}/package.json"
          content: '{"name":"foreign-app","version":"0.1.0"}'
      - id: check-readme
        name: Assert README contains marker
        fs:
          action: assert-contains
          path: "${{ vars.repoPath }}/README.md"
          text: Foreign TS Project
      - id: no-devkit
        name: Assert devkit.yaml is absent
        fs:
          action: assert-absent
          path: "${{ vars.repoPath }}/devkit.yaml"
      - id: stage-and-commit
        name: Commit package.json
        git:
          action: commitAll
          path: "${{ vars.repoPath }}"
          message: "chore: add package.json"
        expect:
          exitCode: 0
      - id: check-status
        name: Verify working tree is clean
        git:
          action: status
          dir: "${{ vars.repoPath }}"
        expect:
          exitCode: 0
      - id: check-head
        name: Verify HEAD resolves to a commit SHA
        git:
          action: rev-parse
          dir: "${{ vars.repoPath }}"
          ref: HEAD
        expect:
          exitCode: 0
`
	if err := os.WriteFile(specPath, []byte(specYAML), 0o600); err != nil {
		t.Fatalf("write spec: %v", err)
	}

	stepsDir := filepath.Join("..", "..", "steps")
	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--spec", specPath,
		"--steps-dir", stepsDir,
		"--workspace-root", wsRoot,
		"--var", "repoPath=my-foreign-repo",
		"--report-dir", reportDir,
		"--run-id", "e2e-cli-1",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("kb-journey run --spec failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	// Verify strict kb.qa-case-run/v3 output.
	caseRunPath := filepath.Join(reportDir, "case-run.json")
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	validated, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		t.Fatalf("ValidateCaseRunRawJSON failed: %v\nraw=%s", err, string(raw))
	}
	if len(validated.Claims) != 1 || validated.Claims[0].ClaimID != "S-199.2" || validated.Claims[0].Status != "PASS" {
		t.Fatalf("unexpected claims: %+v", validated.Claims)
	}

	// Verify real repo artifacts on disk.
	repoDir := filepath.Join(wsRoot, "my-foreign-repo")
	if data, err := os.ReadFile(filepath.Join(repoDir, "README.md")); err != nil || !strings.Contains(string(data), "Foreign TS Project") {
		t.Fatalf("unexpected README.md: err=%v data=%q", err, string(data))
	}
	if head, err := os.ReadFile(filepath.Join(repoDir, ".git", "HEAD")); err != nil || !strings.Contains(string(head), "refs/heads/main") {
		t.Fatalf("unexpected .git/HEAD: err=%v head=%q", err, string(head))
	}
	if _, err := os.Stat(filepath.Join(repoDir, "devkit.yaml")); !os.IsNotExist(err) {
		t.Fatalf("expected devkit.yaml to be absent")
	}

	// Also verify auto-created temp workspace cleanup when WorkspaceRoot is omitted.
	var stdout2, stderr2 bytes.Buffer
	status = executeForTest([]string{
		"run",
		"--spec", specPath,
		"--steps-dir", stepsDir,
		"--run-id", "e2e-cli-autows",
		"--json",
	}, &stdout2, &stderr2)
	if status.Code() != 0 {
		t.Fatalf("kb-journey run --spec (auto temp ws) failed: status=%v stderr=%s stdout=%s", status, stderr2.String(), stdout2.String())
	}
}

func TestPrimitivesAdapterAuthHTTPMCPWithRoundTripper(t *testing.T) {
	const testToken = "tok-journey-secret-987654321"
	const testCookie = "sess-journey-cookie-123456"

	authMgr := auth.NewManager(auth.Config{
		Login: func(_ context.Context, role auth.Role, mode auth.Mode) (*auth.Session, error) {
			return &auth.Session{
				Role:        role,
				Mode:        mode,
				AccessToken: testToken,
				CookieName:  "kb_session",
				CookieValue: testCookie,
				ExpiresAt:   time.Now().Add(10 * time.Minute),
				Metadata: map[string]string{
					"tenantId":         "tenant-alpha",
					"storageStatePath": "/tmp/mock-storage.json",
				},
			}, nil
		},
	})

	var sawBearer bool
	var sawMCPToolsList bool
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Header.Get("Authorization") == "Bearer "+testToken {
				sawBearer = true
			}
			body := ""
			switch r.URL.Path {
			case "/api/v1/projects/proj-a/status":
				body = `{"ok":true,"data":{"project":"proj-a","mode":"secured"}}`
			case "/api/v1/projects/proj-a/mcp":
				sawMCPToolsList = true
				body = `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"kb-labs__mcp_diagnostics"}]}}`
			default:
				return &http.Response{
					StatusCode: http.StatusNotFound,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"code":"NOT_FOUND","message":"unknown route"}`)),
				}, nil
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
			}, nil
		}),
	}

	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		BaseURL:    "http://journey.local",
		Auth:       authMgr,
		HTTPClient: client,
	})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	autoWS := adapter.State().WorkspaceRoot

	stepsDir := filepath.Join("..", "..", "steps")
	specYAML := `schema: kb.journey-spec/v1
name: auth-http-mcp-e2e
scenarios:
  - id: mcp-secured-check
    name: Authenticate, call status API, and list MCP tools
    cases:
      - S-045.2
      - S-045.6
    auth:
      role: admin
      mode: secured
    steps:
      - id: login
        name: Acquire session via composite auth-login
        uses: steps/auth-login
        with:
          origin: http://journey.local
          email: admin@journey.local
          passwordEnv: KB_JOURNEY_UNUSED_TEST_PW
          role: admin
          mode: secured
      - id: status
        name: Call secured project status route
        http:
          method: GET
          url: /api/v1/projects/proj-a/status
        expect:
          status: 200
          jsonPath:
            data.project: proj-a
          noSecret: true
      - id: mcp-list
        name: Call project MCP tools/list
        mcp:
          url: /api/v1/projects/proj-a/mcp
          method: tools/list
        expect:
          status: 200
          contains:
            - kb-labs__mcp_diagnostics
          noSecret: true
`
	sp, loadedSteps, err := spec.ParseAndValidateSpec("auth-http-mcp.journey.yaml", []byte(specYAML), stepsDir, nil)
	if err != nil {
		_ = adapter.Close()
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	reportDir := t.TempDir()
	exec := &spec.Executor{
		Primitives: adapter,
		StepsDir:   stepsDir,
		Steps:      loadedSteps,
		RunConfig: cases.RunConfig{
			RunID:     "e2e-auth-mcp-1",
			Mode:      "secured",
			ReportDir: reportDir,
		},
	}
	res, err := exec.RunSpec(context.Background(), sp, nil)
	if err != nil {
		_ = adapter.Close()
		t.Fatalf("RunSpec: %v", err)
	}
	if err := adapter.Close(); err != nil {
		t.Fatalf("adapter.Close: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec pass, got report=%+v", res.Report)
	}
	if !sawBearer || !sawMCPToolsList {
		t.Fatalf("expected sawBearer=%v sawMCPToolsList=%v", sawBearer, sawMCPToolsList)
	}

	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	if strings.Contains(string(raw), testToken) || strings.Contains(string(raw), testCookie) {
		t.Fatalf("raw secret leaked into case-run.json")
	}
	if _, err := cases.ValidateCaseRunRawJSON(raw, reportDir); err != nil {
		t.Fatalf("ValidateCaseRunRawJSON failed: %v", err)
	}
	if _, err := os.Stat(autoWS); !os.IsNotExist(err) {
		t.Fatalf("expected auto-created temp workspace %q to be deleted on Close()", autoWS)
	}
}

func TestPrimitivesAdapterPreservesExactLargeMCPID(t *testing.T) {
	const exactID = "9007199254740993"
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			body := `{"jsonrpc":"2.0","id":` + exactID + `,"result":{"ok":true}}`
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
			}, nil
		}),
	}
	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		BaseURL:    "http://journey.local",
		HTTPClient: client,
	})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	defer func() { _ = adapter.Close() }()

	out, err := adapter.Execute(context.Background(), "mcp", map[string]any{
		"url":    "/mcp",
		"method": "tools/list",
		"id":     json.Number(exactID),
	}, nil)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	got, ok := out["id"].(json.Number)
	if !ok || got.String() != exactID {
		t.Fatalf("expected out[id] = json.Number(%s), got %T(%v)", exactID, out["id"], out["id"])
	}
}

func TestPrimitivesAdapterRejectsPathTraversal(t *testing.T) {
	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	autoWS := adapter.State().WorkspaceRoot

	outsideFile := filepath.Join(t.TempDir(), "escape.txt")
	_, err = adapter.Execute(context.Background(), "fs", map[string]any{
		"action":  "write",
		"path":    "../escape.txt",
		"content": "nope",
	}, nil)
	if !errors.Is(err, primitives.ErrPathTraversal) {
		_ = adapter.Close()
		t.Fatalf("expected ErrPathTraversal for ../escape.txt, got: %v", err)
	}

	_, err = adapter.Execute(context.Background(), "fs", map[string]any{
		"action":  "write",
		"path":    outsideFile,
		"content": "nope",
	}, nil)
	if !errors.Is(err, primitives.ErrPathTraversal) {
		_ = adapter.Close()
		t.Fatalf("expected ErrPathTraversal for absolute outside path, got: %v", err)
	}
	if _, statErr := os.Stat(outsideFile); !os.IsNotExist(statErr) {
		_ = adapter.Close()
		t.Fatalf("outside file should not have been created")
	}

	if err := adapter.Close(); err != nil {
		t.Fatalf("adapter.Close: %v", err)
	}
	if _, err := os.Stat(autoWS); !os.IsNotExist(err) {
		t.Fatalf("expected auto-created temp workspace %q to be deleted on Close()", autoWS)
	}
}

func TestExtractProjectIDFromJSON(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{name: "top-level project.id", raw: `{"ok":true,"project":{"id":"proj_abc123"}}`, want: "proj_abc123"},
		{name: "nested data.project.id", raw: `{"ok":true,"data":{"project":{"id":"proj_def456"}}}`, want: "proj_def456"},
		{name: "plain text", raw: "Registered demo (proj_xyz)", want: ""},
		{name: "missing project id", raw: `{"ok":true,"project":{}}`, want: ""},
		{name: "empty", raw: "", want: ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractProjectIDFromJSON(tc.raw); got != tc.want {
				t.Fatalf("extractProjectIDFromJSON(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestPrimitivesAdapterOmitsRoleAndModeInLocalMode(t *testing.T) {
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Header.Get("Authorization") != "" {
				t.Errorf("unexpected Authorization header in local mode: %q", r.Header.Get("Authorization"))
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"ok":true,"role":"local-admin"}`)),
			}, nil
		}),
	}
	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		BaseURL:    "http://journey.local",
		HTTPClient: client,
	})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	defer func() { _ = adapter.Close() }()

	cases := []struct {
		name   string
		params map[string]any
		auth   *spec.AuthSpec
	}{
		{
			name:   "local mode with local-admin role in AuthSpec",
			params: map[string]any{"method": "GET", "url": "/auth/me"},
			auth:   &spec.AuthSpec{Role: "local-admin", Mode: "local"},
		},
		{
			name:   "empty mode with local-admin role in AuthSpec",
			params: map[string]any{"method": "GET", "url": "/auth/me"},
			auth:   &spec.AuthSpec{Role: "local-admin", Mode: ""},
		},
		{
			name:   "explicit local mode and local-admin role in params",
			params: map[string]any{"method": "GET", "url": "/auth/me", "mode": "local", "role": "local-admin"},
			auth:   nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out, err := adapter.Execute(context.Background(), "http", tc.params, tc.auth)
			if err != nil {
				t.Fatalf("expected no error when omitting mode/role in local mode, got: %v", err)
			}
			if out["status"] != float64(200) && out["status"] != 200 {
				t.Fatalf("expected status 200, got %#v", out["status"])
			}
		})
	}
}

func TestPrimitivesAdapterAllowsPlatformRootButRejectsOutside(t *testing.T) {
	platformRoot := t.TempDir()
	outsideDir := t.TempDir()

	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		InstallRoot: platformRoot,
	})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	defer func() { _ = adapter.Close() }()

	platFile := filepath.Join(platformRoot, "state", "ok.txt")
	if _, err := adapter.Execute(context.Background(), "fs", map[string]any{
		"action":  "write",
		"path":    platFile,
		"content": "allowed",
	}, nil); err != nil {
		t.Fatalf("expected write inside PlatformRoot to succeed, got: %v", err)
	}

	readOut, err := adapter.Execute(context.Background(), "fs", map[string]any{
		"action": "read",
		"path":   platFile,
	}, nil)
	if err != nil {
		t.Fatalf("expected read inside PlatformRoot to succeed, got: %v", err)
	}
	if readOut["content"] != "allowed" {
		t.Fatalf("unexpected content: %#v", readOut["content"])
	}

	outsideFile := filepath.Join(outsideDir, "nope.txt")
	if _, err := adapter.Execute(context.Background(), "fs", map[string]any{
		"action": "read",
		"path":   outsideFile,
	}, nil); !errors.Is(err, primitives.ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for outside path, got: %v", err)
	}

	escapeViaPlatform := filepath.Join(platformRoot, "..", filepath.Base(outsideDir), "nope.txt")
	if _, err := adapter.Execute(context.Background(), "fs", map[string]any{
		"action": "read",
		"path":   escapeViaPlatform,
	}, nil); !errors.Is(err, primitives.ErrPathTraversal) {
		t.Fatalf("expected ErrPathTraversal for traversal escaping PlatformRoot, got: %v", err)
	}
}

func TestExecuteLoadedSpecWithMockGatewayAuthAndHeaderPreservation(t *testing.T) {
	const (
		adminPass    = "test-admin-secret-pw"
		issuedToken  = "gw-issued-bearer-token-777"
		customHeader = "Bearer explicitly-supplied-bad-token"
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/auth/login/cli":
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body["email"] != "admin@kb-labs.local" || body["password"] != adminPass {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  issuedToken,
				"refreshToken": "gw-refresh-777",
				"expiresIn":    600,
				"tenantId":     "tenant-mock",
			})
		case "/auth/me":
			authHdr := r.Header.Get("Authorization")
			switch authHdr {
			case "":
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"missing token"}`))
			case "Bearer " + issuedToken:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"email":"admin@kb-labs.local","tenantId":"tenant-mock"}`))
			case customHeader:
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"invalid explicit token"}`))
			default:
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":"unexpected auth header"}`))
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stepsDir := filepath.Join("..", "..", "steps")
	specYAML := `schema: kb.journey-spec/v1
name: live-gateway-auth-wiring
vars:
  baseUrl: "` + srv.URL + `"
scenarios:
  - id: auth-and-headers
    name: Login via gateway, preserve unauth and explicit headers
    cases:
      - S-041.2
      - S-041.3
    auth:
      role: admin
      mode: secured
    steps:
      - id: unauth-check
        name: Unauthenticated request with useAuth false gets 401
        http:
          method: GET
          url: "${{ vars.baseUrl }}/auth/me"
          useAuth: false
        expect:
          status: 401
          noSecret: true
      - id: admin-login
        name: Login against mock gateway
        uses: steps/auth-login
        with:
          origin: "${{ vars.baseUrl }}"
          email: "admin@kb-labs.local"
          passwordEnv: "KB_JOURNEY_ADMIN_PASSWORD"
          role: admin
          mode: secured
      - id: authed-me
        name: Authenticated request uses session token
        http:
          method: GET
          url: "${{ vars.baseUrl }}/auth/me"
        expect:
          status: 200
          contains:
            - admin@kb-labs.local
          noSecret: true
      - id: explicit-bad-header
        name: Explicit Authorization header is NOT overwritten by active session
        http:
          method: GET
          url: "${{ vars.baseUrl }}/auth/me"
          headers:
            Authorization: "` + customHeader + `"
        expect:
          status: 401
          contains:
            - invalid explicit token
          noSecret: true
`
	sp, loadedSteps, err := spec.ParseAndValidateSpec("live-gw-auth.journey.yaml", []byte(specYAML), stepsDir, nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	reportDir := t.TempDir()
	res, err := executeLoadedSpec(context.Background(), sp, loadedSteps, stepsDir, nil, specExecOptions{
		BaseURL: srv.URL,
		Mode:    "secured",
		RunID:   "gw-auth-wiring-1",
		Env: map[string]string{
			"KB_JOURNEY_ADMIN_PASSWORD": adminPass,
		},
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("executeLoadedSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec to pass, got report=%+v", res.Report)
	}

	raw, err := os.ReadFile(filepath.Join(reportDir, "case-run.json"))
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	if strings.Contains(string(raw), adminPass) || strings.Contains(string(raw), issuedToken) {
		t.Fatalf("raw secret leaked into case-run.json")
	}
}

func TestPrimitivesAdapterCLINonZeroExpectExitCodeAndEnv(t *testing.T) {
	installRoot := t.TempDir()
	wsRoot := t.TempDir()
	helper := filepath.Join(wsRoot, "emit-json")
	script := `#!/bin/sh
printf '{"ok":false,"error":{"code":"KB_PLUGIN_COMMAND_FAILED","correlationId":"corr-cli-42"},"envVal":"%s","unsetVal":"%s"}\n' "${CUSTOM_VAR-NONE}" "${SESSION_DROP-UNSET}"
exit "${FORCE_EXIT:-1}"
`
	if err := os.WriteFile(helper, []byte(script), 0o755); err != nil {
		t.Fatalf("write helper script: %v", err)
	}

	specYAML := `schema: kb.journey-spec/v1
name: cli-nonzero-and-env
scenarios:
  - id: expect-nonzero-pass
    name: Non-zero exit passes when expect.exitCode matches and exports correlationId
    cases:
      - S-270.3
    steps:
      - id: fail-cmd
        name: Run helper exiting 1
        cli:
          command: "` + helper + `"
          env:
            CUSTOM_VAR: per-step
          unsetEnv:
            - SESSION_DROP
        expect:
          exitCode: 1
          jsonPath:
            ok: false
            error.code: KB_PLUGIN_COMMAND_FAILED
            envVal: per-step
            unsetVal: UNSET
      - id: check-corr
        name: Consume extracted correlationId in follow-up CLI call
        cli:
          command: echo
          args:
            - "${{ steps.fail-cmd.out.correlationId }}"
        expect:
          exitCode: 0
          contains:
            - corr-cli-42
`
	sp, loaded, err := spec.ParseAndValidateSpec("cli-nonzero.journey.yaml", []byte(specYAML), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	res, err := executeLoadedSpec(context.Background(), sp, loaded, "", nil, specExecOptions{
		InstallRoot:   installRoot,
		WorkspaceRoot: wsRoot,
		RunID:         "cli-nonzero-pass",
		Env:           map[string]string{"SESSION_DROP": "should-be-dropped"},
		ReportDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("executeLoadedSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected pass, got report=%+v", res.Report)
	}

	// Verify mismatch fails cleanly via expect.exitCode assertion.
	mismatchYAML := `schema: kb.journey-spec/v1
name: cli-nonzero-mismatch
scenarios:
  - id: expect-nonzero-mismatch
    name: Mismatched exit code fails assertion
    cases:
      - S-270.3
    steps:
      - id: fail-cmd
        name: Run helper exiting 1 expecting 2
        cli:
          command: "` + helper + `"
        expect:
          exitCode: 2
`
	sp2, loaded2, err := spec.ParseAndValidateSpec("cli-mismatch.journey.yaml", []byte(mismatchYAML), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec mismatch: %v", err)
	}
	res2, err := executeLoadedSpec(context.Background(), sp2, loaded2, "", nil, specExecOptions{
		InstallRoot:   installRoot,
		WorkspaceRoot: wsRoot,
		RunID:         "cli-nonzero-mismatch",
		ReportDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("executeLoadedSpec mismatch: %v", err)
	}
	if res2.Passed {
		t.Fatalf("expected failure on exitCode mismatch")
	}
	if !strings.Contains(res2.Report.Steps[0].Message, "expect.exitCode=2 failed: got 1") {
		t.Fatalf("expected expect.exitCode mismatch message, got: %s", res2.Report.Steps[0].Message)
	}
}

func TestPrimitivesAdapterExportsJSONScalars(t *testing.T) {
	wsRoot := t.TempDir()
	cliHelper := filepath.Join(wsRoot, "cli-json")
	cliScript := `#!/bin/sh
printf '{"ok":false,"stdout":"fake","stderr":"fake","exitCode":99,"status":500,"topField":"top-val","data":{"runId":"run_123","executionId":"exec_456","topField":"data-loses","project":{"id":"proj_789"},"nested":{"skip":true}}}'
`
	if err := os.WriteFile(cliHelper, []byte(cliScript), 0o755); err != nil {
		t.Fatalf("write cli-json helper: %v", err)
	}

	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/auth/register":
				return &http.Response{
					StatusCode: http.StatusCreated,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"ok":true,"status":"pending","body":"fake","clientId":"cid_1","clientSecret":"csec_2","data":{"userId":"usr_3","activationUrl":"https://example.test/verify/abc","machineToken":"mt_4","accessToken":"at_5","refreshToken":"rt_6","nestedList":["a"]}}`)),
				}, nil
			case "/mcp":
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"jsonrpc":"2.0","id":77,"result":{"id":"should-not-overwrite","runId":"mcp_run_1","status":"inner-status","data":{"activationUrl":"https://mcp.test/go"}}}`)),
				}, nil
			default:
				return &http.Response{
					StatusCode: http.StatusNotFound,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"error":"not found"}`)),
				}, nil
			}
		}),
	}

	adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
		InstallRoot:   t.TempDir(),
		WorkspaceRoot: wsRoot,
		BaseURL:       "http://journey.local",
		HTTPClient:    client,
	})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	defer func() { _ = adapter.Close() }()

	// CLI scalar extraction + reserved key preservation.
	cliOut, err := adapter.Execute(context.Background(), "cli", map[string]any{
		"command": cliHelper,
	}, nil)
	if err != nil {
		t.Fatalf("cli execute: %v", err)
	}
	if cliOut["topField"] != "top-val" {
		t.Errorf("expected top-level topField=top-val, got %#v", cliOut["topField"])
	}
	if cliOut["runId"] != "run_123" || cliOut["executionId"] != "exec_456" || cliOut["projectId"] != "proj_789" {
		t.Errorf("missing extracted CLI scalars: runId=%#v executionId=%#v projectId=%#v", cliOut["runId"], cliOut["executionId"], cliOut["projectId"])
	}
	if _, hasNested := cliOut["nested"]; hasNested {
		t.Errorf("expected non-scalar nested object not exported, got %#v", cliOut["nested"])
	}
	if _, hasOk := cliOut["ok"]; hasOk {
		t.Errorf("reserved key ok should not be exported onto CLI output: %#v", cliOut["ok"])
	}
	if _, hasStatus := cliOut["status"]; hasStatus {
		t.Errorf("reserved key status should not be exported onto CLI output: %#v", cliOut["status"])
	}
	if cliOut["stdout"] == "fake" || cliOut["stderr"] == "fake" {
		t.Errorf("reserved stdout/stderr overwritten: stdout=%#v stderr=%#v", cliOut["stdout"], cliOut["stderr"])
	}
	if gotExit := cliOut["exitCode"]; gotExit != float64(0) && gotExit != 0 {
		t.Errorf("reserved exitCode overwritten: %#v", gotExit)
	}

	// HTTP scalar extraction + reserved key preservation.
	httpOut, err := adapter.Execute(context.Background(), "http", map[string]any{
		"method": "POST",
		"url":    "/auth/register",
	}, nil)
	if err != nil {
		t.Fatalf("http execute: %v", err)
	}
	for k, want := range map[string]any{
		"clientId":      "cid_1",
		"userId":        "usr_3",
		"clientSecret":  "csec_2",
		"machineToken":  "mt_4",
		"accessToken":   "at_5",
		"refreshToken":  "rt_6",
		"activationUrl": "https://example.test/verify/abc",
	} {
		if httpOut[k] != want {
			t.Errorf("httpOut[%q] = %#v, want %#v", k, httpOut[k], want)
		}
	}
	// DoHTTP keeps HTTPResult.Body/JSON redacted while ExtractedSecrets exposes scalar outputs in memory.
	bodyStr, _ := httpOut["body"].(string)
	for _, rawSecret := range []string{"csec_2", "mt_4", "at_5", "rt_6", "https://example.test/verify/abc"} {
		if strings.Contains(bodyStr, rawSecret) {
			t.Errorf("httpOut[body] leaked raw secret %q: %s", rawSecret, bodyStr)
		}
	}
	if !strings.Contains(bodyStr, "[REDACTED]") {
		t.Errorf("expected [REDACTED] in httpOut[body], got: %s", bodyStr)
	}
	if gotStatus := httpOut["status"]; gotStatus != float64(201) && gotStatus != 201 {
		t.Errorf("reserved HTTP status overwritten: %#v", gotStatus)
	}
	if httpOut["body"] == "fake" {
		t.Errorf("reserved HTTP body overwritten")
	}
	if _, hasOk := httpOut["ok"]; hasOk {
		t.Errorf("reserved key ok should not be exported onto HTTP output: %#v", httpOut["ok"])
	}
	if _, hasList := httpOut["nestedList"]; hasList {
		t.Errorf("expected non-scalar nestedList not exported, got %#v", httpOut["nestedList"])
	}

	// MCP scalar extraction from result without overwriting reserved id/status.
	mcpOut, err := adapter.Execute(context.Background(), "mcp", map[string]any{
		"url":    "/mcp",
		"method": "tools/call",
		"id":     77,
	}, nil)
	if err != nil {
		t.Fatalf("mcp execute: %v", err)
	}
	if mcpOut["runId"] != "mcp_run_1" || mcpOut["activationUrl"] != "https://mcp.test/go" {
		t.Errorf("missing extracted MCP scalars: runId=%#v activationUrl=%#v", mcpOut["runId"], mcpOut["activationUrl"])
	}
	if gotID := mcpOut["id"]; gotID != json.Number("77") && gotID != float64(77) && gotID != 77 {
		t.Errorf("reserved MCP id overwritten: %#v", gotID)
	}
	if gotStatus := mcpOut["status"]; gotStatus != float64(200) && gotStatus != 200 {
		t.Errorf("reserved MCP status overwritten: %#v", gotStatus)
	}
}

func TestPrimitivesAdapterExtractsLogExecutionID(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want any
		ok   bool
	}{
		{
			name: "extracts data.logs[0].executionId",
			raw:  `{"ok":true,"data":{"logs":[{"executionId":"exec_from_logs_1"},{"executionId":"exec_second"}]}}`,
			want: "exec_from_logs_1",
			ok:   true,
		},
		{
			name: "does not overwrite explicit data.executionId",
			raw:  `{"ok":true,"data":{"executionId":"exec_direct","logs":[{"executionId":"exec_from_logs"}]}}`,
			want: "exec_direct",
			ok:   true,
		},
		{
			name: "empty logs array ignored",
			raw:  `{"ok":true,"data":{"logs":[]}}`,
			ok:   false,
		},
		{
			name: "blank executionId ignored",
			raw:  `{"ok":true,"data":{"logs":[{"executionId":"   "}]}}`,
			ok:   false,
		},
		{
			name: "non-object logs[0] ignored",
			raw:  `{"ok":true,"data":{"logs":["not-an-object"]}}`,
			ok:   false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			out := map[string]any{"exitCode": 0, "stdout": tc.raw}
			exportJSONScalars(out, tc.raw)
			got, exists := out["executionId"]
			if exists != tc.ok {
				t.Fatalf("executionId exists=%v, want %v (out=%#v)", exists, tc.ok, out)
			}
			if tc.ok && got != tc.want {
				t.Fatalf("executionId = %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestExecuteLoadedSpecRedactsExtractedHTTPSecrets(t *testing.T) {
	const (
		clientSecret = "csec_e2e_secret_123456"
		accessToken  = "at_e2e_token_234567"
		refreshToken = "rt_e2e_refresh_345678"
		machineToken = "mt_e2e_machine_456789"
	)

	var (
		sawClientSecret bool
		sawAccessToken  bool
		sawRefreshToken bool
		sawMachineToken bool
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/auth/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"clientId":     "cid_e2e_1",
				"clientSecret": clientSecret,
			})
		case "/auth/token":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["clientId"] == "cid_e2e_1" && body["clientSecret"] == clientSecret {
				sawClientSecret = true
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  accessToken,
				"refreshToken": refreshToken,
			})
		case "/auth/logout/cli":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["refreshToken"] == refreshToken {
				sawRefreshToken = true
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case "/hosts/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"machineToken": machineToken,
			})
		case "/mcp":
			switch r.Header.Get("Authorization") {
			case "Bearer " + accessToken:
				sawAccessToken = true
				_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"tools": []any{}}})
			case "Bearer " + machineToken:
				sawMachineToken = true
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": map[string]any{"code": "KB_AUTH_MCP_CREDENTIAL_REQUIRED"}})
			default:
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false})
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	specYAML := `schema: kb.journey-spec/v1
name: http-secret-outputs-e2e
vars:
  baseUrl: "` + srv.URL + `"
scenarios:
  - id: machine-secrets
    name: Use extracted HTTP secrets end to end with zero leaks in case-run.json
    cases:
      - S-045.8
      - S-045.10
    steps:
      - id: reg
        name: Register machine identity
        http:
          method: POST
          url: "${{ vars.baseUrl }}/auth/register"
        expect:
          status: 201
          noSecret: true
      - id: tok
        name: Exchange client credentials
        http:
          method: POST
          url: "${{ vars.baseUrl }}/auth/token"
          body:
            clientId: "${{ steps.reg.out.clientId }}"
            clientSecret: "${{ steps.reg.out.clientSecret }}"
        expect:
          status: 200
          noSecret: true
      - id: mcp-ok
        name: Call MCP with accessToken
        http:
          method: POST
          url: "${{ vars.baseUrl }}/mcp"
          headers:
            Authorization: "Bearer ${{ steps.tok.out.accessToken }}"
        expect:
          status: 200
          noSecret: true
      - id: revoke
        name: Revoke refreshToken
        http:
          method: POST
          url: "${{ vars.baseUrl }}/auth/logout/cli"
          body:
            refreshToken: "${{ steps.tok.out.refreshToken }}"
        expect:
          status: 200
          noSecret: true
      - id: host-reg
        name: Register opaque host
        http:
          method: POST
          url: "${{ vars.baseUrl }}/hosts/register"
        expect:
          status: 201
          noSecret: true
      - id: mcp-opaque
        name: Confirm MCP rejects opaque machineToken
        http:
          method: POST
          url: "${{ vars.baseUrl }}/mcp"
          headers:
            Authorization: "Bearer ${{ steps.host-reg.out.machineToken }}"
        expect:
          status: 401
          jsonPath:
            ok: false
            error.code: KB_AUTH_MCP_CREDENTIAL_REQUIRED
          noSecret: true
`
	sp, loaded, err := spec.ParseAndValidateSpec("http-secrets-e2e.journey.yaml", []byte(specYAML), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	reportDir := t.TempDir()
	res, err := executeLoadedSpec(context.Background(), sp, loaded, "", nil, specExecOptions{
		BaseURL:   srv.URL,
		RunID:     "http-secrets-e2e-1",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("executeLoadedSpec: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected spec pass, got report=%+v", res.Report)
	}
	if !sawClientSecret || !sawAccessToken || !sawRefreshToken || !sawMachineToken {
		t.Fatalf("not all extracted secrets reached server: clientSecret=%v accessToken=%v refreshToken=%v machineToken=%v",
			sawClientSecret, sawAccessToken, sawRefreshToken, sawMachineToken)
	}

	raw, err := os.ReadFile(filepath.Join(reportDir, "case-run.json"))
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	for _, secret := range []string{clientSecret, accessToken, refreshToken, machineToken} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("raw secret %q leaked into case-run.json", secret)
		}
	}
}
