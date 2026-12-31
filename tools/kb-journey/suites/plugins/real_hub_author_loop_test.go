package plugins

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/fixtures/registryhub"
)

func TestExternalAuthorSuiteWiringAndSecretGuard(t *testing.T) {
	suite := NewExternalAuthorSuite(ExternalAuthorConfig{
		Handle: "alice",
	})
	if suite == nil {
		t.Fatal("expected non-nil suite")
	}
	if suite.Name != "plugins-external-author-hub-loop" {
		t.Fatalf("unexpected suite name: %s", suite.Name)
	}
	if err := suite.Validate(); err != nil {
		t.Fatalf("expected valid suite definition: %v", err)
	}

	if err := ValidateRegisterJSON([]byte(`{"handle":"alice","scopes":["registry:publish"],"recoveryCodesPath":"/tmp/codes"}`)); err != nil {
		t.Fatalf("expected valid secret-free register JSON: %v", err)
	}
	if err := ValidateRegisterJSON([]byte(`{"ok":true,"data":{"handle":"alice","recoveryCodesPath":"/tmp/codes"}}`)); err != nil {
		t.Fatalf("expected valid wrapped register JSON: %v", err)
	}
	if err := ValidateRegisterJSON([]byte(`{"handle":"alice","recoveryCodes":["ABCD"]}`)); err == nil {
		t.Fatal("expected ValidateRegisterJSON to reject leaked recoveryCodes")
	}
	if err := ValidateRegisterJSON([]byte(`{"handle":"alice","token":"secret"}`)); err == nil {
		t.Fatal("expected ValidateRegisterJSON to reject leaked raw token")
	}

	if err := ValidateUnauthenticatedStatusJSON([]byte(`{"authenticated":false}`)); err != nil {
		t.Fatalf("compact unauthenticated status failed: %v", err)
	}
	if err := ValidateUnauthenticatedStatusJSON([]byte("{\n  \"authenticated\": false,\n  \"status\": \"Not signed in\"\n}")); err != nil {
		t.Fatalf("pretty unauthenticated status failed: %v", err)
	}
	if err := ValidateUnauthenticatedStatusJSON([]byte(`{"authenticated":true}`)); err == nil {
		t.Fatal("expected authenticated=true to fail")
	}
	if err := ValidateUnauthenticatedStatusJSON([]byte(`{"status":"Not signed in"}`)); err == nil {
		t.Fatal("expected missing authenticated field to fail")
	}
}

