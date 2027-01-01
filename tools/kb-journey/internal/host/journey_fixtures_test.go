package host

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestLLMFixtureToolCallsAndFollowUp(t *testing.T) {
	fx, err := StartLLMFixture(context.Background())
	if err != nil {
		t.Fatalf("StartLLMFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	// Turn 1 with tools returns tool_calls.
	req1 := `{"tools":[{"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}],"messages":[{"role":"user","content":"inspect README"}]}`
	resp1, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req1))
	if err != nil {
		t.Fatalf("turn 1: %v", err)
	}
	defer resp1.Body.Close()
	body1, _ := io.ReadAll(resp1.Body)
	if !strings.Contains(string(body1), `"tool_calls"`) || !strings.Contains(string(body1), `"read_file"`) {
		t.Fatalf("expected tool_calls in turn 1, got: %s", string(body1))
	}

	// Turn 2 streaming with tool result returns grounded text + [DONE].
	req2 := `{"stream":true,"tools":[{"type":"function","function":{"name":"read_file"}}],"messages":[{"role":"user","content":"inspect README"},{"role":"tool","content":"README says hello"}]}`
	resp2, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req2))
	if err != nil {
		t.Fatalf("turn 2: %v", err)
	}
	defer resp2.Body.Close()
	body2, _ := io.ReadAll(resp2.Body)
	if !strings.Contains(string(body2), "README says hello") || !strings.Contains(string(body2), "data: [DONE]") {
		t.Fatalf("expected grounded follow-up stream, got: %s", string(body2))
	}

	// Turn 1 streaming with tools returns SSE tool_calls delta.
	req3 := `{"stream":true,"tools":[{"type":"function","function":{"name":"search_code"}}],"messages":[{"role":"user","content":"search"}]}`
	resp3, err := http.Post(fx.URL+"/v1/chat/completions", "application/json", bytes.NewBufferString(req3))
	if err != nil {
		t.Fatalf("turn 1 stream: %v", err)
	}
	defer resp3.Body.Close()
	body3, _ := io.ReadAll(resp3.Body)
	if !strings.Contains(string(body3), `"search_code"`) || !strings.Contains(string(body3), `"finish_reason":"tool_calls"`) {
		t.Fatalf("expected streaming tool_calls, got: %s", string(body3))
	}
}

func TestLoopbackReleaseAndWebhookFixtures(t *testing.T) {
	stage, err := StartStageFixture("cand-123", "abc123")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stage.Close() }()
	sr, err := http.Get(stage.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	sr.Body.Close()
	if sr.StatusCode != http.StatusOK {
		t.Fatalf("stage /health = %d", sr.StatusCode)
	}

	missing, err := StartMissingRegistryFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = missing.Close() }()
	mr, err := http.Get(missing.URL + "/release-index.json")
	if err != nil {
		t.Fatal(err)
	}
	mr.Body.Close()
	if mr.StatusCode != http.StatusNotFound {
		t.Fatalf("missing registry status = %d", mr.StatusCode)
	}

	tampered, err := StartTamperedRegistryFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tampered.Close() }()
	tr, err := http.Get(tampered.URL + "/@kb-labs/foo")
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	_ = json.NewDecoder(tr.Body).Decode(&doc)
	tr.Body.Close()
	if doc["name"] != "@kb-labs/foo" {
		t.Fatalf("unexpected tampered doc: %+v", doc)
	}

	wh, err := StartAutomationWebhookFixture()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = wh.Close() }()
	wr, err := http.Post(wh.URL, "application/json", bytes.NewBufferString(`{"grantId":"g-1"}`))
	if err != nil {
		t.Fatal(err)
	}
	wr.Body.Close()
	if wr.StatusCode != http.StatusOK {
		t.Fatalf("webhook status = %d", wr.StatusCode)
	}

	dir, id, err := CreateLocalFailingPlugin(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if id != "@acme/journey-error" {
		t.Fatalf("unexpected plugin id %q", id)
	}
	if _, err := os.Stat(filepath.Join(dir, "dist", "throw.js")); err != nil {
		t.Fatalf("missing throw.js: %v", err)
	}
}

