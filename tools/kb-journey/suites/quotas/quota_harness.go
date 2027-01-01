// Package quotas implements real binary-backed Go Journey suites for ADR-0075
// hierarchical adapter quotas, exact femto_usd ledger conservation, 3-commit
// dispatch fencing, all-10-surface capacity guards, alert outbox delivery,
// and Agents quota stop/cleanup semantics.
package quotas

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"github.com/kb-labs/clikit/proc/child"
	"github.com/kb-labs/kb-journey/internal/cases"
)

const (
	defaultQuotaCLITimeout  = 120 * time.Second
	defaultQuotaHTTPTimeout = 30 * time.Second
)

// Config configures the Quotas Go Journey suites.
type Config struct {
	CLIBin           string
	BaseURL          string
	TenantBBaseURL   string
	LLMTestURL       string
	S3TestURL        string
	TelegramTestURL  string
	InstallRoot      string
	ProjectDir       string
	ProjectID        string
	ProjectBDir      string
	ProjectBID       string
	AdminToken       string
	OperatorToken    string
	ProjectAdminTok  string
	DeveloperToken   string
	ViewerToken      string
	GuestToken       string
	OrgMemberToken   string
	TenantBAdminTok  string
	PATToken         string
	AppToken         string
	OrgWideAppToken  string
	HostToken        string
	AutomationGrant  string
	Env              map[string]string
	HTTPClient       *http.Client
	CLITimeout       time.Duration
	CommandKillGrace time.Duration
}

type quotaCLIResult struct {
	exitCode int
	stdout   string
	stderr   string
}

type quotaHTTPResult struct {
	status  int
	headers http.Header
	body    []byte
}

func randomHex(nBytes int) string {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func normalizeConfig(cfg Config) Config {
	out := cfg
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
		if out.CLIBin == "" {
			out.CLIBin = "kb"
		}
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = strings.TrimRight(lookupEnv(out.Env, "KB_JOURNEY_BASE_URL"), "/")
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = strings.TrimRight(lookupEnv(out.Env, "GATEWAY_URL"), "/")
	}
	if strings.TrimSpace(out.TenantBBaseURL) == "" {
		out.TenantBBaseURL = strings.TrimRight(lookupEnv(out.Env, "KB_JOURNEY_TENANT_B_BASE_URL"), "/")
	}
	if strings.TrimSpace(out.LLMTestURL) == "" {
		out.LLMTestURL = strings.TrimRight(lookupEnv(out.Env, "KB_TESTSERVICES_LLM_URL"), "/")
	}
	if strings.TrimSpace(out.S3TestURL) == "" {
		out.S3TestURL = strings.TrimRight(lookupEnv(out.Env, "KB_TESTSERVICES_S3_URL"), "/")
	}
	if strings.TrimSpace(out.TelegramTestURL) == "" {
		out.TelegramTestURL = strings.TrimRight(lookupEnv(out.Env, "KB_TESTSERVICES_TELEGRAM_URL"), "/")
	}
	if strings.TrimSpace(out.ProjectID) == "" {
		out.ProjectID = lookupEnv(out.Env, "KB_PROJECT_ID")
	}
	if strings.TrimSpace(out.ProjectBID) == "" {
		out.ProjectBID = lookupEnv(out.Env, "KB_PROJECT_B_ID")
	}
	if strings.TrimSpace(out.AdminToken) == "" {
		out.AdminToken = lookupEnv(out.Env, "KB_JOURNEY_ADMIN_TOKEN")
	}
	if strings.TrimSpace(out.OperatorToken) == "" {
		out.OperatorToken = lookupEnv(out.Env, "KB_JOURNEY_OPERATOR_TOKEN")
	}
	if strings.TrimSpace(out.ProjectAdminTok) == "" {
		out.ProjectAdminTok = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_ADMIN_TOKEN")
	}
	if strings.TrimSpace(out.DeveloperToken) == "" {
		out.DeveloperToken = lookupEnv(out.Env, "KB_JOURNEY_DEVELOPER_TOKEN")
	}
	if strings.TrimSpace(out.ViewerToken) == "" {
		out.ViewerToken = lookupEnv(out.Env, "KB_JOURNEY_VIEWER_TOKEN")
	}
	if strings.TrimSpace(out.GuestToken) == "" {
		out.GuestToken = lookupEnv(out.Env, "KB_JOURNEY_GUEST_TOKEN")
	}
	if strings.TrimSpace(out.OrgMemberToken) == "" {
		out.OrgMemberToken = lookupEnv(out.Env, "KB_JOURNEY_ORG_MEMBER_TOKEN")
	}
	if strings.TrimSpace(out.TenantBAdminTok) == "" {
		out.TenantBAdminTok = lookupEnv(out.Env, "KB_JOURNEY_TENANT_B_ADMIN_TOKEN")
	}
	if strings.TrimSpace(out.PATToken) == "" {
		out.PATToken = lookupEnv(out.Env, "KB_JOURNEY_VASYA_PAT_TOKEN")
	}
	if strings.TrimSpace(out.AppToken) == "" {
		out.AppToken = lookupEnv(out.Env, "KB_JOURNEY_APP_TOKEN")
	}
	if strings.TrimSpace(out.OrgWideAppToken) == "" {
		out.OrgWideAppToken = lookupEnv(out.Env, "KB_JOURNEY_ORG_APP_TOKEN")
	}
	if strings.TrimSpace(out.HostToken) == "" {
		out.HostToken = lookupEnv(out.Env, "KB_JOURNEY_HOST_TOKEN")
	}
	if strings.TrimSpace(out.AutomationGrant) == "" {
		out.AutomationGrant = lookupEnv(out.Env, "KB_JOURNEY_AUTOMATION_GRANT_ID")
	}
	if out.HTTPClient == nil {
		out.HTTPClient = &http.Client{Timeout: defaultQuotaHTTPTimeout}
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultQuotaCLITimeout
	}
	if out.CommandKillGrace <= 0 {
		out.CommandKillGrace = 2 * time.Second
	}
	return out
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func requireBaseURL(cfg Config) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if base == "" {
		return "", errors.New("live gateway base URL is required (set KB_JOURNEY_BASE_URL or GATEWAY_URL)")
	}
	return base, nil
}