func TestReadSavedTokenUsesSDKOriginKeyedSchema(t *testing.T) {
	home := t.TempDir()
	store := map[string]any{
		"version": 1,
		"tokens": map[string]any{
			"https://platform-a.local": map[string]any{
				"gatewayUrl": "https://platform-a.local",
				"token":      "kbl_pat_platformA_value",
				"scopes":     []string{"plugins:write"},
				"createdAt":  time.Now().UnixMilli(),
			},
			"http://127.0.0.1:41001": map[string]any{
				"gatewayUrl": "http://127.0.0.1:41001",
				"token":      "kbl_pat_hubB_value",
				"handle":     "alice",
				"scopes":     []string{"registry:publish"},
				"createdAt":  time.Now().UnixMilli(),
			},
		},
	}
	raw, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "tokens.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := readSavedToken(home, "http://127.0.0.1:41001/")
	if err != nil {
		t.Fatalf("readSavedToken failed: %v", err)
	}
	if got != "kbl_pat_hubB_value" {
		t.Fatalf("expected Hub B token, got %q", got)
	}
	if _, err := readSavedToken(home, "http://127.0.0.1:49999"); err == nil {
		t.Fatal("expected missing origin lookup to fail")
	}
	// Reject mismatched origin key vs entry.gatewayUrl
	mismatch := `{"version":1,"tokens":{"http://127.0.0.1:41001":{"gatewayUrl":"http://127.0.0.1:42002","token":"bad","createdAt":1700000000000}}}`
	if err := os.WriteFile(filepath.Join(home, "tokens.json"), []byte(mismatch), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSavedToken(home, "http://127.0.0.1:41001"); err == nil {
		t.Fatal("expected mismatched origin key to fail")
	}
	// Reject missing createdAt
	noCreatedAt := `{"version":1,"tokens":{"http://127.0.0.1:41001":{"gatewayUrl":"http://127.0.0.1:41001","token":"bad"}}}`
	if err := os.WriteFile(filepath.Join(home, "tokens.json"), []byte(noCreatedAt), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSavedToken(home, "http://127.0.0.1:41001"); err == nil {
		t.Fatal("expected missing createdAt to fail")
	}
	// Reject legacy array schema
	if err := os.WriteFile(filepath.Join(home, "tokens.json"), []byte(`[{"gatewayUrl":"http://127.0.0.1:41001","token":"bad"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSavedToken(home, "http://127.0.0.1:41001"); err == nil {
		t.Fatal("expected invalid array schema to fail")
	}
}

func TestSuiteDeferTerminatesRealHubProcessesOnIntermediateFailure(t *testing.T) {
	serverJS := filepath.Join(t.TempDir(), "health-server.mjs")
	src := `import http from 'node:http';
const port = Number(process.env.GATEWAY_PORT || process.env.KB_REGISTRY_PORT || process.env.KB_STATE_DAEMON_PORT);
if (!Number.isInteger(port) || port <= 0) {
  process.exit(2);
}
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ready: true, status: 'ok' }));
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`
	if err := os.WriteFile(serverJS, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}

	var (
		gwURL    string
		regURL   string
		stateURL string
		workDir  string
	)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	suite := cases.NewSuite("real-hub-defer-on-failure")
	suite.Step("start real hub fixture and workspace", []string{"S-026.8"}, func(ctx *cases.Context) error {
		inst, err := registryhub.Start(ctx.Ctx, registryhub.Config{
			GatewayCmd:        []string{"node", serverJS},
			RegistryCmd:       []string{"node", serverJS},
			StateDaemonCmd:    []string{"node", serverJS},
			AllowPublicSignup: true,
			StartupTimeout:    10 * time.Second,
		})
		if err != nil {
			return err
		}
		ctx.Defer(func() {
			_ = inst.Close()
		})
		workDir, err = os.MkdirTemp("", "kb-real-defer-*")
		if err != nil {
			return err
		}
		dir := workDir
		ctx.Defer(func() {
			_ = os.RemoveAll(dir)
		})
		gwURL = inst.GatewayURL
		regURL = inst.RegistryURL
		stateURL = inst.StateDaemonURL

		resp, err := client.Get(gwURL + "/ready")
		if err != nil {
			return err
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected live gateway /ready=200, got %d", resp.StatusCode)
		}
		return nil
	})
	suite.Step("forced intermediate failure", []string{"S-026.10"}, func(_ *cases.Context) error {
		return errors.New("forced intermediate failure")
	})

	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("unexpected run error: %v", err)
	}
	if res.Passed {
		t.Fatal("expected suite failure")
	}
	if len(res.Report.Steps) != 2 {
		t.Fatalf("expected 2 executed steps, got %d", len(res.Report.Steps))
	}
	if res.Report.Steps[0].Status != "PASS" {
		t.Fatalf("expected setup step to pass, got %s: %s", res.Report.Steps[0].Status, res.Report.Steps[0].Message)
	}
	if res.Report.Steps[1].Status != "FAIL" || !strings.Contains(res.Report.Steps[1].Message, "forced intermediate failure") {
		t.Fatalf("expected forced intermediate failure as sole failure, got %+v", res.Report.Steps[1])
	}
	if workDir == "" || gwURL == "" || regURL == "" || stateURL == "" {
		t.Fatal("expected setup step to populate workDir and all three service URLs")
	}
	if _, statErr := os.Stat(workDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected temp workspace %s to be deleted on failure", workDir)
	}
	for name, url := range map[string]string{
		"gateway":     gwURL + "/ready",
		"registry":    regURL + "/health",
		"stateDaemon": stateURL + "/ready",
	} {
		resp, reqErr := client.Get(url)
		if reqErr == nil {
			_ = resp.Body.Close()
			t.Fatalf("expected %s (%s) to be terminated after deferred Close()", name, url)
		}
	}
}

func TestExternalAuthorSuiteRealHubLoop(t *testing.T) {
	if strings.TrimSpace(os.Getenv("KB_JOURNEY_REAL_HUB_BINARIES")) != "1" {
		t.Skip("set KB_JOURNEY_REAL_HUB_BINARIES=1 with gateway/registry/state-daemon commands to run live Hub B author loop")
	}
	gw := strings.Fields(os.Getenv("KB_JOURNEY_HUB_GATEWAY_CMD"))
	reg := strings.Fields(os.Getenv("KB_JOURNEY_HUB_REGISTRY_CMD"))
	state := strings.Fields(os.Getenv("KB_JOURNEY_HUB_STATE_CMD"))
	if len(gw) == 0 || len(reg) == 0 || len(state) == 0 {
		t.Fatal("KB_JOURNEY_HUB_GATEWAY_CMD, KB_JOURNEY_HUB_REGISTRY_CMD, and KB_JOURNEY_HUB_STATE_CMD are required")
	}
	suite := NewExternalAuthorSuite(ExternalAuthorConfig{
		CLIBin: os.Getenv("KB_JOURNEY_CLI_PATH"),
		Hub: registryhub.Config{
			GatewayCmd:        gw,
			RegistryCmd:       reg,
			StateDaemonCmd:    state,
			AllowPublicSignup: true,
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	res, err := suite.Run(ctx, cases.RunConfig{
		Mode:      "local",
		ReportDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("external author suite failed to execute: %v", err)
	}
	if !res.Passed {
		t.Fatalf("external author suite did not pass: %+v", res.CaseRun)
	}
}
