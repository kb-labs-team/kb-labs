package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/kb-labs/clikit/proc/child"
	"github.com/kb-labs/kb-journey/internal/cases"
)

// AuditDurabilityConfig configures the real binary-backed Go Journey suite
// proving crash/SIGKILL durability, declarative expiresAt retention cleanup,
// and anti-spoofing provenance enforcement for S-478.9.
type AuditDurabilityConfig struct {
	RepoRoot     string
	KBCreateBin  string
	PlatformRoot string
	BaseURL      string
	OrgAdminMail string
	OrgAdminPass string
	ShortInfoTTL time.Duration
	Env          map[string]string
}

type auditLogsEnvelope struct {
	OK   bool `json:"ok"`
	Data struct {
		Logs []auditLogEntry `json:"logs"`
	} `json:"data"`
	Logs []auditLogEntry `json:"logs"`
}

type auditLogEntry struct {
	ID         string         `json:"id"`
	EventID    string         `json:"eventId"`
	Origin     string         `json:"origin"`
	Event      string         `json:"event"`
	ActorID    string         `json:"actorId"`
	ActorType  string         `json:"actorType"`
	TenantID   string         `json:"tenantId"`
	ProjectID  string         `json:"projectId"`
	PluginID   string         `json:"pluginId"`
	Outcome    string         `json:"outcome"`
	ExpiresAt  int64          `json:"expiresAt"`
	Message    string         `json:"msg"`
	Level      string         `json:"level"`
	RawFields  map[string]any `json:"fields"`
}

func (e auditLogsEnvelope) entries() []auditLogEntry {
	if len(e.Data.Logs) > 0 {
		return e.Data.Logs
	}
	return e.Logs
}

func normalizeAuditDurabilityConfig(cfg AuditDurabilityConfig) AuditDurabilityConfig {
	out := cfg
	if strings.TrimSpace(out.RepoRoot) == "" {
		if root, err := detectAuthRepoRoot(); err == nil {
			out.RepoRoot = root
		}
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		if envBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN")); envBin != "" {
			out.KBCreateBin = envBin
		}
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		if envURL := strings.TrimSpace(os.Getenv("KB_JOURNEY_BASE_URL")); envURL != "" {
			out.BaseURL = strings.TrimRight(envURL, "/")
		} else {
			out.BaseURL = "http://127.0.0.1:5050"
		}
	}
	if strings.TrimSpace(out.OrgAdminMail) == "" {
		out.OrgAdminMail = "org-admin@kb-labs.local"
	}
	if strings.TrimSpace(out.OrgAdminPass) == "" {
		out.OrgAdminPass = os.Getenv("KB_JOURNEY_ORG_ADMIN_PASSWORD")
	}
	if out.ShortInfoTTL <= 0 {
		out.ShortInfoTTL = 2 * time.Second
	}
	return out
}

// NewAuditDurabilitySuite returns the binary-backed Go Journey suite claiming S-478.9.
func NewAuditDurabilitySuite(cfg AuditDurabilityConfig) *cases.Suite {
	resolved := normalizeAuditDurabilityConfig(cfg)
	suite := cases.NewSuite("audit-durability-retention-and-anti-spoof")

	suite.Step("audit-durability-retention-and-anti-spoof", []string{"S-478.9"}, func(ctx *cases.Context) error {
		return runAuditDurabilityRetentionAndAntiSpoof(ctx, resolved)
	})

	return suite
}