func TestSeedSecuredAuthFixturesParsesActivationURLAndFetchesMe(t *testing.T) {
	var currentUser string
	var inviteSeq int
	var patOwner string
	tokensByEmail := make(map[string]string)

	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			email := body["email"]
			if email == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing email"})
				return
			}
			currentUser = email
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/auth/me":
			writeJSON(w, http.StatusOK, map[string]any{"userId": "uid-" + currentUser, "email": currentUser})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/invites":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["role"] != "admin" && body["role"] != "member" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid role"})
				return
			}
			inviteSeq++
			tok := "tok/invite+" + body["email"]
			tokensByEmail[tok] = body["email"]
			writeJSON(w, http.StatusCreated, map[string]any{
				"inviteId":      "inv-" + string(rune('0'+inviteSeq)),
				"activationUrl": "http://127.0.0.1/activate/" + strings.ReplaceAll(strings.ReplaceAll(tok, "/", "%2F"), "+", "%2B"),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/activate":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if _, ok := tokensByEmail[body["token"]]; !ok {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unknown token"})
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/auth/invites/") && strings.HasSuffix(r.URL.Path, "/revoke"):
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/tokens":
			patOwner = currentUser
			writeJSON(w, http.StatusCreated, map[string]any{"token": "pat-vasya-123"})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	res, err := SeedSecuredAuthFixtures(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", "Member!1", "Act!1")
	if err != nil {
		t.Fatalf("SeedSecuredAuthFixtures: %v", err)
	}
	if res.OwnerUserID != "uid-admin@kb-labs.local" {
		t.Fatalf("OwnerUserID = %q", res.OwnerUserID)
	}
	if res.MemberUserID != "uid-member@kb-labs.local" {
		t.Fatalf("MemberUserID = %q", res.MemberUserID)
	}
	if res.VasyaUserID != "uid-vasya@kb-labs.local" {
		t.Fatalf("VasyaUserID = %q", res.VasyaUserID)
	}
	if res.VasyaPATToken != "pat-vasya-123" || patOwner != "vasya@kb-labs.local" {
		t.Fatalf("PAT = %q owned by %q", res.VasyaPATToken, patOwner)
	}
	if res.InviteID == "" || res.InviteToken != "tok/invite+seeded-pending-invite@kb-labs.local" {
		t.Fatalf("unexpected pending invite: id=%q tok=%q", res.InviteID, res.InviteToken)
	}
	if res.RevokedInviteToken != "tok/invite+revoked-user@kb-labs.local" {
		t.Fatalf("unexpected revoked invite token: %q", res.RevokedInviteToken)
	}
}