func requireLLMTestURL(cfg Config) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.LLMTestURL), "/")
	if base == "" {
		return "", errors.New("kb-testservices llm URL is required (set KB_TESTSERVICES_LLM_URL)")
	}
	return base, nil
}

type llmTestStats struct {
	Requests           int64 `json:"requests"`
	PromptTokens       int64 `json:"promptTokens"`
	CompletionTokens   int64 `json:"completionTokens"`
	CachedTokens       int64 `json:"cachedTokens"`
	CacheWrite5mTokens int64 `json:"cacheWrite5mTokens"`
	CacheWrite1hTokens int64 `json:"cacheWrite1hTokens"`
	ReasoningTokens    int64 `json:"reasoningTokens"`
	EmbeddingChunks    int64 `json:"embeddingChunks"`
}

type llmBarrierStatus struct {
	Active   bool `json:"active"`
	Count    int  `json:"count"`
	Waiting  int  `json:"waiting"`
	Released bool `json:"released"`
}

func fetchLLMTestStats(ctx *cases.Context, cfg Config) (llmTestStats, error) {
	llmURL, err := requireLLMTestURL(cfg)
	if err != nil {
		return llmTestStats{}, err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodGet, llmURL+"/_control/stats", "", nil, nil)
	if err != nil {
		return llmTestStats{}, err
	}
	if resp.status != http.StatusOK {
		return llmTestStats{}, fmt.Errorf("GET %s/_control/stats returned %d (%s)", llmURL, resp.status, truncateSnippet(string(resp.body), 200))
	}
	var stats llmTestStats
	if err := json.Unmarshal(resp.body, &stats); err != nil {
		return llmTestStats{}, fmt.Errorf("decode llm /_control/stats: %w", err)
	}
	return stats, nil
}

func configureLLMTestService(ctx *cases.Context, cfg Config, payload map[string]any) error {
	llmURL, err := requireLLMTestURL(cfg)
	if err != nil {
		return err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodPost, llmURL+"/_control/config", "", payload, nil)
	if err != nil {
		return err
	}
	if resp.status != http.StatusOK {
		return fmt.Errorf("POST %s/_control/config returned %d (%s)", llmURL, resp.status, truncateSnippet(string(resp.body), 200))
	}
	return nil
}

func setLLMTestBarrier(ctx *cases.Context, cfg Config, count int) error {
	llmURL, err := requireLLMTestURL(cfg)
	if err != nil {
		return err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodPost, llmURL+"/_control/barrier", "", map[string]any{"count": count}, nil)
	if err != nil {
		return err
	}
	if resp.status != http.StatusOK {
		return fmt.Errorf("POST %s/_control/barrier returned %d (%s)", llmURL, resp.status, truncateSnippet(string(resp.body), 200))
	}
	return nil
}