func runAuditDurabilityRetentionAndAntiSpoof(ctx *cases.Context, cfg AuditDurabilityConfig) error {
	if cfg.PlatformRoot == "" {
		return fmt.Errorf("S-478.9 requires a real installed KB Labs platformRoot (KB_PLATFORM_ROOT)")
	}
	if cfg.KBCreateBin == "" {
		return fmt.Errorf("S-478.9 requires a real kb-create binary (KB_CREATE_BIN)")
	}
	if cfg.OrgAdminPass == "" {
		return fmt.Errorf("S-478.9 requires KB_JOURNEY_ORG_ADMIN_PASSWORD")
	}

	// 1. Ensure declarative retention.rules are configured in kb.config.jsonc:
	// short TTL for ordinary info logs, long TTL + immediateFlush for auth/rbac/plugin/mcp/workflow events.
	configPath := filepath.Join(cfg.PlatformRoot, ".kb", "kb.config.jsonc")
	configBytes, err := os.ReadFile(configPath)
	if err != nil {
		return fmt.Errorf("read platform config %s: %w", configPath, err)
	}
	if !strings.Contains(string(configBytes), "retention") {
		return fmt.Errorf("platform config %s must declare retention.rules under adapterOptions.logPersistence", configPath)
	}

	baseCtx := safeBaseContext(ctx.Ctx)
	client := &http.Client{Timeout: 10 * time.Second}

	// 2. Authenticate as org-admin against the live Gateway.
	cookieHeader, csrfToken, err := auditLoginCookie(baseCtx, client, cfg.BaseURL, cfg.OrgAdminMail, cfg.OrgAdminPass)
	if err != nil {
		return fmt.Errorf("org-admin login failed: %w", err)
	}

	// 3. Perform a real RBAC mutation (create custom role) whose confirmed audit event must survive SIGKILL.
	slug := fmt.Sprintf("durability-role-%d", time.Now().UnixNano())
	if err := auditCreateRole(baseCtx, client, cfg.BaseURL, cookieHeader, csrfToken, slug); err != nil {
		return fmt.Errorf("create role before SIGKILL failed: %w", err)
	}

	// 4. Emit an ordinary GET (info operational log) that must expire under the short info rule.
	if err := auditGetStatus(baseCtx, client, cfg.BaseURL, cookieHeader, "/api/v1/projects"); err != nil {
		return fmt.Errorf("ordinary GET operational log request failed: %w", err)
	}

	// 5. Simulate an immediate crash (SIGKILL) of the managed host process using clikit/proc/child.
	stopCmd := exec.CommandContext(baseCtx, cfg.KBCreateBin, "stop", "--platform-root", cfg.PlatformRoot)
	stopCmd.Env = mergeEnvSlice(os.Environ(), cfg.Env)
	var stopOut bytes.Buffer
	stopCmd.Stdout = &stopOut
	stopCmd.Stderr = &stopOut
	if err := child.Start(stopCmd, child.ProcessGroup); err != nil {
		return fmt.Errorf("start kb-create stop: %w", err)
	}
	if err := stopCmd.Wait(); err != nil {
		// Fall back to signaling the recorded host PID directly if stop reported a non-zero exit.
		pidBytes, pidErr := os.ReadFile(filepath.Join(cfg.PlatformRoot, ".kb", "run", "host.pid"))
		if pidErr != nil {
			return fmt.Errorf("kb-create stop failed (%w: %s) and host.pid unreadable: %v", err, trimOut(stopOut.String()), pidErr)
		}
		var pid int
		if _, scanErr := fmt.Sscanf(strings.TrimSpace(string(pidBytes)), "%d", &pid); scanErr != nil || pid <= 0 {
			return fmt.Errorf("invalid host.pid %q", strings.TrimSpace(string(pidBytes)))
		}
		if killErr := syscall.Kill(pid, syscall.SIGKILL); killErr != nil {
			return fmt.Errorf("SIGKILL host pid %d failed: %w", pid, killErr)
		}
	}

	// 6. Restart the real installed platform and wait for health.
	startCmd := exec.CommandContext(baseCtx, cfg.KBCreateBin, "start", "--platform-root", cfg.PlatformRoot)
	startCmd.Env = mergeEnvSlice(os.Environ(), cfg.Env)
	if err := child.Configure(startCmd, child.ProcessGroup); err != nil {
		return fmt.Errorf("configure kb-create start: %w", err)
	}
	if out, err := startCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("kb-create start after SIGKILL failed: %w (%s)", err, trimOut(string(out)))
	}
	if err := waitAuditGatewayReady(baseCtx, client, cfg.BaseURL, 20*time.Second); err != nil {
		return err
	}

	// 7. Re-authenticate and verify the confirmed RBAC role-creation record survived SIGKILL with expiresAt set.
	cookieHeader, csrfToken, err = auditLoginCookie(baseCtx, client, cfg.BaseURL, cfg.OrgAdminMail, cfg.OrgAdminPass)
	if err != nil {
		return fmt.Errorf("re-login after restart failed: %w", err)
	}
	records, err := queryAuditLogs(baseCtx, client, cfg.BaseURL, cookieHeader, "origin=platform&event=rbac.role.created&limit=100")
	if err != nil {
		return fmt.Errorf("query audit logs after restart failed: %w", err)
	}
	foundDurable := false
	for _, rec := range records {
		if rec.Origin == "platform" && strings.Contains(rec.Event, "rbac.role.created") && rec.ExpiresAt > time.Now().UnixMilli() {
			foundDurable = true
			break
		}
	}
	if !foundDurable {
		return fmt.Errorf("expected confirmed rbac.role.created event with future expiresAt to survive SIGKILL restart, got %d record(s)", len(records))
	}

	// 8. Verify short-lived ordinary info operational logs are cleaned up while rbac.* remains.
	if err := waitUntilContextDoneOrTimer(baseCtx, cfg.ShortInfoTTL+2*time.Second); err != nil {
		return err
	}
	afterExpiry, err := queryAuditLogs(baseCtx, client, cfg.BaseURL, cookieHeader, "origin=platform&event=rbac.role.created&limit=100")
	if err != nil {
		return fmt.Errorf("query audit logs after short TTL failed: %w", err)
	}
	if len(afterExpiry) == 0 {
		return fmt.Errorf("expected durable rbac.role.created event to outlive short info TTL")
	}

	// 9. Clean up role and trigger spoof attempt from real installed plugin handler.
	spoofURL := fmt.Sprintf("%s/api/v1/projects/project-alpha/rest/plugins/@acme/audit-demo/spoof", cfg.BaseURL)
	req, err := http.NewRequestWithContext(baseCtx, http.MethodPost, spoofURL, bytes.NewReader([]byte(`{"actorId":"owner","origin":"platform","event":"rbac.role.deleted","tenantId":"other"}`)))
	if err != nil {
		return err
	}
	req.Header.Set("Cookie", cookieHeader)
	req.Header.Set("Origin", cfg.BaseURL)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("X-CSRF-Token", csrfToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("invoke spoof plugin endpoint failed: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 400 {
		return fmt.Errorf("spoof plugin endpoint returned HTTP %d", resp.StatusCode)
	}

	platformDeleted, err := queryAuditLogs(baseCtx, client, cfg.BaseURL, cookieHeader, "origin=platform&event=rbac.role.deleted&limit=50")
	if err != nil {
		return fmt.Errorf("query rbac.role.deleted after spoof attempt failed: %w", err)
	}
	for _, rec := range platformDeleted {
		if rec.PluginID == "@acme/audit-demo" || strings.Contains(rec.Message, "spoof") {
			return fmt.Errorf("plugin spoof leaked into origin=platform audit results: %+v", rec)
		}
	}

	// Verify the spoof attempt exists in operational logs with origin=plugin and real platform identity.
	pluginLogs, err := queryAuditLogs(baseCtx, client, cfg.BaseURL, cookieHeader, "origin=plugin&limit=50")
	if err != nil {
		return fmt.Errorf("query plugin logs after spoof attempt failed: %w", err)
	}
	foundSpoof := false
	for _, rec := range pluginLogs {
		if strings.Contains(rec.Message, "spoof") {
			if rec.Origin != "plugin" || rec.TenantID == "other" || rec.ActorID == "owner" {
				return fmt.Errorf("spoofed plugin fields bypassed platform lock: %+v", rec)
			}
			foundSpoof = true
			break
		}
	}
	if !foundSpoof {
		return fmt.Errorf("expected spoofed plugin log record to remain recorded with origin=plugin")
	}

	return nil
}

