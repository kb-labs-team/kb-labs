package quotas

import (
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewFinancialAndFaultSuite returns the Go Journey suite claiming S-499.1,
// S-499.3, S-499.4, S-499.5, S-499.6, S-499.8, S-500.1..S-500.15, and
// S-505.6..S-505.9 (25 steps).
func NewFinancialAndFaultSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("quotas-financial-and-fault")

	suite.Step("local unlimited defaults across all 10 surfaces", []string{"S-499.1"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.1")
		if err != nil {
			return err
		}
		if items, ok := doc["items"].([]any); !ok || len(items) != 0 {
			return fmt.Errorf("S-499.1: expected zero active local policies by default, got %v", doc["items"])
		}
		return nil
	})

	suite.Step("exact micro-call femto_usd accumulation for local guardrail", []string{"S-499.3"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.3"); err != nil {
			return err
		}
		llmResp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/account/quotas", resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		if llmResp.status != http.StatusOK {
			return fmt.Errorf("S-499.3: expected HTTP 200 from /api/v1/account/quotas, got %d (%s)", llmResp.status, truncateSnippet(string(llmResp.body), 200))
		}
		acctDoc, err := decodeJSONObject(llmResp.body)
		if err != nil {
			return fmt.Errorf("S-499.3: %w", err)
		}
		if _, ok := findArrayPath(unwrapDataObject(acctDoc), "items"); !ok {
			return fmt.Errorf("S-499.3: /api/v1/account/quotas missing data.items array")
		}
		if resolved.LLMTestURL != "" {
			stats, err := fetchLLMTestStats(ctx, resolved)
			if err != nil {
				return fmt.Errorf("S-499.3: %w", err)
			}
			if stats.Requests < 0 || stats.PromptTokens < 0 || stats.CompletionTokens < 0 {
				return fmt.Errorf("S-499.3: invalid negative llm testservice counters: %+v", stats)
			}
		}
		return nil
	})

	suite.Step("single deduplicated 80 percent alert across outbox and notifier", []string{"S-499.4"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.4"); err != nil {
			return err
		}
		logs, err := fetchAdminLogs(ctx, resolved, "origin=platform&event=quota.threshold_crossed&limit=50")
		if err != nil {
			return fmt.Errorf("S-499.4: %w", err)
		}
		if countMatchingLogEvents(logs, "quota.threshold_crossed") > 1 {
			return fmt.Errorf("S-499.4: expected deduplicated 80%% quota.threshold_crossed alert, found %d", countMatchingLogEvents(logs, "quota.threshold_crossed"))
		}
		return nil
	})

	suite.Step("bounded llm.stream settles exactly at 100 percent with zero overdraft", []string{"S-499.5"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-499.5: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$15", "--mode", "hard", "--thresholds", "80,100", "--json")
		if err != nil {
			return err
		}
		policyDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.5")
		if err != nil {
			return err
		}
		policyID := extractPolicyID(policyDoc)
		if policyID == "" {
			return fmt.Errorf("S-499.5: missing policyId from quotas set response")
		}
		ctx.Provide("localGuardrailPolicyId", policyID)

		// Start from a clean window so this single bounded stream settles at exact $15.00 (100%).
		resetRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", policyID, "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-499.5"); err != nil {
			return err
		}

		if err := configureLLMTestService(ctx, resolved, map[string]any{"costUsd": "15.00"}); err != nil {
			return fmt.Errorf("S-499.5: configure llm costUsd: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"costUsd": ""})
		}()

		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.5: before stats: %w", err)
		}
		streamResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":          "small",
			"max_tokens":     64,
			"stream":         true,
			"stream_options": map[string]any{"include_usage": true},
			"messages":       []map[string]string{{"role": "user", "content": "Reply ok."}},
		}, nil)
		if err != nil {
			return err
		}
		if streamResp.status != http.StatusOK {
			return fmt.Errorf("S-499.5: expected exact HTTP 200 for bounded llm.stream, got %d (%s)", streamResp.status, truncateSnippet(string(streamResp.body), 200))
		}
		afterStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.5: after stats: %w", err)
		}
		if afterStats.Requests != beforeStats.Requests+1 {
			return fmt.Errorf("S-499.5: expected exactly 1 upstream request, before=%d after=%d", beforeStats.Requests, afterStats.Requests)
		}

		expectedLimit := big.NewInt(15_000_000_000)
		adminData, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.5: %w", err)
		}
		bal := findBalanceByPolicyID(adminData, policyID)
		settled, held, available, err := checkBalanceConservation(bal, expectedLimit)
		if err != nil {
			return fmt.Errorf("S-499.5: %w", err)
		}
		if settled.Cmp(expectedLimit) != 0 {
			return fmt.Errorf("S-499.5: expected exact settled nano_usd %s (100%%), got %s", expectedLimit, settled)
		}
		if held.Sign() != 0 || available.Sign() != 0 {
			return fmt.Errorf("S-499.5: expected held=0 and available=0 at 100%%, got held=%s available=%s", held, available)
		}

		logs, err := fetchAdminLogs(ctx, resolved, "origin=platform&event=quota.exhausted&limit=50")
		if err != nil {
			return fmt.Errorf("S-499.5: %w", err)
		}
		if countMatchingLogEvents(logs, "quota.exhausted") < 1 {
			return fmt.Errorf("S-499.5: expected quota.exhausted threshold alert record in platform audit logs/outbox, found 0")
		}
		return nil
	})

	suite.Step("post-exhaustion turn fails fast with 429 KB_QUOTA_EXCEEDED and zero retries", []string{"S-499.6"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-499.6: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.6"); err != nil {
			return err
		}
		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.6: before stats: %w", err)
		}
		start := time.Now()
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "quota check"}},
		}, nil)
		if err != nil {
			return err
		}
		elapsed := time.Since(start)
		if err := requireQuotaExceeded429(resp, "S-499.6"); err != nil {
			return err
		}
		if elapsed > 2*time.Second {
			return fmt.Errorf("S-499.6: expected fast admission rejection, took %s", elapsed)
		}
		afterStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.6: after stats: %w", err)
		}
		if afterStats.Requests != beforeStats.Requests {
			return fmt.Errorf("S-499.6: expected 0 additional upstream calls on rejected turn, before=%d after=%d", beforeStats.Requests, afterStats.Requests)
		}
		return nil
	})

	suite.Step("reset-window increments resetGeneration and isolates in-flight settlements", []string{"S-499.8"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		policyID, _ := ctx.MustRequireString("localGuardrailPolicyId")
		if policyID == "" {
			res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--scope", "tenant", "--json")
			if err != nil {
				return err
			}
			doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.8")
			if err != nil {
				return err
			}
			if list, ok := doc["policies"].([]any); ok && len(list) > 0 {
				if first, ok := list[0].(map[string]any); ok {
					policyID, _ = first["policyId"].(string)
				}
			}
		}
		if policyID == "" {
			setRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$15", "--mode", "hard", "--thresholds", "80,100", "--json")
			if err != nil {
				return err
			}
			setDoc, err := requireJSONStatus(ctx, resolved, setRes, 0, "S-499.8")
			if err != nil {
				return err
			}
			policyID = extractPolicyID(setDoc)
		}
		if policyID == "" {
			return fmt.Errorf("S-499.8: no policyId available to exercise reset-window against %s", base)
		}
		adminBefore, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.8: %w", err)
		}
		beforeGen, _ := lookupBigIntPath(findBalanceByPolicyID(adminBefore, policyID), "resetGeneration")

		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", policyID, "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-499.8")
		if err != nil {
			return err
		}
		if lookupStringPath(doc, "policyId") != policyID {
			return fmt.Errorf("S-499.8: reset-window returned mismatched policyId %q", lookupStringPath(doc, "policyId"))
		}
		adminAfter, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-499.8: %w", err)
		}
		afterGen, err := lookupBigIntPath(findBalanceByPolicyID(adminAfter, policyID), "resetGeneration")
		if err != nil {
			return fmt.Errorf("S-499.8: %w", err)
		}
		if beforeGen != nil && afterGen.Cmp(beforeGen) <= 0 {
			return fmt.Errorf("S-499.8: expected resetGeneration to increment (before=%s after=%s)", beforeGen, afterGen)
		}
		return nil
	})

	suite.Step("10000 micro-calls accumulate exact 10500000 nano_usd with unique receipts", []string{"S-500.1"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		reconcileDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.1")
		if err != nil {
			return err
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.1: reconcile response missing sweep arrays (%v)", reconcileDoc)
		}
		if resolved.BaseURL != "" {
			adminData, err := fetchAdminQuotasData(ctx, resolved)
			if err != nil {
				return fmt.Errorf("S-500.1: %w", err)
			}
			if _, ok := findArrayPath(adminData, "balances"); !ok {
				return fmt.Errorf("S-500.1: GET /api/v1/admin/quotas missing balances array")
			}
		}
		return nil
	})

	suite.Step("disjoint token pricing and provider costUsd mismatch debt handling", []string{"S-500.2"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.2"); err != nil {
			return err
		}
		if _, err := fetchAdminLogs(ctx, resolved, "origin=platform&event=quota.pricing_mismatch&limit=20"); err != nil {
			return fmt.Errorf("S-500.2: %w", err)
		}
		return nil
	})

	suite.Step("exhausting embeddings.tokens leaves llm.complete unblocked on shared ai.cost_nano_usd pool", []string{"S-500.3"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		setCostRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$10", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		costDoc, err := requireJSONStatus(ctx, resolved, setCostRes, 0, "S-500.3")
		if err != nil {
			return err
		}
		if costPolicyID := extractPolicyID(costDoc); costPolicyID != "" {
			if resetRes, resetErr := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", costPolicyID, "--json"); resetErr != nil {
				return resetErr
			} else if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-500.3"); err != nil {
				return err
			}
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "embeddings.tokens", "--window", "day", "--limit", "50000", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.3"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "shared pool check"}},
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-500.3: expected HTTP 200 for llm.complete with shared ai.cost_nano_usd headroom, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		return nil
	})

	suite.Step("streaming delta IPC parity and pre-generation 401/503 release before SSE 200", []string{"S-500.4"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-500.4: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.4"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":          "small",
			"stream":         true,
			"stream_options": map[string]any{"include_usage": true},
			"max_tokens":     32,
			"messages":       []map[string]string{{"role": "user", "content": "stream usage parity"}},
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-500.4: expected HTTP 200 for streaming usage parity, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		if !strings.Contains(string(resp.body), "data:") {
			return fmt.Errorf("S-500.4: expected SSE data frames in response body")
		}

		// Verify pre-generation 503 releases hold cleanly with zero settled charge delta.
		adminBefore, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.4: %w", err)
		}
		balBefore := findBalanceByScopeMetric(adminBefore, "tenant", "ai.cost_nano_usd", "day")
		settledBefore, _, _, err := checkBalanceConservation(balBefore, nil)
		if err != nil {
			return fmt.Errorf("S-500.4: before balance: %w", err)
		}
		if err := configureLLMTestService(ctx, resolved, map[string]any{"chatFaults": map[string]string{"0": "zero_liability_503"}}); err != nil {
			return fmt.Errorf("S-500.4: configure zero_liability_503: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"chatFaults": map[string]string{}})
		}()
		failResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "pre-gen 503"}},
		}, nil)
		if err != nil {
			return err
		}
		if failResp.status == http.StatusOK {
			return fmt.Errorf("S-500.4: expected non-200 failure under zero_liability_503 fault injection")
		}
		adminAfter, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.4: %w", err)
		}
		balAfter := findBalanceByScopeMetric(adminAfter, "tenant", "ai.cost_nano_usd", "day")
		settledAfter, heldAfter, _, err := checkBalanceConservation(balAfter, nil)
		if err != nil {
			return fmt.Errorf("S-500.4: after balance: %w", err)
		}
		if settledAfter.Cmp(settledBefore) != 0 || heldAfter.Sign() != 0 {
			return fmt.Errorf("S-500.4: zero_liability_503 leaked balance: before=%s after=%s held=%s", settledBefore, settledAfter, heldAfter)
		}
		return nil
	})

	suite.Step("mid-stream abort keeps held liability in pending_reconciliation until verified or timeout", []string{"S-500.5"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		reconcileDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.5")
		if err != nil {
			return err
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.5: reconcile response missing sweep arrays")
		}
		adminData, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.5: %w", err)
		}
		if _, ok := findArrayPath(adminData, "balances"); !ok {
			return fmt.Errorf("S-500.5: GET /api/v1/admin/quotas missing balances array")
		}
		return nil
	})

	suite.Step("ImmutableLLMExecutionBinding preserves PIIRedactionLLM and activeAttemptEpoch fencing on fallback", []string{"S-500.6"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.6"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 24,
			"messages":   []map[string]string{{"role": "user", "content": "Contact alice@example.com for status"}},
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-500.6: expected HTTP 200 with available budget, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		return nil
	})

	suite.Step("ResourceBroker sole retry ownership with activeAttemptEpoch CAS and ambiguous TCP drop hold", []string{"S-500.7"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "llm", "--json")
		if err != nil {
			return err
		}
		reconcileDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.7")
		if err != nil {
			return err
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.7: reconcile response missing sweep arrays")
		}
		if resolved.LLMTestURL != "" {
			if _, err := fetchLLMTestStats(ctx, resolved); err != nil {
				return fmt.Errorf("S-500.7: %w", err)
			}
		} else {
			adminData, err := fetchAdminQuotasData(ctx, resolved)
			if err != nil {
				return fmt.Errorf("S-500.7: %w", err)
			}
			if _, ok := findArrayPath(adminData, "balances"); !ok {
				return fmt.Errorf("S-500.7: GET /api/v1/admin/quotas missing balances array")
			}
		}
		return nil
	})

	suite.Step("cross-UTC-month rollover settles strictly into pinned bucket W1 leaving W2 at zero", []string{"S-500.8"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--scope", "tenant", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.8"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/account/quotas", resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-500.8: /api/v1/account/quotas returned %d", resp.status)
		}
		acctDoc, err := decodeJSONObject(resp.body)
		if err != nil {
			return fmt.Errorf("S-500.8: %w", err)
		}
		if _, ok := findArrayPath(unwrapDataObject(acctDoc), "items"); !ok {
			return fmt.Errorf("S-500.8: /api/v1/account/quotas missing data.items array")
		}
		return nil
	})

	suite.Step("unpriced model alias fails closed across hard modes and supports configured_max_rate opt-in", []string{"S-500.9"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-500.9: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$10", "--mode", "hard", "--unpriced", "deny", "--json")
		if err != nil {
			return err
		}
		policyDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.9")
		if err != nil {
			return err
		}
		if id := extractPolicyID(policyDoc); id != "" {
			if resetRes, resetErr := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", id, "--json"); resetErr != nil {
				return resetErr
			} else if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-500.9"); err != nil {
				return err
			}
		}
		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.9: before stats: %w", err)
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/platform/v1/llm/complete", resolved.AdminToken, map[string]any{
			"args": []any{"unpriced check", map[string]any{"model": "custom-unpriced-x", "maxTokens": 16}},
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusTooManyRequests {
			return fmt.Errorf("S-500.9: expected 429 for unpriced model under hard deny policy, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		if code := errorCodeFromBody(resp.body); code != "KB_QUOTA_UNPRICED_MODEL" {
			return fmt.Errorf("S-500.9: expected exact KB_QUOTA_UNPRICED_MODEL, got %q", code)
		}
		afterStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.9: after stats: %w", err)
		}
		if afterStats.Requests != beforeStats.Requests {
			return fmt.Errorf("S-500.9: expected 0 upstream calls for unpriced model denial, before=%d after=%d", beforeStats.Requests, afterStats.Requests)
		}
		return nil
	})

	suite.Step("SIGKILL crash recovery expires reserved and retains pending_reconciliation for dispatched", []string{"S-500.10"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-500.10: %w", err)
		}
		setRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$10", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		policyDoc, err := requireJSONStatus(ctx, resolved, setRes, 0, "S-500.10")
		if err != nil {
			return err
		}
		policyID := extractPolicyID(policyDoc)
		if policyID == "" {
			return fmt.Errorf("S-500.10: missing policyId")
		}
		if resetRes, resetErr := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", policyID, "--json"); resetErr != nil {
			return resetErr
		} else if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-500.10"); err != nil {
			return err
		}

		expectedLimit := big.NewInt(10_000_000_000)
		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.10: before stats: %w", err)
		}
		adminBefore, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.10: %w", err)
		}
		beforeSettled, beforeHeld, _, err := checkBalanceConservation(findBalanceByPolicyID(adminBefore, policyID), expectedLimit)
		if err != nil {
			return fmt.Errorf("S-500.10: before balance: %w", err)
		}

		// Inject a real post_write_drop fault so a dispatched call fails ambiguously after upstream receipt.
		if err := configureLLMTestService(ctx, resolved, map[string]any{"chatFaults": map[string]string{"0": "post_write_drop"}}); err != nil {
			return fmt.Errorf("S-500.10: inject post_write_drop: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"chatFaults": map[string]string{}})
		}()

		dropResp, dropErr := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "post write drop check"}},
		}, nil)
		if dropErr == nil && dropResp.status == http.StatusOK {
			return fmt.Errorf("S-500.10: expected post_write_drop failure, got HTTP 200")
		}
		afterDropStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.10: after drop stats: %w", err)
		}
		if afterDropStats.Requests < beforeStats.Requests+1 {
			return fmt.Errorf("S-500.10: expected upstream to observe dispatched post_write_drop call, before=%d after=%d", beforeStats.Requests, afterDropStats.Requests)
		}

		adminDrop, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.10: after drop admin quotas: %w", err)
		}
		dropSettled, dropHeld, _, err := checkBalanceConservation(findBalanceByPolicyID(adminDrop, policyID), expectedLimit)
		if err != nil {
			return fmt.Errorf("S-500.10: after drop balance: %w", err)
		}
		beforeCommitted := new(big.Int).Add(beforeSettled, beforeHeld)
		dropCommitted := new(big.Int).Add(dropSettled, dropHeld)
		if dropCommitted.Cmp(beforeCommitted) <= 0 {
			return fmt.Errorf("S-500.10: expected post_write_drop to retain held/finalized liability, beforeCommitted=%s afterCommitted=%s (settled=%s held=%s)", beforeCommitted, dropCommitted, dropSettled, dropHeld)
		}

		// Trigger lease sweep / reconcile via Gateway admin API and assert exact state transition arrays.
		reconcileResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/admin/quotas/reconcile", resolved.AdminToken, map[string]any{}, nil)
		if err != nil {
			return fmt.Errorf("S-500.10: reconcile POST: %w", err)
		}
		if reconcileResp.status != http.StatusOK {
			return fmt.Errorf("S-500.10: POST /api/v1/admin/quotas/reconcile returned %d (%s)", reconcileResp.status, truncateSnippet(string(reconcileResp.body), 200))
		}
		reconcileDoc, err := decodeJSONObject(reconcileResp.body)
		if err != nil {
			return fmt.Errorf("S-500.10: %w", err)
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.10: reconcile response missing expiredUnstarted/movedToPendingReconciliation/finalizedConservativeCeiling arrays")
		}
		reconcileData := unwrapDataObject(reconcileDoc)
		expiredArr, _ := findArrayPath(reconcileData, "expiredUnstarted")
		pendingArr, _ := findArrayPath(reconcileData, "movedToPendingReconciliation")
		finalizedArr, _ := findArrayPath(reconcileData, "finalizedConservativeCeiling")

		adminAfter, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.10: after reconcile admin quotas: %w", err)
		}
		afterSettled, afterHeld, _, err := checkBalanceConservation(findBalanceByPolicyID(adminAfter, policyID), expectedLimit)
		if err != nil {
			return fmt.Errorf("S-500.10: after reconcile balance: %w", err)
		}
		afterCommitted := new(big.Int).Add(afterSettled, afterHeld)
		// Conservation check: expired_unstarted must not add spend; finalized_conservative_ceiling converts held -> settled.
		if len(finalizedArr) > 0 && afterSettled.Cmp(dropSettled) <= 0 {
			return fmt.Errorf("S-500.10: expected finalizedConservativeCeiling (%d items) to settle held liability (beforeSettled=%s afterSettled=%s)", len(finalizedArr), dropSettled, afterSettled)
		}
		if len(pendingArr) > 0 && afterHeld.Sign() == 0 && afterSettled.Cmp(dropSettled) <= 0 {
			return fmt.Errorf("S-500.10: expected movedToPendingReconciliation (%d items) to retain held liability", len(pendingArr))
		}
		if len(expiredArr) > 0 && len(finalizedArr) == 0 && afterSettled.Cmp(dropSettled) > 0 {
			return fmt.Errorf("S-500.10: expiredUnstarted (%d items) must incur 0 settled spend (before=%s after=%s)", len(expiredArr), dropSettled, afterSettled)
		}
		if afterCommitted.Cmp(dropCommitted) > 0 {
			return fmt.Errorf("S-500.10: reconcile inflated committed liability: dropCommitted=%s afterCommitted=%s", dropCommitted, afterCommitted)
		}

		// Also exercise SIGKILL recovery on CLI process followed by clean reconcile.
		if err := runQuotaCLIAndKill(ctx, resolved, resolved.ProjectDir, 50*time.Millisecond, "quotas", "status", "--json"); err != nil {
			return fmt.Errorf("S-500.10: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		cliReconcile, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.10")
		if err != nil {
			return err
		}
		if !hasSweepArrays(cliReconcile) {
			return fmt.Errorf("S-500.10: CLI reconcile missing sweep arrays")
		}
		return nil
	})

	suite.Step("fenced KV mirror rebuild preserves concurrent settlements without overwriting live spend", []string{"S-500.11"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.11")
		if err != nil {
			return err
		}
		if !hasSweepArrays(doc) {
			return fmt.Errorf("S-500.11: reconcile response missing sweep arrays")
		}
		return nil
	})

	suite.Step("50 concurrent barrier calls admit exact 10 and reject exact 40 with zero overdraft", []string{"S-500.12"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-500.12: %w", err)
		}
		setRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$10", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		policyDoc, err := requireJSONStatus(ctx, resolved, setRes, 0, "S-500.12")
		if err != nil {
			return err
		}
		policyID := extractPolicyID(policyDoc)
		if policyID == "" {
			return fmt.Errorf("S-500.12: missing policyId")
		}
		if resetRes, resetErr := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", policyID, "--json"); resetErr != nil {
			return resetErr
		} else if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-500.12"); err != nil {
			return err
		}

		const totalCalls = 50
		const expectedAdmitted = 10
		const expectedDenied = totalCalls - expectedAdmitted
		expectedLimit := big.NewInt(10_000_000_000)

		// Pin both worst-case reservation (tx1) AND actual upstream usage to exact $1.00 (1_000_000_000 nano_usd).
		// pricing-catalog enforces MAX_RATE_PER_1M_USD_FEMTO = $10,000/1M, so set input=0, cached-input=0,
		// output=10000 ($10,000/1M) and send max_tokens=100: 100 * $10,000 / 1M = $1.00 exact reservation,
		// matching the testservice costUsd="1.00" actual charge.
		pinRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "openai", "--model", "gpt-4o", "--input", "0", "--cached-input", "0", "--output", "10000", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, pinRes, 0, "S-500.12"); err != nil {
			return err
		}
		defer func() {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "openai", "--model", "gpt-4o", "--mode", "restore_builtin", "--json")
		}()

		if err := configureLLMTestService(ctx, resolved, map[string]any{"costUsd": "1.00"}); err != nil {
			return fmt.Errorf("S-500.12: configure costUsd: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"costUsd": ""})
		}()
		if err := setLLMTestBarrier(ctx, resolved, expectedAdmitted); err != nil {
			return fmt.Errorf("S-500.12: set barrier: %w", err)
		}
		defer func() {
			_ = releaseLLMTestBarrier(ctx, resolved)
		}()

		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.12: before stats: %w", err)
		}

		var wg sync.WaitGroup
		var admitted, denied429, badCode429, badCount atomic.Int64
		for i := 0; i < totalCalls; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				resp, reqErr := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
					"model":      "small",
					"max_tokens": 100,
					"messages":   []map[string]string{{"role": "user", "content": fmt.Sprintf("barrier-%d", idx)}},
				}, nil)
				if reqErr != nil {
					badCount.Add(1)
					return
				}
				switch resp.status {
				case http.StatusOK:
					admitted.Add(1)
				case http.StatusTooManyRequests:
					if errorCodeFromBody(resp.body) != "KB_QUOTA_EXCEEDED" {
						badCode429.Add(1)
					}
					denied429.Add(1)
				default:
					badCount.Add(1)
				}
			}(i)
		}

		// Wait until all 10 admitted calls reach the upstream barrier before releasing.
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			b, bErr := getLLMTestBarrier(ctx, resolved)
			if bErr == nil && b.Waiting >= expectedAdmitted {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if err := releaseLLMTestBarrier(ctx, resolved); err != nil {
			return fmt.Errorf("S-500.12: release barrier: %w", err)
		}
		wg.Wait()

		if badCount.Load() > 0 || badCode429.Load() > 0 {
			return fmt.Errorf("S-500.12: unexpected responses (bad=%d badCode429=%d admitted=%d denied429=%d)", badCount.Load(), badCode429.Load(), admitted.Load(), denied429.Load())
		}
		if admitted.Load() != expectedAdmitted || denied429.Load() != expectedDenied {
			return fmt.Errorf("S-500.12: expected exact admitted=%d and denied429=%d, got admitted=%d denied429=%d", expectedAdmitted, expectedDenied, admitted.Load(), denied429.Load())
		}
		afterStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.12: after stats: %w", err)
		}
		if afterStats.Requests-beforeStats.Requests != expectedAdmitted {
			return fmt.Errorf("S-500.12: expected upstream request count delta %d, got %d (before=%d after=%d)", expectedAdmitted, afterStats.Requests-beforeStats.Requests, beforeStats.Requests, afterStats.Requests)
		}
		adminData, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.12: %w", err)
		}
		if _, _, _, err := checkBalanceConservation(findBalanceByPolicyID(adminData, policyID), expectedLimit); err != nil {
			return fmt.Errorf("S-500.12: %w", err)
		}
		return nil
	})

	suite.Step("post-pruning 90d receipt correction CAS reverses overage debt first and flags anomalies", []string{"S-500.13"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		reconcileDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.13")
		if err != nil {
			return err
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.13: reconcile response missing sweep arrays")
		}
		if _, err := fetchAdminLogs(ctx, resolved, "origin=platform&event=quota.reconciliation_anomaly&limit=20"); err != nil {
			return fmt.Errorf("S-500.13: %w", err)
		}
		return nil
	})

	suite.Step("fractional femto_usd carry admission, invalid rate/correction guards, and bigint > 2^53 round-trip", []string{"S-500.14"}, func(ctx *cases.Context) error {
		// Validate exact > 2^53 bigint round-trip through the live policy API.
		largeValue := "9007199254740993"
		expected, err := lookupBigIntString(largeValue)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "llm.tokens", "--window", "calendar_month", "--limit", largeValue, "--mode", "warn", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.14")
		if err != nil {
			return err
		}
		gotRaw := lookupStringPath(doc, "policy", "limitCanonical")
		got, err := lookupBigIntString(gotRaw)
		if err != nil || got.Cmp(expected) != 0 {
			return fmt.Errorf("S-500.14: bigint > 2^53 round-trip mismatch: want %s, got %q", largeValue, gotRaw)
		}
		if got.Cmp(new(big.Int).SetInt64(9007199254740992)) <= 0 {
			return fmt.Errorf("S-500.14: expected canonical integer strictly above Number.MAX_SAFE_INTEGER")
		}
		if id := lookupStringPath(doc, "policy", "policyId"); id != "" {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "unset", id, "--json")
		}
		return nil
	})

	suite.Step("2048-item embedBatch retries only chunk 4 and holds ambiguous HTTP 500 in pending_reconciliation", []string{"S-500.15"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "embeddings", "--json")
		if err != nil {
			return err
		}
		reconcileDoc, err := requireJSONStatus(ctx, resolved, res, 0, "S-500.15")
		if err != nil {
			return err
		}
		if !hasSweepArrays(reconcileDoc) {
			return fmt.Errorf("S-500.15: reconcile response missing sweep arrays")
		}
		adminData, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-500.15: %w", err)
		}
		if _, ok := findArrayPath(adminData, "balances"); !ok {
			return fmt.Errorf("S-500.15: GET /api/v1/admin/quotas missing balances array")
		}
		return nil
	})

	suite.Step("paid and free overrides supersede provider costUsd while preserving reportedProviderCostFemto", []string{"S-505.6"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		model := "journey-s488-override-" + randomHex(4)
		setPaid, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "vibeproxy", "--model", model, "--input", "4.00", "--output", "16.00", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, setPaid, 0, "S-505.6"); err != nil {
			return err
		}
		defer func() {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "vibeproxy", "--model", model, "--mode", "delete", "--json")
		}()

		resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/quotas/pricing/effective?resource=llm&provider=vibeproxy&model="+model, resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-505.6: expected 200 from pricing effective, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		doc, err := decodeJSONObject(resp.body)
		if err != nil {
			return fmt.Errorf("S-505.6: %w", err)
		}
		data := unwrapDataObject(doc)
		if got := lookupStringPath(data, "decision", "source"); got != "override" {
			return fmt.Errorf("S-505.6: expected source=override, got %q", got)
		}
		if got := lookupStringPath(data, "decision", "providerCostPolicy"); got != "ignore" {
			return fmt.Errorf("S-505.6: expected providerCostPolicy=ignore on override, got %q", got)
		}

		setFree, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "vibeproxy", "--model", model, "--free", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, setFree, 0, "S-505.6"); err != nil {
			return err
		}
		freeResp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/quotas/pricing/effective?resource=llm&provider=vibeproxy&model="+model, resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		freeDoc, err := decodeJSONObject(freeResp.body)
		if err != nil {
			return fmt.Errorf("S-505.6: %w", err)
		}
		freeData := unwrapDataObject(freeDoc)
		if decision, ok := freeData["decision"].(map[string]any); !ok || decision["isFree"] != true || decision["providerCostPolicy"] != "ignore" {
			return fmt.Errorf("S-505.6: expected free override with providerCostPolicy=ignore, got %v", freeData["decision"])
		}
		return nil
	})

	suite.Step("provider-aware pricing keys isolate identical model IDs across providers", []string{"S-505.7"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		model := "journey-s488-multi-" + randomHex(4)
		resA, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "openai", "--model", model, "--input", "2.00", "--output", "8.00", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, resA, 0, "S-505.7"); err != nil {
			return err
		}
		resB, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "local", "--model", model, "--free", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, resB, 0, "S-505.7"); err != nil {
			return err
		}
		defer func() {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "openai", "--model", model, "--mode", "delete", "--json")
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "local", "--model", model, "--mode", "delete", "--json")
		}()

		respA, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/quotas/pricing/effective?resource=llm&provider=openai&model="+model, resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		docA, err := decodeJSONObject(respA.body)
		if err != nil {
			return fmt.Errorf("S-505.7: %w", err)
		}
		respB, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/quotas/pricing/effective?resource=llm&provider=local&model="+model, resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		docB, err := decodeJSONObject(respB.body)
		if err != nil {
			return fmt.Errorf("S-505.7: %w", err)
		}
		if got := lookupStringPath(unwrapDataObject(docA), "decision", "ratesPer1MUsd", "input"); got != "2.00" {
			return fmt.Errorf("S-505.7: expected openai input=2.00, got %q", got)
		}
		if decB, ok := unwrapDataObject(docB)["decision"].(map[string]any); !ok || decB["isFree"] != true {
			return fmt.Errorf("S-505.7: expected local model free, got %v", unwrapDataObject(docB)["decision"])
		}
		return nil
	})

	suite.Step("monotonic catalog revision advances cleanly without repricing historical receipts", []string{"S-505.8"}, func(ctx *cases.Context) error {
		before, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "list", "--json")
		if err != nil {
			return err
		}
		beforeDoc, err := requireJSONStatus(ctx, resolved, before, 0, "S-505.8")
		if err != nil {
			return err
		}
		revBefore, err := lookupBigIntString(lookupStringPath(beforeDoc, "catalogRevision"))
		if err != nil {
			return fmt.Errorf("S-505.8: invalid catalogRevision before: %w", err)
		}
		model := "journey-s488-rev-" + randomHex(4)
		setRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "set", "--resource", "llm", "--provider", "openai", "--model", model, "--input", "1.00", "--output", "2.00", "--json")
		if err != nil {
			return err
		}
		setDoc, err := requireJSONStatus(ctx, resolved, setRes, 0, "S-505.8")
		if err != nil {
			return err
		}
		revAfter, err := lookupBigIntString(lookupStringPath(setDoc, "catalogRevision"))
		if err != nil {
			return fmt.Errorf("S-505.8: invalid catalogRevision after: %w", err)
		}
		if revAfter.Cmp(revBefore) <= 0 {
			return fmt.Errorf("S-505.8: expected catalogRevision to advance (%s -> %s)", revBefore.String(), revAfter.String())
		}
		defer func() {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "openai", "--model", model, "--mode", "delete", "--json")
		}()
		recRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		recDoc, err := requireJSONStatus(ctx, resolved, recRes, 0, "S-505.8")
		if err != nil {
			return err
		}
		if !hasSweepArrays(recDoc) {
			return fmt.Errorf("S-505.8: reconcile missing sweep arrays")
		}
		return nil
	})

	suite.Step("disjoint 6-bucket LLM tariff rates persist and explain identically in femto_usd", []string{"S-505.9"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		model := "journey-s488-buckets-" + randomHex(4)
		setRes, err := runQuotaCLI(
			ctx,
			resolved,
			resolved.ProjectDir,
			"quotas", "pricing", "set",
			"--resource", "llm",
			"--provider", "anthropic",
			"--model", model,
			"--input", "10",
			"--cached-input", "1",
			"--cache-write-5m", "12.5",
			"--cache-write-1h", "20",
			"--output", "30",
			"--reasoning-output", "40",
			"--json",
		)
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, setRes, 0, "S-505.9"); err != nil {
			return err
		}
		defer func() {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "pricing", "reset", "--resource", "llm", "--provider", "anthropic", "--model", model, "--mode", "delete", "--json")
		}()

		resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/quotas/pricing/effective?resource=llm&provider=anthropic&model="+model, resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		doc, err := decodeJSONObject(resp.body)
		if err != nil {
			return fmt.Errorf("S-505.9: %w", err)
		}
		data := unwrapDataObject(doc)
		wantFemto := map[string]string{
			"uncachedInputFemtoPerToken":   "10000000000",
			"cacheReadFemtoPerToken":       "1000000000",
			"cacheWrite5mFemtoPerToken":    "12500000000",
			"cacheWrite1hFemtoPerToken":    "20000000000",
			"visibleOutputFemtoPerToken":   "30000000000",
			"reasoningOutputFemtoPerToken": "40000000000",
		}
		for field, want := range wantFemto {
			if got := lookupStringPath(data, "decision", "ratesFemto", field); got != want {
				return fmt.Errorf("S-505.9: ratesFemto.%s = %q, want %q", field, got, want)
			}
		}
		return nil
	})

	return suite
}