func getLLMTestBarrier(ctx *cases.Context, cfg Config) (llmBarrierStatus, error) {
	llmURL, err := requireLLMTestURL(cfg)
	if err != nil {
		return llmBarrierStatus{}, err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodGet, llmURL+"/_control/barrier", "", nil, nil)
	if err != nil {
		return llmBarrierStatus{}, err
	}
	if resp.status != http.StatusOK {
		return llmBarrierStatus{}, fmt.Errorf("GET %s/_control/barrier returned %d (%s)", llmURL, resp.status, truncateSnippet(string(resp.body), 200))
	}
	var status llmBarrierStatus
	if err := json.Unmarshal(resp.body, &status); err != nil {
		return llmBarrierStatus{}, fmt.Errorf("decode llm /_control/barrier: %w", err)
	}
	return status, nil
}

func releaseLLMTestBarrier(ctx *cases.Context, cfg Config) error {
	llmURL, err := requireLLMTestURL(cfg)
	if err != nil {
		return err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodPost, llmURL+"/_control/barrier/release", "", map[string]any{}, nil)
	if err != nil {
		return err
	}
	if resp.status != http.StatusOK {
		return fmt.Errorf("POST %s/_control/barrier/release returned %d (%s)", llmURL, resp.status, truncateSnippet(string(resp.body), 200))
	}
	return nil
}

func unwrapDataObject(doc map[string]any) map[string]any {
	if doc == nil {
		return nil
	}
	if data, ok := doc["data"].(map[string]any); ok {
		return data
	}
	return doc
}

