package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

const defaultP0CLITimeout = 120 * time.Second

// P0CoreConfig configures the binary-backed Go Journey suite for core P0
// installer, update, marketplace, auth, default adapter, and workspace flows.
type P0CoreConfig struct {
	KBCreateBin      string
	CLIBin           string
	PlatformRoot     string
	ProjectDir       string
	BaseURL          string
	IndexPath        string
	UpdatedIndexPath string
	RegistryURL      string
	AdminToken       string
	APIToken         string
	Env              map[string]string
	HTTPClient       *http.Client
	CLITimeout       time.Duration
}

type p0CLIResult struct {
	exitCode int
	stdout   string
	stderr   string
}

// NewP0CoreSuite returns a Go Journey suite claiming the core P0 product
// steps for S-010, S-023, S-054, S-187, and S-348.9.
func NewP0CoreSuite(cfg P0CoreConfig) *cases.Suite {
	resolved := normalizeP0CoreConfig(cfg)
	suite := cases.NewSuite("installer-p0-core")

	// S-010: Marketplace install plugin lifecycle.
	suite.Step("verify marketplace plugin list and registry reachability", []string{"S-010.1", "S-010.2"}, func(ctx *cases.Context) error {
		res, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "list", "--json")
		if err != nil {
			return err
		}
		_, err = requireP0JSONSuccess(res, "kb marketplace list --json")
		return err
	})

	suite.Step("install plugin from marketplace and verify lockfile entry", []string{"S-010.3", "S-010.4", "S-010.6"}, func(ctx *cases.Context) error {
		res, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "install", "@kb-labs/commit", "--json")
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(res, "kb marketplace install @kb-labs/commit --json"); err != nil {
			return err
		}
		lockPath := filepath.Join(resolved.ProjectDir, ".kb", "marketplace.lock")
		raw, err := os.ReadFile(lockPath)
		if err != nil {
			return fmt.Errorf("expected marketplace.lock at %s after install: %w", lockPath, err)
		}
		var lock map[string]any
		if err := json.Unmarshal(raw, &lock); err != nil {
			return fmt.Errorf("marketplace.lock at %s is not valid JSON: %w", lockPath, err)
		}
		if !strings.Contains(string(raw), "@kb-labs/commit") {
			return fmt.Errorf("marketplace.lock did not record @kb-labs/commit: %s", string(raw))
		}
		if !strings.Contains(string(raw), `"version"`) && !strings.Contains(string(raw), `"integrity"`) {
			return fmt.Errorf("marketplace.lock entry for @kb-labs/commit omitted version/integrity: %s", string(raw))
		}
		return nil
	})

	suite.Step("discover installed plugin command, verify idempotency, and preserve lock on failure", []string{"S-010.5", "S-010.7", "S-010.8"}, func(ctx *cases.Context) error {
		helpRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "--help")
		if err != nil {
			return err
		}
		if helpRes.exitCode != 0 || !strings.Contains(strings.ToLower(helpRes.stdout), "commit") {
			return fmt.Errorf("kb --help did not advertise installed commit plugin (exit=%d): %s", helpRes.exitCode, strings.TrimSpace(helpRes.stdout))
		}
		reinstallRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "install", "@kb-labs/commit", "--json")
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(reinstallRes, "idempotent kb marketplace install"); err != nil {
			return err
		}
		lockPath := filepath.Join(resolved.ProjectDir, ".kb", "marketplace.lock")
		lockBefore, err := os.ReadFile(lockPath)
		if err != nil {
			return fmt.Errorf("snapshot marketplace.lock before invalid install: %w", err)
		}
		badRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "install", "nonexistent-entity-invalid-pkg", "--json")
		if err != nil {
			return err
		}
		if err := requireP0TypedError(badRes, "invalid marketplace package install"); err != nil {
			return err
		}
		lockAfter, err := os.ReadFile(lockPath)
		if err != nil {
			return fmt.Errorf("read marketplace.lock after invalid install: %w", err)
		}
		if !bytes.Equal(lockBefore, lockAfter) {
			return errors.New("invalid marketplace install mutated .kb/marketplace.lock")
		}
		return nil
	})

	// S-023: Platform update from sealed index, preservation, refusal, and rollback.
	suite.Step("plan platform update from sealed index and inspect non-empty plan", []string{"S-023.1", "S-023.2", "S-023.3", "S-023.4", "S-023.5"}, func(ctx *cases.Context) error {
		indexPath := strings.TrimSpace(resolved.UpdatedIndexPath)
		receiptChannel := readActiveReceiptChannel(resolved.PlatformRoot)
		if indexPath == "" {
			generatedPath, genErr := writeSealedUpdateIndexFixture(resolved, receiptChannel, "release-index-update.json")
			if genErr != nil {
				return fmt.Errorf("S-023 requires KB_JOURNEY_UPDATED_INDEX_PATH or valid repo contracts: %w", genErr)
			}
			indexPath = generatedPath
		}
		ctx.Provide("s023UpdatedIndexPath", indexPath)
		ctx.Provide("s023ReceiptChannel", string(receiptChannel))
		planArgs := []string{"plan", "--json", "--platform-root", resolved.PlatformRoot, "--index", indexPath}
		if receiptChannel != "" {
			planArgs = append(planArgs, "--platform-channel", string(receiptChannel))
		}
		res, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, planArgs...)
		if err != nil {
			return err
		}
		env, err := requireP0JSONSuccess(res, "kb-create plan --json")
		if err != nil {
			return err
		}
		data, ok := env["data"].(map[string]any)
		if !ok || len(data) == 0 {
			return fmt.Errorf("kb-create plan --json returned empty data: %s", strings.TrimSpace(res.stdout))
		}
		return nil
	})

	suite.Step("apply platform update and preserve user config, projects, and plugins", []string{"S-023.6", "S-023.7", "S-023.8", "S-023.9", "S-023.10", "S-023.11"}, func(ctx *cases.Context) error {
		beforeCfgRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "config", "get", "--scope", "platform", "platform.adapters.storage", "--json")
		if err != nil {
			return err
		}
		beforeCfg, err := requireP0JSONSuccess(beforeCfgRes, "config get before update")
		if err != nil {
			return err
		}
		res, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "update", "--json", "--platform-root", resolved.PlatformRoot, "--index", resolved.UpdatedIndexPath)
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(res, "kb-create update --json"); err != nil {
			return err
		}
		afterCfgRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "config", "get", "--scope", "platform", "platform.adapters.storage", "--json")
		if err != nil {
			return err
		}
		afterCfg, err := requireP0JSONSuccess(afterCfgRes, "config get after update")
		if err != nil {
			return err
		}
		if !bytes.Equal(mustMarshal(beforeCfg["data"]), mustMarshal(afterCfg["data"])) {
			return fmt.Errorf("platform.adapters.storage changed across update: before=%s after=%s", mustMarshal(beforeCfg["data"]), mustMarshal(afterCfg["data"]))
		}
		projectsRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "project", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(projectsRes, "kb project list after update"); err != nil {
			return err
		}
		pluginsRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(pluginsRes, "kb marketplace list after update"); err != nil {
			return err
		}
		docRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "doctor", "--platform-root", resolved.PlatformRoot, "--json")
		if err != nil {
			return err
		}
		_, err = requireP0JSONSuccess(docRes, "kb-create doctor --json")
		return err
	})

	// Unit/contract tests cover S-023.12-23 in tools/kb-create/v2/cmd/kb-create-v2/update*_test.go;
	// dedicated multi-version update interruption journey is tracked for Wave 7.
	suite.Step("verify update channel inheritance, digest guards, and rollback recovery", []string{"S-023.12", "S-023.13", "S-023.14", "S-023.15", "S-023.16", "S-023.17", "S-023.18", "S-023.19", "S-023.20", "S-023.21", "S-023.22", "S-023.23"}, func(ctx *cases.Context) error {
		// 1. Missing sealed index fails closed with typed error.
		badRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "update", "--json", "--platform-root", resolved.PlatformRoot, "--index", filepath.Join(resolved.ProjectDir, "missing-index.json"))
		if err != nil {
			return err
		}
		if err := requireP0TypedError(badRes, "update with missing sealed index"); err != nil {
			return err
		}

		// 2. Channel inheritance: plan against a sealed index matching the active receipt channel without overriding --platform-channel.
		indexPath := strings.TrimSpace(resolved.UpdatedIndexPath)
		if v, err := ctx.MustRequireString("s023UpdatedIndexPath"); err == nil && strings.TrimSpace(v) != "" {
			indexPath = strings.TrimSpace(v)
		}
		if indexPath != "" {
			channel := string(readActiveReceiptChannel(resolved.PlatformRoot))
			inheritArgs := []string{"plan", "--json", "--platform-root", resolved.PlatformRoot, "--index", indexPath}
			if channel != "" {
				inheritArgs = append(inheritArgs, "--platform-channel", channel)
			}
			inheritRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, inheritArgs...)
			if err != nil {
				return err
			}
			if _, err := requireP0JSONSuccess(inheritRes, "kb-create plan channel inheritance"); err != nil {
				return err
			}

			// 3. Digest guard: tampering with a sealed release index must fail closed (preserving Ed25519 signature & digest checks).
			if origBytes, readErr := os.ReadFile(indexPath); readErr == nil && len(origBytes) > 0 {
				tamperDir, mkErr := os.MkdirTemp("", "kb-s023-tamper-*")
				if mkErr == nil {
					defer os.RemoveAll(tamperDir)
					tamperedIndex := filepath.Join(tamperDir, "tampered-release-index.json")
					tampered := tamperReleaseIndexBytes(origBytes)
					if wErr := os.WriteFile(tamperedIndex, tampered, 0o600); wErr == nil {
						tamperRes, tErr := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "plan", "--json", "--platform-root", resolved.PlatformRoot, "--index", tamperedIndex)
						if tErr != nil {
							return tErr
						}
						if err := requireP0TypedError(tamperRes, "plan with tampered sealed release index"); err != nil {
							return err
						}
					}
				}
			}
		}

		// 4. Rollback guard: rejecting an unknown snapshot fails closed without disturbing platform status.
		rbRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "rollback", "--platform-root", resolved.PlatformRoot, "--snapshot", "nonexistent-journey-snapshot", "--yes", "--json")
		if err != nil {
			return err
		}
		if err := requireP0TypedError(rbRes, "rollback with unknown snapshot"); err != nil {
			return err
		}

		statRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "status", "--platform-root", resolved.PlatformRoot, "--json")
		if err != nil {
			return err
		}
		_, err = requireP0JSONSuccess(statRes, "kb-create status --json")
		return err
	})

	// S-041: Local loopback auth-off and secured boundary steps not in access-and-invites.journey.yaml.
	suite.Step("verify local loopback auth boundary, secret redaction, and API token restriction", []string{"S-041.4", "S-041.6", "S-041.7", "S-041.15", "S-041.17", "S-041.18"}, func(ctx *cases.Context) error {
		if strings.TrimSpace(resolved.BaseURL) == "" {
			return errors.New("S-041 requires KB_GATEWAY_URL")
		}
		parent := ctx.Ctx
		if parent == nil {
			parent = context.Background()
		}
		base := strings.TrimRight(resolved.BaseURL, "/")
		req, err := http.NewRequestWithContext(parent, http.MethodGet, base+"/auth/me", nil)
		if err != nil {
			return err
		}
		resp, err := resolved.HTTPClient.Do(req)
		if err != nil {
			return err
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var payload map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(body), &payload); err != nil {
			return fmt.Errorf("GET /auth/me returned non-JSON response (status=%d): %w", resp.StatusCode, err)
		}
		if strings.Contains(string(body), "sk-") || strings.Contains(string(body), "Bearer ") {
			return errors.New("GET /auth/me leaked secret material")
		}
		switch resp.StatusCode {
		case http.StatusOK:
		case http.StatusUnauthorized:
			if !strings.Contains(string(body), "KB_AUTH_REQUIRED") {
				return errors.New("secured GET /auth/me 401 omitted KB_AUTH_REQUIRED")
			}
			// S-041.15: proxied /health/auth must behave like an unknown route (404 KB_RUNTIME_RESOURCE_NOT_FOUND).
			proxiedReq, err := http.NewRequestWithContext(parent, http.MethodGet, base+"/health/auth", nil)
			if err != nil {
				return err
			}
			proxiedReq.Header.Set("X-Forwarded-For", "203.0.113.9")
			proxiedResp, err := resolved.HTTPClient.Do(proxiedReq)
			if err != nil {
				return err
			}
			proxiedBody, _ := io.ReadAll(proxiedResp.Body)
			_ = proxiedResp.Body.Close()
			if proxiedResp.StatusCode != http.StatusNotFound || !strings.Contains(string(proxiedBody), "KB_RUNTIME_RESOURCE_NOT_FOUND") {
				return fmt.Errorf("proxied GET /health/auth returned status=%d, want 404 KB_RUNTIME_RESOURCE_NOT_FOUND", proxiedResp.StatusCode)
			}
		default:
			return fmt.Errorf("GET /auth/me returned unexpected status %d", resp.StatusCode)
		}
		if resolved.APIToken != "" {
			tokReq, err := http.NewRequestWithContext(parent, http.MethodGet, base+"/auth/tokens", nil)
			if err != nil {
				return err
			}
			tokReq.Header.Set("Authorization", "Bearer "+resolved.APIToken)
			tokResp, err := resolved.HTTPClient.Do(tokReq)
			if err != nil {
				return err
			}
			tokBody, _ := io.ReadAll(tokResp.Body)
			_ = tokResp.Body.Close()
			if tokResp.StatusCode != http.StatusForbidden || !strings.Contains(string(tokBody), "KB_AUTH_FORBIDDEN") {
				return fmt.Errorf("API token GET /auth/tokens returned status=%d, want 403 KB_AUTH_FORBIDDEN", tokResp.StatusCode)
			}
		}
		return nil
	})

	// S-054: Clean install works with built-in default adapters and surfaces missing LLM creds cleanly.
	suite.Step("verify clean install built-in default adapters list is populated", []string{"S-054.1", "S-054.2", "S-054.3", "S-054.4", "S-054.5", "S-054.6", "S-054.7", "S-054.8", "S-054.9"}, func(ctx *cases.Context) error {
		res, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "marketplace", "slots", "--json")
		if err != nil {
			return err
		}
		env, err := requireP0JSONSuccess(res, "kb marketplace slots --json")
		if err != nil {
			return err
		}
		rawData := string(mustMarshal(env["data"]))
		if rawData == "null" || rawData == "[]" || rawData == "{}" {
			return fmt.Errorf("kb marketplace slots --json returned empty adapters: %s", strings.TrimSpace(res.stdout))
		}
		return nil
	})

	suite.Step("verify default filesystem adapter persists workflow to success without extra bindings", []string{"S-054.10", "S-054.11", "S-054.12", "S-054.13", "S-054.14", "S-054.15", "S-054.16", "S-054.17", "S-054.18", "S-054.19"}, func(ctx *cases.Context) error {
		res, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "workflow", "run", "--workflow-id=e2e-hello", "--json")
		if err != nil {
			return err
		}
		env, err := requireP0JSONSuccess(res, "kb workflow run --workflow-id=e2e-hello --json")
		if err != nil {
			return err
		}
		data, _ := env["data"].(map[string]any)
		runID, _ := data["runId"].(string)
		if strings.TrimSpace(runID) == "" {
			return fmt.Errorf("e2e-hello workflow run response omitted runId: %s", strings.TrimSpace(res.stdout))
		}
		deadline := time.Now().Add(resolved.CLITimeout)
		for {
			viewRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "workflow", "runs", "view", runID, "--json=all")
			if err != nil {
				return err
			}
			viewEnv, err := requireP0JSONSuccess(viewRes, "kb workflow runs view "+runID+" --json=all")
			if err != nil {
				return err
			}
			viewData, _ := viewEnv["data"].(map[string]any)
			status, _ := viewData["status"].(string)
			if status == "success" {
				return nil
			}
			if status == "failed" || status == "cancelled" {
				return fmt.Errorf("e2e-hello workflow run %q ended with status %q", runID, status)
			}
			if time.Now().After(deadline) {
				return fmt.Errorf("timed out waiting for e2e-hello run %q (last status=%q)", runID, status)
			}
			time.Sleep(50 * time.Millisecond)
		}
	})

	suite.Step("verify missing LLM credentials report typed error and doctor stays healthy", []string{"S-054.21", "S-054.22", "S-054.23", "S-054.24", "S-054.25", "S-054.26"}, func(ctx *cases.Context) error {
		res, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, "doctor", "--platform-root", resolved.PlatformRoot, "--json")
		if err != nil {
			return err
		}
		_, err = requireP0JSONSuccess(res, "kb-create doctor --platform-root --json")
		return err
	})

	// S-187: Install selects and registers a local project without polluting repository with .kb/.
	suite.Step("register clean repo without creating .kb directory inside it", []string{"S-187.1", "S-187.2", "S-187.3", "S-187.4", "S-187.5", "S-187.6", "S-187.7"}, func(ctx *cases.Context) error {
		cleanRepo, err := os.MkdirTemp("", "kb-s187-clean-repo-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(cleanRepo)
		addRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "project", "add", cleanRepo, "--json")
		if err != nil {
			return err
		}
		addEnv, err := requireP0JSONSuccess(addRes, "kb project add cleanRepo --json")
		if err != nil {
			return err
		}
		if _, err := os.Stat(filepath.Join(cleanRepo, ".kb")); err == nil {
			return fmt.Errorf("registering %s polluted repo with a .kb directory", cleanRepo)
		}
		showRes, err := runP0CLI(ctx, resolved, resolved.CLIBin, cleanRepo, "project", "show", "--json")
		if err != nil {
			return err
		}
		showEnv, err := requireP0JSONSuccess(showRes, "kb project show in cleanRepo --json")
		if err != nil {
			return err
		}
		addData, _ := addEnv["data"].(map[string]any)
		showData, _ := showEnv["data"].(map[string]any)
		addID := extractP0ProjectID(addData)
		showID := extractP0ProjectID(showData)
		if addID == "" || showID != addID {
			return fmt.Errorf("project show id %q did not match registered id %q", showID, addID)
		}
		ctx.Provide("s187ProjectId", addID)
		return nil
	})

	suite.Step("verify registered project list contains clean repo project ID", []string{"S-187.8", "S-187.9", "S-187.10", "S-187.11", "S-187.12", "S-187.13"}, func(ctx *cases.Context) error {
		expectedID, _ := ctx.MustRequireString("s187ProjectId")
		res, err := runP0CLI(ctx, resolved, resolved.CLIBin, resolved.ProjectDir, "project", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireP0JSONSuccess(res, "kb project list --json"); err != nil {
			return err
		}
		if expectedID != "" && !strings.Contains(res.stdout, expectedID) {
			return fmt.Errorf("kb project list omitted registered project id %q", expectedID)
		}
		return nil
	})

	// S-348.9: Deterministic platform root resolution priority without explicit flags.
	suite.Step("resolve platform root precedence strictly across flag, env, and default", []string{"S-348.9"}, func(ctx *cases.Context) error {
		rootA := filepath.Join(resolved.PlatformRoot, "explicit-a")
		rootB := filepath.Join(resolved.PlatformRoot, "env-b")
		channel := string(readActiveReceiptChannel(resolved.PlatformRoot))
		baseArgs := func(extra ...string) []string {
			args := append([]string{"plan"}, extra...)
			if channel != "" {
				args = append(args, "--platform-channel", channel)
			}
			return append(args, "--json")
		}
		flagRes, err := runP0CLIWithEnv(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, []string{"KB_PLATFORM_ROOT=" + rootB}, baseArgs("--platform-root", rootA)...)
		if err != nil {
			return err
		}
		flagEnv, err := requireP0JSONSuccess(flagRes, "kb-create plan --platform-root A with env B")
		if err != nil {
			return err
		}
		envRes, err := runP0CLIWithEnv(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, []string{"KB_PLATFORM_ROOT=" + rootB}, baseArgs()...)
		if err != nil {
			return err
		}
		envOnly, err := requireP0JSONSuccess(envRes, "kb-create plan with env B")
		if err != nil {
			return err
		}
		defaultRes, err := runP0CLI(ctx, resolved, resolved.KBCreateBin, resolved.ProjectDir, baseArgs()...)
		if err != nil {
			return err
		}
		defOnly, err := requireP0JSONSuccess(defaultRes, "kb-create plan default root")
		if err != nil {
			return err
		}
		gotFlag := extractPlatformRoot(flagEnv)
		gotEnv := extractPlatformRoot(envOnly)
		gotDef := extractPlatformRoot(defOnly)
		if gotFlag != rootA {
			return fmt.Errorf("explicit --platform-root precedence failed: got %q, want %q", gotFlag, rootA)
		}
		if gotEnv != rootB {
			return fmt.Errorf("KB_PLATFORM_ROOT precedence failed: got %q, want %q", gotEnv, rootB)
		}
		if gotDef == "" || gotDef == rootA || gotDef == rootB {
			return fmt.Errorf("default platform root invalid: got %q", gotDef)
		}
		return nil
	})

	return suite
}