func TestAuthenticateCLISessionWritesSessionFile(t *testing.T) {
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/auth/login/cli" {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
			return
		}
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["email"] != "admin@kb-labs.local" || body["password"] != "Secret!123" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "bad creds"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"accessToken":  "acc-tok-123",
			"refreshToken": "ref-tok-456",
			"expiresIn":    600,
		})
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	kbHome := filepath.Join(t.TempDir(), ".kb")
	if err := AuthenticateCLISession(context.Background(), fx.URL, kbHome, "admin@kb-labs.local", "Secret!123"); err != nil {
		t.Fatalf("AuthenticateCLISession: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(kbHome, "session.json"))
	if err != nil {
		t.Fatalf("read session.json: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode session.json: %v", err)
	}
	if doc["accessToken"] != "acc-tok-123" || doc["refreshToken"] != "ref-tok-456" || doc["gatewayUrl"] != fx.URL {
		t.Fatalf("unexpected session.json: %+v", doc)
	}
}

func TestStartStagedBinaryFixture(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "linux")
	if err := os.MkdirAll(sub, 0o750); err != nil {
		t.Fatal(err)
	}
	want := []byte("kb-create-binary-bytes")
	if err := os.WriteFile(filepath.Join(sub, "kb-create-linux-amd64"), want, 0o755); err != nil {
		t.Fatal(err)
	}
	fx, err := StartStagedBinaryFixture(dir)
	if err != nil {
		t.Fatalf("StartStagedBinaryFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	resp, err := http.Get(fx.URL + "/v2.124.0-canary.abc-binaries/kb-create-linux-amd64")
	if err != nil {
		t.Fatalf("GET binary: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET binary status = %d, want 200", resp.StatusCode)
	}
	got, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(got, want) {
		t.Fatalf("GET binary body = %q, want %q", got, want)
	}

	miss, err := http.Get(fx.URL + "/v2.124.0-canary.abc-binaries/kb-create-missing")
	if err != nil {
		t.Fatalf("GET missing: %v", err)
	}
	miss.Body.Close()
	if miss.StatusCode != http.StatusNotFound {
		t.Fatalf("GET missing status = %d, want 404", miss.StatusCode)
	}
}

func TestStartStagedBinaryFixturePlatformFallbackAndChecksums(t *testing.T) {
	dir := t.TempDir()
	wantCreate := []byte("kb-create-bare-binary-bytes")
	wantDev := []byte("kb-dev-bare-binary-bytes")
	if err := os.WriteFile(filepath.Join(dir, "kb-create"), wantCreate, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "kb-dev"), wantDev, 0o755); err != nil {
		t.Fatal(err)
	}
	fx, err := StartStagedBinaryFixture(dir)
	if err != nil {
		t.Fatalf("StartStagedBinaryFixture: %v", err)
	}
	defer func() { _ = fx.Close() }()

	resp, err := http.Get(fx.URL + "/v2.125.0-canary.test-binaries/kb-create-linux-amd64")
	if err != nil {
		t.Fatalf("GET kb-create-linux-amd64: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET kb-create-linux-amd64 status = %d, want 200", resp.StatusCode)
	}
	gotCreate, _ := io.ReadAll(resp.Body)
	if !bytes.Equal(gotCreate, wantCreate) {
		t.Fatalf("GET kb-create-linux-amd64 body = %q, want %q", gotCreate, wantCreate)
	}

	csResp, err := http.Get(fx.URL + "/v2.125.0-canary.test-binaries/checksums.txt")
	if err != nil {
		t.Fatalf("GET checksums.txt: %v", err)
	}
	defer csResp.Body.Close()
	if csResp.StatusCode != http.StatusOK {
		t.Fatalf("GET checksums.txt status = %d, want 200", csResp.StatusCode)
	}
	csBodyBytes, _ := io.ReadAll(csResp.Body)
	csBody := string(csBodyBytes)

	createSum := sha256.Sum256(wantCreate)
	createHex := hex.EncodeToString(createSum[:])
	devSum := sha256.Sum256(wantDev)
	devHex := hex.EncodeToString(devSum[:])
	for _, wantLine := range []string{
		fmt.Sprintf("%s  kb-create", createHex),
		fmt.Sprintf("%s  kb-create-%s-%s", createHex, runtime.GOOS, runtime.GOARCH),
		fmt.Sprintf("%s  kb-dev", devHex),
		fmt.Sprintf("%s  kb-dev-%s-%s", devHex, runtime.GOOS, runtime.GOARCH),
	} {
		if !strings.Contains(csBody, wantLine) {
			t.Errorf("checksums.txt missing %q; got:\n%s", wantLine, csBody)
		}
	}
}

func TestGrantProjectPluginAccessRoleRefreshesCatalogAndHandlesConflict(t *testing.T) {
	refreshed := false
	roleCreated := false
	accessGranted := false
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/plugins/registry":
			refreshed = true
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/admin/rbac/catalog":
			plugins := []map[string]any{}
			if refreshed {
				plugins = append(plugins, map[string]any{
					"pluginId":           "@acme/audit-demo",
					"accessPermissionId": "plugin:@acme/audit-demo:access",
				})
			}
			writeJSON(w, http.StatusOK, map[string]any{"plugins": plugins})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/roles":
			roleCreated = true
			writeJSON(w, http.StatusConflict, map[string]any{"error": "exists"})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/projects/proj-a/access":
			accessGranted = true
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	if err := GrantProjectPluginAccessRole(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", "proj-a", "vasya-id", "audit-demo-access", "@acme/audit-demo"); err != nil {
		t.Fatalf("GrantProjectPluginAccessRole: %v", err)
	}
	if !refreshed || !roleCreated || !accessGranted {
		t.Fatalf("expected refreshed=%v roleCreated=%v accessGranted=%v to all be true", refreshed, roleCreated, accessGranted)
	}
}

func TestGrantProjectPluginAccessRoleUnwrapsDataEnvelope(t *testing.T) {
	roleCreated := false
	accessGranted := false
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/plugins/registry":
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/admin/rbac/catalog":
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": true,
				"data": map[string]any{
					"plugins": []map[string]any{
						{
							"pluginId":           "@acme/audit-demo",
							"accessPermissionId": "plugin:@acme/audit-demo:access",
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/roles":
			roleCreated = true
			writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/projects/proj-a/access":
			accessGranted = true
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	if err := GrantProjectPluginAccessRole(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", "proj-a", "vasya-id", "audit-demo-access", "@acme/audit-demo"); err != nil {
		t.Fatalf("GrantProjectPluginAccessRole with data.plugins envelope: %v", err)
	}
	if !roleCreated || !accessGranted {
		t.Fatalf("expected roleCreated=%v accessGranted=%v to all be true", roleCreated, accessGranted)
	}
}

func TestSetProjectVisibilitySendsPrivateAccessUpdate(t *testing.T) {
	var gotBody map[string]any
	var gotCSRF, gotCookie string
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			http.SetCookie(w, &http.Cookie{Name: "kb_session", Value: "sess-1", Path: "/"})
			http.SetCookie(w, &http.Cookie{Name: "kb_csrf", Value: "csrf-xyz", Path: "/"})
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/projects/proj-beta/access":
			gotCSRF = r.Header.Get("X-CSRF-Token")
			gotCookie = r.Header.Get("Cookie")
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	if err := SetProjectVisibility(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", "proj-beta", "private"); err != nil {
		t.Fatalf("SetProjectVisibility: %v", err)
	}
	if gotBody["visibility"] != "private" || len(gotBody) != 1 {
		t.Fatalf("unexpected PUT body: %+v", gotBody)
	}
	if gotCSRF != "csrf-xyz" {
		t.Fatalf("X-CSRF-Token = %q, want csrf-xyz", gotCSRF)
	}
	if !strings.Contains(gotCookie, "kb_session=sess-1") {
		t.Fatalf("Cookie header missing session cookie: %q", gotCookie)
	}
}

func TestCreateAuditDemoPluginUsesDistCommandsRunHandler(t *testing.T) {
	pluginDir, pluginID, err := CreateAuditDemoPlugin(t.TempDir())
	if err != nil {
		t.Fatalf("CreateAuditDemoPlugin: %v", err)
	}
	if pluginID != "@acme/audit-demo" {
		t.Fatalf("pluginID = %q, want @acme/audit-demo", pluginID)
	}
	for _, rel := range []string{"dist/manifest.js", "dist/manifest.json"} {
		raw, rErr := os.ReadFile(filepath.Join(pluginDir, rel))
		if rErr != nil {
			t.Fatalf("read %s: %v", rel, rErr)
		}
		if !strings.Contains(string(raw), "dist/commands/run.js") {
			t.Errorf("%s missing dist/commands/run.js handler; got:\n%s", rel, string(raw))
		}
	}
}

func TestStartProjectHostAgentRegistersWritesConfigAndWaitsConnected(t *testing.T) {
	var gotReg map[string]any
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/register":
			_ = json.NewDecoder(r.Body).Decode(&gotReg)
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": true,
				"data": map[string]any{
					"clientId":     "cid-test",
					"clientSecret": "csec-test",
					"hostId":       "host-test",
					"namespaceId":  "ns-test",
				},
			})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	tmp := t.TempDir()
	activeRoot := filepath.Join(tmp, "active")
	binDir := filepath.Join(activeRoot, "node_modules", "@kb-labs", "host-agent-app", "dist")
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		t.Fatal(err)
	}
	fakeBin := `const fs = require('node:fs');
const path = require('node:path');
const cfgPath = path.join(process.env.KB_HOME, 'agent.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
if (!cfg.clientId || !cfg.clientSecret || !cfg.hostId || cfg.execution !== undefined) {
  console.error('bad agent.json', cfg);
  process.exit(2);
}
console.log(JSON.stringify({ level: 'info', msg: 'Connected to Gateway', hostId: cfg.hostId }));
setInterval(() => {}, 10000);
`
	if err := os.WriteFile(filepath.Join(binDir, "bin.js"), []byte(fakeBin), 0o600); err != nil {
		t.Fatal(err)
	}
	workDir := filepath.Join(tmp, "work")
	projectDir := filepath.Join(tmp, "proj-a")
	if err := os.MkdirAll(projectDir, 0o750); err != nil {
		t.Fatal(err)
	}

	stop, err := StartProjectHostAgent(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", tmp, activeRoot, workDir, "proj-a", projectDir)
	if err != nil {
		t.Fatalf("StartProjectHostAgent: %v", err)
	}
	defer stop()

	if gotReg["name"] != "journey-audit-exec-host" || gotReg["projectId"] != "proj-a" {
		t.Fatalf("unexpected /auth/register body: %+v", gotReg)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(workDir, "host-agent-home", ".kb", "agent.json"))
	if err != nil {
		t.Fatalf("read agent.json: %v", err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(cfgBytes, &cfg); err != nil {
		t.Fatalf("decode agent.json: %v", err)
	}
	if cfg["clientId"] != "cid-test" || cfg["hostId"] != "host-test" || cfg["namespaceId"] != "ns-test" || cfg["gatewayUrl"] != fx.URL {
		t.Fatalf("unexpected agent.json: %+v", cfg)
	}
	if _, hasExec := cfg["execution"]; hasExec {
		t.Fatalf("expected execution field omitted, got: %+v", cfg["execution"])
	}
}

func TestGrantProjectPluginAccessRoleReportsPluginIDsWhenMissing(t *testing.T) {
	fx, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/login":
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/plugins/registry":
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": true,
				"data": map[string]any{
					"manifests": []map[string]any{
						{"pluginId": "@kb-labs/existing-reg"},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/admin/rbac/catalog":
			writeJSON(w, http.StatusOK, map[string]any{
				"plugins": []map[string]any{
					{
						"pluginId":           "@kb-labs/existing-cat",
						"accessPermissionId": "plugin:@kb-labs/existing-cat:access",
					},
				},
			})
		default:
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = fx.Close() }()

	gErr := GrantProjectPluginAccessRole(context.Background(), fx.URL, "admin@kb-labs.local", "Owner!1", "proj-a", "vasya-id", "audit-demo-access", "@acme/audit-demo")
	if gErr == nil {
		t.Fatal("expected error when plugin permission is absent from catalog")
	}
	msg := gErr.Error()
	for _, want := range []string{"@kb-labs/existing-reg", "@kb-labs/existing-cat", "plugin:@acme/audit-demo:access"} {
		if !strings.Contains(msg, want) {
			t.Errorf("error missing %q; got: %s", want, msg)
		}
	}
}

func TestRegistryFixturesUpstreamProxyMode(t *testing.T) {
	var upstream *LoopbackFixture
	upstream, err := startLoopbackHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, ".tgz"):
			w.Header().Set("Content-Type", "application/gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "clean-tarball-bytes:"+r.URL.Path)
		default:
			pkg := strings.TrimPrefix(r.URL.Path, "/")
			writeJSON(w, http.StatusOK, map[string]any{
				"name": pkg,
				"dist": map[string]any{
					"tarball": upstream.URL + "/" + pkg + "/-/pkg-1.0.0.tgz",
				},
			})
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = upstream.Close() }()

	// Missing fixture: 404 only for @kb-labs/adapters-openai; proxy + rewrite for others.
	missing, err := StartMissingRegistryFixture(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = missing.Close() }()

	rMiss, err := http.Get(missing.URL + "/@kb-labs/adapters-openai")
	if err != nil {
		t.Fatal(err)
	}
	rMiss.Body.Close()
	if rMiss.StatusCode != http.StatusNotFound {
		t.Fatalf("missing fixture adapters-openai metadata status = %d, want 404", rMiss.StatusCode)
	}
	rMissEnc, err := http.Get(missing.URL + "/%40kb-labs%2Fadapters-openai")
	if err != nil {
		t.Fatal(err)
	}
	rMissEnc.Body.Close()
	if rMissEnc.StatusCode != http.StatusNotFound {
		t.Fatalf("missing fixture encoded adapters-openai metadata status = %d, want 404", rMissEnc.StatusCode)
	}
	rMissTgz, err := http.Get(missing.URL + "/@kb-labs/adapters-openai/-/adapters-openai-1.0.0.tgz")
	if err != nil {
		t.Fatal(err)
	}
	rMissTgz.Body.Close()
	if rMissTgz.StatusCode != http.StatusNotFound {
		t.Fatalf("missing fixture adapters-openai tgz status = %d, want 404", rMissTgz.StatusCode)
	}
	rOther, err := http.Get(missing.URL + "/@kb-labs/core-runtime")
	if err != nil {
		t.Fatal(err)
	}
	otherBody, _ := io.ReadAll(rOther.Body)
	rOther.Body.Close()
	if rOther.StatusCode != http.StatusOK {
		t.Fatalf("missing fixture core-runtime status = %d, want 200", rOther.StatusCode)
	}
	if !strings.Contains(string(otherBody), missing.URL) || strings.Contains(string(otherBody), upstream.URL) {
		t.Fatalf("expected metadata tarball URL rewritten to %s, got: %s", missing.URL, string(otherBody))
	}

	// Tampered fixture: corrupt only @kb-labs/adapters-openai .tgz; proxy others cleanly.
	tampered, err := StartTamperedRegistryFixture(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tampered.Close() }()

	rTampMeta, err := http.Get(tampered.URL + "/@kb-labs/adapters-openai")
	if err != nil {
		t.Fatal(err)
	}
	tampMetaBody, _ := io.ReadAll(rTampMeta.Body)
	rTampMeta.Body.Close()
	if rTampMeta.StatusCode != http.StatusOK || !strings.Contains(string(tampMetaBody), tampered.URL) {
		t.Fatalf("tampered fixture metadata status=%d body=%s", rTampMeta.StatusCode, string(tampMetaBody))
	}
	rTampTgz, err := http.Get(tampered.URL + "/@kb-labs/adapters-openai/-/adapters-openai-1.0.0.tgz")
	if err != nil {
		t.Fatal(err)
	}
	tampTgzBody, _ := io.ReadAll(rTampTgz.Body)
	rTampTgz.Body.Close()
	if rTampTgz.StatusCode != http.StatusOK || string(tampTgzBody) != "tampered-archive-bytes-mismatching-integrity" {
		t.Fatalf("tampered fixture adapters-openai tgz status=%d body=%q", rTampTgz.StatusCode, string(tampTgzBody))
	}
	rCleanTgz, err := http.Get(tampered.URL + "/@kb-labs/core-runtime/-/core-runtime-1.0.0.tgz")
	if err != nil {
		t.Fatal(err)
	}
	cleanTgzBody, _ := io.ReadAll(rCleanTgz.Body)
	rCleanTgz.Body.Close()
	if rCleanTgz.StatusCode != http.StatusOK || !strings.HasPrefix(string(cleanTgzBody), "clean-tarball-bytes:") {
		t.Fatalf("tampered fixture core-runtime tgz status=%d body=%q", rCleanTgz.StatusCode, string(cleanTgzBody))
	}
}

func TestCreateJourneyWorkflowCommandPluginEnvelopeFields(t *testing.T) {
	pluginDir, _, err := CreateJourneyWorkflowCommandPlugin(t.TempDir())
	if err != nil {
		t.Fatalf("CreateJourneyWorkflowCommandPlugin: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(pluginDir, "dist", "commands", "fail.js"))
	if err != nil {
		t.Fatalf("read fail.js: %v", err)
	}
	src := string(raw)
	for _, want := range []string{"area: 'runtime'", "stage: 'run'", "severity: 'error'"} {
		if !strings.Contains(src, want) {
			t.Errorf("fail.js envelope missing %q", want)
		}
	}
}