func fetchAdminQuotasData(ctx *cases.Context, cfg Config) (map[string]any, error) {
	base, err := requireBaseURL(cfg)
	if err != nil {
		return nil, err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodGet, base+"/api/v1/admin/quotas", cfg.AdminToken, nil, nil)
	if err != nil {
		return nil, err
	}
	if resp.status != http.StatusOK {
		return nil, fmt.Errorf("GET /api/v1/admin/quotas returned %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
	}
	doc, err := decodeJSONObject(resp.body)
	if err != nil {
		return nil, err
	}
	return unwrapDataObject(doc), nil
}

func findArrayPath(doc map[string]any, path ...string) ([]any, bool) {
	var cur any = doc
	for _, key := range path {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		cur, ok = m[key]
		if !ok {
			return nil, false
		}
	}
	arr, ok := cur.([]any)
	return arr, ok
}

func findBalanceByPolicyID(adminData map[string]any, policyID string) map[string]any {
	balances, ok := findArrayPath(adminData, "balances")
	if !ok {
		return nil
	}
	for _, raw := range balances {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if id, _ := m["policyId"].(string); id == policyID {
			return m
		}
	}
	return nil
}

func findBalanceByScopeMetric(adminData map[string]any, scopeType, metric, window string) map[string]any {
	balances, ok := findArrayPath(adminData, "balances")
	if !ok {
		return nil
	}
	for _, raw := range balances {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if s, _ := m["scopeType"].(string); s != scopeType {
			continue
		}
		if mt, _ := m["metric"].(string); mt != metric {
			continue
		}
		if w, _ := m["window"].(string); w != window {
			continue
		}
		return m
	}
	return nil
}

func findPolicyIDByScopeMetric(adminData map[string]any, scopeType, metric, window string) string {
	policies, ok := findArrayPath(adminData, "policies")
	if !ok {
		return ""
	}
	for _, raw := range policies {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if s, _ := m["scopeType"].(string); s != scopeType {
			continue
		}
		if mt, _ := m["metric"].(string); mt != metric {
			continue
		}
		if w, _ := m["window"].(string); w != window {
			continue
		}
		if id, _ := m["policyId"].(string); id != "" {
			return id
		}
	}
	return ""
}

func lookupBigIntPath(doc map[string]any, path ...string) (*big.Int, error) {
	raw := lookupStringPath(doc, path...)
	if raw == "" {
		return nil, fmt.Errorf("missing integer field at path %s", strings.Join(path, "."))
	}
	return lookupBigIntString(raw)
}

func checkBalanceConservation(bal map[string]any, expectedLimitNano *big.Int) (settled, held, available *big.Int, err error) {
	if bal == nil {
		return nil, nil, nil, errors.New("missing balance record")
	}
	settled, err = lookupBigIntPath(bal, "settledNano")
	if err != nil {
		return nil, nil, nil, err
	}
	held, err = lookupBigIntPath(bal, "heldNano")
	if err != nil {
		return nil, nil, nil, err
	}
	available, err = lookupBigIntPath(bal, "availableNano")
	if err != nil {
		return nil, nil, nil, err
	}
	limit, err := lookupBigIntPath(bal, "effectiveLimitNano")
	if err != nil {
		return nil, nil, nil, err
	}
	if expectedLimitNano != nil && limit.Cmp(expectedLimitNano) != 0 {
		return settled, held, available, fmt.Errorf("effectiveLimitNano mismatch: want %s, got %s", expectedLimitNano.String(), limit.String())
	}
	if settled.Sign() < 0 || held.Sign() < 0 || available.Sign() < 0 {
		return settled, held, available, fmt.Errorf("negative balance field: settled=%s held=%s available=%s", settled, held, available)
	}
	committed := new(big.Int).Add(settled, held)
	if committed.Cmp(limit) > 0 {
		return settled, held, available, fmt.Errorf("quota overdraft detected: settled(%s) + held(%s) = %s > limit(%s)", settled, held, committed, limit)
	}
	return settled, held, available, nil
}

func hasSweepArrays(doc map[string]any) bool {
	data := unwrapDataObject(doc)
	if _, ok := findArrayPath(data, "expiredUnstarted"); !ok {
		return false
	}
	if _, ok := findArrayPath(data, "movedToPendingReconciliation"); !ok {
		return false
	}
	if _, ok := findArrayPath(data, "finalizedConservativeCeiling"); !ok {
		return false
	}
	return true
}

func fetchAdminLogs(ctx *cases.Context, cfg Config, query string) ([]any, error) {
	base, err := requireBaseURL(cfg)
	if err != nil {
		return nil, err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodGet, base+"/api/v1/admin/logs?"+query, cfg.AdminToken, nil, nil)
	if err != nil {
		return nil, err
	}
	if resp.status != http.StatusOK {
		return nil, fmt.Errorf("GET /api/v1/admin/logs?%s returned %d (%s)", query, resp.status, truncateSnippet(string(resp.body), 200))
	}
	doc, err := decodeJSONObject(resp.body)
	if err != nil {
		return nil, err
	}
	data := unwrapDataObject(doc)
	logs, ok := findArrayPath(data, "logs")
	if !ok {
		return nil, fmt.Errorf("GET /api/v1/admin/logs?%s missing data.logs array", query)
	}
	return logs, nil
}

func countMatchingLogEvents(logs []any, eventName string) int {
	count := 0
	for _, raw := range logs {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if ev, _ := m["event"].(string); ev == eventName {
			count++
			continue
		}
		if act, _ := m["action"].(string); act == eventName {
			count++
		}
	}
	return count
}

func requireQuotaExceeded429(resp quotaHTTPResult, stepID string) error {
	if resp.status != http.StatusTooManyRequests {
		return fmt.Errorf("%s: expected HTTP 429 KB_QUOTA_EXCEEDED, got %d (%s)", stepID, resp.status, truncateSnippet(string(resp.body), 200))
	}
	code := errorCodeFromBody(resp.body)
	if code != "KB_QUOTA_EXCEEDED" {
		return fmt.Errorf("%s: expected error code KB_QUOTA_EXCEEDED on 429, got %q (%s)", stepID, code, truncateSnippet(string(resp.body), 200))
	}
	return nil
}

func extractPolicyID(doc map[string]any) string {
	data := unwrapDataObject(doc)
	if id := lookupStringPath(data, "policy", "policyId"); id != "" {
		return id
	}
	return lookupStringPath(doc, "policy", "policyId")
}

func createPlatformAppViaAPI(ctx *cases.Context, cfg Config, body map[string]any) (appID, token string, err error) {
	base, err := requireBaseURL(cfg)
	if err != nil {
		return "", "", err
	}
	resp, err := runQuotaHTTP(ctx, cfg, http.MethodPost, base+"/auth/apps", cfg.AdminToken, body, nil)
	if err != nil {
		return "", "", err
	}
	if resp.status != http.StatusCreated {
		return "", "", fmt.Errorf("POST /auth/apps expected HTTP 201, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 240))
	}
	doc, err := decodeJSONObject(resp.body)
	if err != nil {
		return "", "", err
	}
	data := unwrapDataObject(doc)
	appID = lookupStringPath(data, "app", "appId")
	token = lookupStringPath(data, "token")
	if appID == "" || token == "" {
		return "", "", fmt.Errorf("POST /auth/apps missing app.appId or token in response (%s)", truncateSnippet(string(resp.body), 240))
	}
	return appID, token, nil
}

func mergedEnv(cfg Config, extra map[string]string) []string {
	env := os.Environ()
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	if cfg.BaseURL != "" {
		env = append(env, "KB_GATEWAY_URL="+cfg.BaseURL)
	}
	for k, v := range extra {
		env = append(env, k+"="+v)
	}
	return env
}

func runQuotaCLI(ctx *cases.Context, cfg Config, dir string, args ...string) (quotaCLIResult, error) {
	timeout := cfg.CLITimeout
	if timeout <= 0 {
		timeout = defaultQuotaCLITimeout
	}
	cctx, cancel := context.WithTimeout(ctx.Ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(cctx, cfg.CLIBin, args...)
	if strings.TrimSpace(dir) != "" {
		cmd.Dir = dir
	}
	cmd.Env = mergedEnv(cfg, nil)
	if err := child.Configure(cmd, child.ProcessGroup); err != nil {
		return quotaCLIResult{}, fmt.Errorf("configure quota CLI process group: %w", err)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	res := quotaCLIResult{
		stdout: stdout.String(),
		stderr: stderr.String(),
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			res.exitCode = exitErr.ExitCode()
			return res, nil
		}
		return res, fmt.Errorf("exec %s %s: %w", cfg.CLIBin, strings.Join(args, " "), err)
	}
	return res, nil
}

func runQuotaCLIAndKill(ctx *cases.Context, cfg Config, dir string, waitBeforeKill time.Duration, args ...string) error {
	cctx, cancel := context.WithTimeout(ctx.Ctx, cfg.CLITimeout)
	defer cancel()

	cmd := exec.CommandContext(cctx, cfg.CLIBin, args...)
	if strings.TrimSpace(dir) != "" {
		cmd.Dir = dir
	}
	cmd.Env = mergedEnv(cfg, nil)
	if err := child.Start(cmd, child.ProcessGroup); err != nil {
		return fmt.Errorf("start %s %s: %w", cfg.CLIBin, strings.Join(args, " "), err)
	}
	if waitBeforeKill > 0 {
		select {
		case <-time.After(waitBeforeKill):
		case <-cctx.Done():
		}
	}
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	_ = cmd.Wait()
	return nil
}

func runQuotaHTTP(ctx *cases.Context, cfg Config, method, rawURL, bearerToken string, body any, headers map[string]string) (quotaHTTPResult, error) {
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return quotaHTTPResult{}, fmt.Errorf("marshal request body: %w", err)
		}
		reader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx.Ctx, method, rawURL, reader)
	if err != nil {
		return quotaHTTPResult{}, fmt.Errorf("build %s %s: %w", method, rawURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return quotaHTTPResult{}, fmt.Errorf("%s %s failed: %w", method, rawURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return quotaHTTPResult{}, fmt.Errorf("read %s %s body: %w", method, rawURL, err)
	}
	return quotaHTTPResult{
		status:  resp.StatusCode,
		headers: resp.Header.Clone(),
		body:    raw,
	}, nil
}

func decodeJSONObject(raw []byte) (map[string]any, error) {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, fmt.Errorf("decode JSON object (%q): %w", truncateSnippet(string(raw), 240), err)
	}
	return obj, nil
}

func requireJSONStatus(ctx *cases.Context, cfg Config, res quotaCLIResult, expectedExit int, stepID string) (map[string]any, error) {
	if res.exitCode != expectedExit {
		return nil, fmt.Errorf("%s: expected CLI exit %d, got %d (stdout=%s stderr=%s)",
			stepID, expectedExit, res.exitCode, truncateSnippet(res.stdout, 240), truncateSnippet(res.stderr, 240))
	}
	doc, err := decodeJSONObject([]byte(res.stdout))
	if err != nil {
		return nil, err
	}
	return unwrapDataObject(doc), nil
}

func lookupStringPath(doc map[string]any, path ...string) string {
	var cur any = doc
	for _, key := range path {
		m, ok := cur.(map[string]any)
		if !ok {
			return ""
		}
		cur, ok = m[key]
		if !ok {
			return ""
		}
	}
	switch v := cur.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case float64:
		return fmt.Sprintf("%.0f", v)
	default:
		return ""
	}
}

func lookupBigIntString(raw string) (*big.Int, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("empty integer string")
	}
	val, ok := new(big.Int).SetString(s, 10)
	if !ok {
		return nil, fmt.Errorf("invalid base-10 integer string %q", s)
	}
	return val, nil
}

func randomSuffix() string {
	buf := make([]byte, 4)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

func truncateSnippet(s string, maxLen int) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) <= maxLen {
		return trimmed
	}
	return trimmed[:maxLen] + "..."
}

func errorCodeFromBody(body []byte) string {
	obj, err := decodeJSONObject(body)
	if err != nil {
		return ""
	}
	if code := lookupStringPath(obj, "error", "code"); code != "" {
		return code
	}
	if code := lookupStringPath(obj, "kbErrorEnvelope", "code"); code != "" {
		return code
	}
	return lookupStringPath(obj, "code")
}