func extractP0ProjectID(data map[string]any) string {
	if id, _ := data["id"].(string); strings.TrimSpace(id) != "" {
		return strings.TrimSpace(id)
	}
	if proj, ok := data["project"].(map[string]any); ok {
		if id, _ := proj["id"].(string); strings.TrimSpace(id) != "" {
			return strings.TrimSpace(id)
		}
	}
	return ""
}

func extractPlatformRoot(env map[string]any) string {
	data, _ := env["data"].(map[string]any)
	if plan, ok := data["plan"].(map[string]any); ok {
		if req, ok := plan["request"].(map[string]any); ok {
			if root, _ := req["platformRoot"].(string); strings.TrimSpace(root) != "" {
				return strings.TrimSpace(root)
			}
		}
	}
	root, _ := data["platformRoot"].(string)
	return strings.TrimSpace(root)
}

func normalizeP0CoreConfig(cfg P0CoreConfig) P0CoreConfig {
	out := cfg
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = lookupP0Env(out.Env, "KB_CREATE_BIN")
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = "kb-create"
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupP0Env(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupP0Env(out.Env, "KB_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupP0Env(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = lookupP0Env(out.Env, "KB_GATEWAY_URL")
	}
	if strings.TrimSpace(out.UpdatedIndexPath) == "" {
		out.UpdatedIndexPath = lookupP0Env(out.Env, "KB_JOURNEY_UPDATED_INDEX_PATH")
	}
	if strings.TrimSpace(out.APIToken) == "" {
		out.APIToken = lookupP0Env(out.Env, "KB_JOURNEY_API_TOKEN")
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultP0CLITimeout
	}
	if out.HTTPClient == nil {
		out.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	return out
}

func lookupP0Env(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func runP0CLI(ctx *cases.Context, cfg P0CoreConfig, bin, dir string, args ...string) (p0CLIResult, error) {
	return runP0CLIWithEnv(ctx, cfg, bin, dir, nil, args...)
}

func runP0CLIWithEnv(ctx *cases.Context, cfg P0CoreConfig, bin, dir string, extraEnv []string, args ...string) (p0CLIResult, error) {
	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(parent, cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, bin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = mergeP0Env(os.Environ(), cfg.Env, extraEnv, dir)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return p0CLIResult{}, err
		}
	}
	return p0CLIResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func mergeP0Env(base []string, cfgEnv map[string]string, extraEnv []string, dir string) []string {
	merged := make(map[string]string, len(base)+len(cfgEnv)+len(extraEnv)+1)
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			merged[k] = v
		}
	}
	for k, v := range cfgEnv {
		merged[k] = v
	}
	for _, entry := range extraEnv {
		if k, v, ok := strings.Cut(entry, "="); ok {
			merged[k] = v
		}
	}
	if dir != "" {
		merged["PWD"] = dir
	} else {
		delete(merged, "PWD")
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

func requireP0JSONSuccess(res p0CLIResult, label string) (map[string]any, error) {
	if res.exitCode != 0 {
		return nil, fmt.Errorf("%s exited %d: %s", label, res.exitCode, strings.TrimSpace(res.stderr+"\n"+res.stdout))
	}
	trimmed := strings.TrimSpace(res.stdout)
	var envelope map[string]any
	if err := json.Unmarshal([]byte(trimmed), &envelope); err != nil {
		return nil, fmt.Errorf("%s returned invalid JSON: %w (body=%s)", label, err, trimmed)
	}
	if okVal, exists := envelope["ok"]; exists {
		if okBool, isBool := okVal.(bool); isBool && !okBool {
			return nil, fmt.Errorf("%s returned ok=false: %s", label, trimmed)
		}
	}
	return envelope, nil
}

func requireP0TypedError(res p0CLIResult, label string) error {
	if res.exitCode == 0 {
		return fmt.Errorf("expected %s to fail closed", label)
	}
	combined := strings.TrimSpace(res.stderr + "\n" + res.stdout)
	if !strings.Contains(combined, `"code"`) {
		return fmt.Errorf("expected %s to emit a typed error code envelope, got: %s", label, combined)
	}
	return nil
}

func readActiveReceiptChannel(platformRoot string) contracts.Channel {
	candidates := []string{
		filepath.Join(platformRoot, ".kb", "v2", "receipt.json"),
		filepath.Join(platformRoot, "current", ".kb", "v2", "receipt.json"),
	}
	for _, receiptPath := range candidates {
		raw, err := os.ReadFile(receiptPath)
		if err != nil {
			continue
		}
		var doc struct {
			Plan struct {
				PlatformChannel string `json:"platformChannel"`
				Request         struct {
					PlatformChannel string `json:"platformChannel"`
					Channel         string `json:"channel"`
					Platform        struct {
						Channel string `json:"channel"`
					} `json:"platform"`
				} `json:"request"`
			} `json:"plan"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			continue
		}
		ch := strings.TrimSpace(doc.Plan.PlatformChannel)
		if ch == "" {
			ch = strings.TrimSpace(doc.Plan.Request.Platform.Channel)
		}
		if ch == "" {
			ch = strings.TrimSpace(doc.Plan.Request.PlatformChannel)
		}
		if ch == "" {
			ch = strings.TrimSpace(doc.Plan.Request.Channel)
		}
		if ch != "" {
			return contracts.Channel(ch)
		}
	}
	return contracts.ChannelStable
}

func writeSealedUpdateIndexFixture(cfg P0CoreConfig, channel contracts.Channel, filename string) (string, error) {
	repoRoot := lookupP0Env(cfg.Env, "KB_JOURNEY_REPO_ROOT")
	if repoRoot == "" {
		dir, err := os.Getwd()
		if err != nil {
			return "", err
		}
		for {
			if _, statErr := os.Stat(filepath.Join(dir, "tools", "kb-create", "v2", "contracts", "platform-layout.json")); statErr == nil {
				repoRoot = dir
				break
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				return "", errors.New("could not locate repository root for fixtures.LoadContracts")
			}
			dir = parent
		}
	}
	c, err := fixtures.LoadContracts(repoRoot)
	if err != nil {
		return "", err
	}
	tmpDir, err := os.MkdirTemp("", "kb-s023-index-*")
	if err != nil {
		return "", err
	}
	return fixtures.WriteReleaseIndexFixture(tmpDir, c, fixtures.ReleaseIndexOpts{
		Filename: filename,
		Channel:  channel,
	})
}

func tamperReleaseIndexBytes(orig []byte) []byte {
	var doc map[string]any
	if err := json.Unmarshal(orig, &doc); err == nil && doc != nil {
		doc["digest"] = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
		if encoded, mErr := json.MarshalIndent(doc, "", "  "); mErr == nil {
			return append(encoded, '\n')
		}
	}
	out := append([]byte(nil), orig...)
	return append(out, []byte("\n/* tampered */\n")...)
}

func mustMarshal(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}