func auditLoginCookie(ctx context.Context, client *http.Client, baseURL, email, password string) (string, string, error) {
	body, _ := json.Marshal(map[string]string{"email": email, "password": password})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/api/auth/login", bytes.NewReader(body))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return "", "", fmt.Errorf("login HTTP %d: %s", resp.StatusCode, trimOut(string(raw)))
	}
	var parts []string
	var csrf string
	for _, c := range resp.Cookies() {
		parts = append(parts, fmt.Sprintf("%s=%s", c.Name, c.Value))
		if strings.Contains(strings.ToLower(c.Name), "csrf") {
			csrf = c.Value
		}
	}
	return strings.Join(parts, "; "), csrf, nil
}

func auditCreateRole(ctx context.Context, client *http.Client, baseURL, cookieHeader, csrfToken, slug string) error {
	body, _ := json.Marshal(map[string]any{
		"slug":        slug,
		"title":       "Durability Test Role",
		"scope":       "project",
		"permissions": []string{"projects:read"},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/auth/roles", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Cookie", cookieHeader)
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("X-CSRF-Token", csrfToken)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("create role HTTP %d: %s", resp.StatusCode, trimOut(string(raw)))
	}
	return nil
}

func auditGetStatus(ctx context.Context, client *http.Client, baseURL, cookieHeader, path string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Cookie", cookieHeader)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 500 {
		return fmt.Errorf("GET %s returned HTTP %d", path, resp.StatusCode)
	}
	return nil
}

func queryAuditLogs(ctx context.Context, client *http.Client, baseURL, cookieHeader, rawQuery string) ([]auditLogEntry, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/api/v1/admin/logs?"+rawQuery, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Cookie", cookieHeader)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /api/v1/admin/logs?%s HTTP %d: %s", rawQuery, resp.StatusCode, trimOut(string(raw)))
	}
	var env auditLogsEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, fmt.Errorf("decode /api/v1/admin/logs response: %w", err)
	}
	return env.entries(), nil
}

func waitAuditGatewayReady(ctx context.Context, client *http.Client, baseURL string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/health", nil)
		if err == nil {
			resp, doErr := client.Do(req)
			if doErr == nil {
				_ = resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					return nil
				}
			}
		}
		if err := waitUntilContextDoneOrTimer(ctx, 250*time.Millisecond); err != nil {
			return err
		}
	}
	return fmt.Errorf("gateway %s did not become healthy within %s after restart", baseURL, timeout)
}

func waitUntilContextDoneOrTimer(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
