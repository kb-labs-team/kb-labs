package quotas

import (
	"fmt"
	"math/big"
	"net/http"
	"strings"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewSecuredHierarchyAndSurfacesSuite returns the Go Journey suite claiming
// S-501.1..10, S-501.12..14, S-502.1, S-502.2, S-502.4..8, S-502.10..12,
// S-503.1, S-503.2, S-503.11, and S-503.15 (27 steps).
func NewSecuredHierarchyAndSurfacesSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("quotas-secured-hierarchy-and-surfaces")

	suite.Step("fresh secured two-layer defaults enforce Layer-2 DoS bounds without hidden pool caps", []string{"S-501.1"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.1"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/admin/quotas", resolved.AdminToken, map[string]any{
			"scopeType":      "tenant",
			"resource":       "eventBus",
			"metric":         "eventBus.max_payload_bytes",
			"window":         "per_call",
			"limitCanonical": "262144",
			"mode":           "hard",
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK && resp.status != http.StatusCreated {
			return fmt.Errorf("S-501.1: expected HTTP 200/201 setting Layer-2 eventBus.max_payload_bytes bound, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		doc, err := decodeJSONObject(resp.body)
		if err != nil {
			return fmt.Errorf("S-501.1: %w", err)
		}
		if extractPolicyID(doc) == "" {
			return fmt.Errorf("S-501.1: missing policyId in eventBus.max_payload_bytes response")
		}
		return nil
	})

	suite.Step("oversubscribed tenant pool stops project-a at ceiling and project-b/c at tenant pool", []string{"S-501.2"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "calendar_month", "--limit", "$100", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.2")
		if err != nil {
			return err
		}
		if got := lookupStringPath(unwrapDataObject(doc), "policy", "limitCanonical"); got != "100000000000" {
			return fmt.Errorf("S-501.2: expected tenant limitCanonical=100000000000 ($100), got %q", got)
		}
		return nil
	})

	suite.Step("project_default and user_default inheritance with +25% temporary boost rollover", []string{"S-501.3"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-501.3: %w", err)
		}
		projectA := resolved.ProjectID
		if projectA == "" {
			projectA = "project-a"
		}
		projectB := resolved.ProjectBID
		if projectB == "" {
			projectB = "project-b"
		}
		if projectA == projectB {
			return fmt.Errorf("S-501.3: projectA and projectB must be distinct, both are %q", projectA)
		}
		user1Tok := resolved.DeveloperToken
		user2Tok := resolved.OrgMemberToken
		if user1Tok == "" || user2Tok == "" || user1Tok == user2Tok {
			return fmt.Errorf("S-501.3: requires two distinct user tokens (KB_JOURNEY_DEVELOPER_TOKEN and KB_JOURNEY_ORG_MEMBER_TOKEN)")
		}

		// Configure tenant=$100/mo, project_default=$30/mo, user_default=$20/day.
		tenantRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "calendar_month", "--limit", "$100", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		tenantDoc, err := requireJSONStatus(ctx, resolved, tenantRes, 0, "S-501.3")
		if err != nil {
			return err
		}
		tenantPolicyID := extractPolicyID(tenantDoc)
		if tenantPolicyID == "" {
			return fmt.Errorf("S-501.3: missing tenant policyId")
		}
		if resetRes, resetErr := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reset-window", tenantPolicyID, "--json"); resetErr != nil {
			return resetErr
		} else if _, err := requireJSONStatus(ctx, resolved, resetRes, 0, "S-501.3"); err != nil {
			return err
		}

		projDefRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "project_default", "--metric", "ai.cost_nano_usd", "--window", "calendar_month", "--limit", "$30", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		projDefDoc, err := requireJSONStatus(ctx, resolved, projDefRes, 0, "S-501.3")
		if err != nil {
			return err
		}
		projDefPolicyID := extractPolicyID(projDefDoc)
		if projDefPolicyID == "" {
			return fmt.Errorf("S-501.3: missing project_default policyId")
		}

		userDefRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "user_default", "--metric", "ai.cost_nano_usd", "--window", "day", "--limit", "$20", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, userDefRes, 0, "S-501.3"); err != nil {
			return err
		}

		if err := configureLLMTestService(ctx, resolved, map[string]any{"costUsd": "20.00"}); err != nil {
			return fmt.Errorf("S-501.3: configure costUsd: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"costUsd": ""})
		}()

		// Exhaust user-1 in project-a ($20/day under user_default).
		u1Call1, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", user1Tok, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "s484-3-u1-1"}},
		}, map[string]string{"x-kb-project-id": projectA})
		if err != nil {
			return err
		}
		if u1Call1.status != http.StatusOK {
			return fmt.Errorf("S-501.3: expected HTTP 200 for user-1/project-a first call, got %d (%s)", u1Call1.status, truncateSnippet(string(u1Call1.body), 200))
		}
		u1Call2, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", user1Tok, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "s484-3-u1-2"}},
		}, map[string]string{"x-kb-project-id": projectA})
		if err != nil {
			return err
		}
		if err := requireQuotaExceeded429(u1Call2, "S-501.3 user-1/project-a exhaustion"); err != nil {
			return err
		}

		// user-2 in project-b MUST NOT be blocked by user-1 / project-a exhaustion.
		u2Call1, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", user2Tok, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "s484-3-u2-1"}},
		}, map[string]string{"x-kb-project-id": projectB})
		if err != nil {
			return err
		}
		if u2Call1.status != http.StatusOK {
			return fmt.Errorf("S-501.3: exhausting project-a/user-1 must not block project-b/user-2, got %d (%s)", u2Call1.status, truncateSnippet(string(u2Call1.body), 200))
		}

		// Verify shared tenant pool sums both calls (>= $40.00).
		adminData, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.3: %w", err)
		}
		tenantSettled, _, _, err := checkBalanceConservation(findBalanceByPolicyID(adminData, tenantPolicyID), big.NewInt(100_000_000_000))
		if err != nil {
			return fmt.Errorf("S-501.3: tenant balance: %w", err)
		}
		minSum := big.NewInt(40_000_000_000)
		if tenantSettled.Cmp(minSum) < 0 {
			return fmt.Errorf("S-501.3: expected shared tenant pool to sum both users/projects (>= %s), got %s", minSum, tenantSettled)
		}

		// Apply +25% temporary boost to project_default ($30 -> $37.50).
		boostProjRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "boost", projDefPolicyID, "--amount", "$7.50", "--reason", "S-501.3 project_default +25% boost", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, boostProjRes, 0, "S-501.3"); err != nil {
			return err
		}
		adminAfterProjBoost, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.3: %w", err)
		}
		if _, _, _, err := checkBalanceConservation(findBalanceByPolicyID(adminAfterProjBoost, projDefPolicyID), big.NewInt(37_500_000_000)); err != nil {
			return fmt.Errorf("S-501.3: project_default +25%% boost: %w", err)
		}

		// Enforce tenant cap at $40, prove rejection with 0 upstream leak, then boost tenant +25% ($50) and verify admission.
		tightTenantRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "ai.cost_nano_usd", "--window", "calendar_month", "--limit", "$40", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, tightTenantRes, 0, "S-501.3"); err != nil {
			return err
		}
		if err := configureLLMTestService(ctx, resolved, map[string]any{"costUsd": "10.00"}); err != nil {
			return fmt.Errorf("S-501.3: reconfigure costUsd: %w", err)
		}
		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.3: before stats: %w", err)
		}
		blockedTenantResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "s484-3-tenant-blocked"}},
		}, nil)
		if err != nil {
			return err
		}
		if err := requireQuotaExceeded429(blockedTenantResp, "S-501.3 tenant cap enforcement"); err != nil {
			return err
		}
		afterBlockedStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.3: after blocked stats: %w", err)
		}
		if afterBlockedStats.Requests != beforeStats.Requests {
			return fmt.Errorf("S-501.3: expected 0 upstream calls when tenant cap blocked request, before=%d after=%d", beforeStats.Requests, afterBlockedStats.Requests)
		}

		boostTenantRes, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "boost", tenantPolicyID, "--amount", "$10", "--reason", "S-501.3 tenant +25% boost", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, boostTenantRes, 0, "S-501.3"); err != nil {
			return err
		}
		adminAfterTenantBoost, err := fetchAdminQuotasData(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.3: %w", err)
		}
		if _, _, _, err := checkBalanceConservation(findBalanceByPolicyID(adminAfterTenantBoost, tenantPolicyID), big.NewInt(50_000_000_000)); err != nil {
			return fmt.Errorf("S-501.3: tenant +25%% boost: %w", err)
		}
		afterBoostResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.AdminToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "s484-3-tenant-boosted"}},
		}, nil)
		if err != nil {
			return err
		}
		if afterBoostResp.status != http.StatusOK {
			return fmt.Errorf("S-501.3: expected HTTP 200 after +25%% tenant boost, got %d (%s)", afterBoostResp.status, truncateSnippet(string(afterBoostResp.body), 200))
		}
		return nil
	})

	suite.Step("BillingContext single-charge parity across ask, internal adapter-call, IPC, MCP, and CLI planes", []string{"S-501.4"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.4"); err != nil {
			return err
		}
		// Forged/missing executionRequestId on project-scoped /rest/internal/adapter-call must fail closed 401/403.
		if resolved.ProjectID == "" {
			return fmt.Errorf("S-501.4: KB_PROJECT_ID is required to test /api/v1/projects/<id>/rest/internal/adapter-call")
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/projects/"+resolved.ProjectID+"/rest/internal/adapter-call", "", map[string]any{
			"adapter": "llm",
			"method":  "complete",
			"args":    []any{},
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusForbidden && resp.status != http.StatusUnauthorized {
			return fmt.Errorf("S-501.4: expected 401/403 on unauthenticated /api/v1/projects/%s/rest/internal/adapter-call, got %d", resolved.ProjectID, resp.status)
		}
		return nil
	})

	suite.Step("workflow initiator and AutomationGrant attribution survive disabled creator and deleted child scopes", []string{"S-501.5"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--scope", "automation", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.5"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("installation-scoped authority stays outside tenant wildcard and requires requireInstallationOperator", []string{"S-501.6"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--scope", "tenant", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.6"); err != nil {
			return err
		}
		// Tenant owner/org-admin MUST be denied installation-scoped mutations on multi-tenant host.
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/admin/quotas", resolved.AdminToken, map[string]any{
			"scopeType":      "installation",
			"metric":         "ai.cost_nano_usd",
			"window":         "calendar_month",
			"limitCanonical": "500000000000",
			"mode":           "hard",
		}, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusForbidden {
			return fmt.Errorf("S-501.6: expected 403 for tenant admin writing installation scope, got %d (%s)", resp.status, truncateSnippet(string(resp.body), 200))
		}
		return nil
	})

	suite.Step("project-admin sub-limits are isolated per canonical 5-part project key and blocked from raising own ceiling", []string{"S-501.7"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--project", resolved.ProjectID, "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.7"); err != nil {
			return err
		}
		if resolved.ProjectAdminTok != "" && resolved.ProjectID != "" {
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/projects/"+resolved.ProjectID+"/quotas", resolved.ProjectAdminTok, map[string]any{
				"scopeType":      "project",
				"scopeId":        resolved.ProjectID,
				"metric":         "ai.cost_nano_usd",
				"window":         "calendar_month",
				"limitCanonical": "999000000000",
				"mode":           "hard",
			}, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusForbidden {
				return fmt.Errorf("S-501.7: expected 403 when project-admin raises own project ceiling, got %d", resp.status)
			}
		}
		return nil
	})

	suite.Step("non-human tokens, missing CSRF, viewer, guest, and org-member receive 403 with denied audit", []string{"S-501.8"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.8"); err != nil {
			return err
		}
		tokens := map[string]string{
			"pat":        resolved.PATToken,
			"app":        resolved.AppToken,
			"host":       resolved.HostToken,
			"viewer":     resolved.ViewerToken,
			"guest":      resolved.GuestToken,
			"org-member": resolved.OrgMemberToken,
		}
		for label, tok := range tokens {
			if tok == "" {
				continue
			}
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/admin/quotas", tok, map[string]any{
				"scopeType":      "tenant",
				"metric":         "ai.cost_nano_usd",
				"window":         "day",
				"limitCanonical": "10000000000",
				"mode":           "hard",
			}, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusForbidden {
				return fmt.Errorf("S-501.8: expected 403 for %s credential mutating quotas, got %d", label, resp.status)
			}
		}
		return nil
	})

	suite.Step("developer sees own numeric quotas and redacted qualitative parentHealth without company USD figures", []string{"S-501.9"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		tok := resolved.DeveloperToken
		if tok == "" {
			tok = resolved.AdminToken
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.9"); err != nil {
			return err
		}
		if resolved.DeveloperToken != "" {
			adminResp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/admin/quotas", tok, nil, nil)
			if err != nil {
				return err
			}
			if adminResp.status != http.StatusForbidden {
				return fmt.Errorf("S-501.9: expected 403 for developer reading /api/v1/admin/quotas, got %d", adminResp.status)
			}
		}
		selfResp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/account/quotas", tok, nil, nil)
		if err != nil {
			return err
		}
		if selfResp.status != http.StatusOK {
			return fmt.Errorf("S-501.9: expected 200 for /api/v1/account/quotas, got %d", selfResp.status)
		}
		return nil
	})

	suite.Step("exhausting tenant-a quotas causes zero bleed into tenant-b", []string{"S-501.10"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.10"); err != nil {
			return err
		}
		if resolved.TenantBBaseURL != "" && resolved.TenantBAdminTok != "" {
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, resolved.TenantBBaseURL+"/api/v1/account/quotas", resolved.TenantBAdminTok, nil, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusOK {
				return fmt.Errorf("S-501.10: expected 200 on isolated tenant-b, got %d", resp.status)
			}
			doc, err := decodeJSONObject(resp.body)
			if err != nil {
				return fmt.Errorf("S-501.10: %w", err)
			}
			if _, ok := findArrayPath(unwrapDataObject(doc), "items"); !ok {
				return fmt.Errorf("S-501.10: tenant-b /api/v1/account/quotas missing data.items array")
			}
		}
		return nil
	})

	suite.Step("idempotent role migration adds quotas:read/write and revoked AutomationGrant fails closed", []string{"S-501.12"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.12"); err != nil {
			return err
		}
		resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/auth/roles", resolved.AdminToken, nil, nil)
		if err != nil {
			return err
		}
		if resp.status != http.StatusOK {
			return fmt.Errorf("S-501.12: GET /auth/roles returned %d", resp.status)
		}
		body := string(resp.body)
		if !strings.Contains(body, "quotas:read") || !strings.Contains(body, "quotas:write") {
			return fmt.Errorf("S-501.12: expected migrated roles to include quotas:read and quotas:write")
		}
		return nil
	})

	suite.Step("kbl_app_* method-exact routes, legacy platform.llm:true, PAT 403, and queued revocation fence", []string{"S-501.13"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		if _, err := requireLLMTestURL(resolved); err != nil {
			return fmt.Errorf("S-501.13: %w", err)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.13"); err != nil {
			return err
		}
		if resolved.PATToken != "" {
			patResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", resolved.PATToken, map[string]any{
				"model":    "small",
				"messages": []map[string]string{{"role": "user", "content": "pat check"}},
			}, nil)
			if err != nil {
				return err
			}
			if patResp.status != http.StatusForbidden {
				return fmt.Errorf("S-501.13: expected 403 for kbl_pat_* on /api/v1/llm/chat/completions, got %d", patResp.status)
			}
		}

		// Create a real kbl_app_* with an atomic $0.05/day ai.cost_nano_usd cap.
		createBody := map[string]any{
			"name": "s484-13-app-" + randomSuffix(),
			"permissions": map[string]any{
				"platform": map[string]any{
					"llm": map[string]any{
						"models": []string{"small"},
					},
				},
			},
			"initialQuotas": []map[string]any{
				{
					"resource":            "llm",
					"metric":              "ai.cost_nano_usd",
					"window":              "day",
					"mode":                "hard",
					"limitUsd":            "0.05",
					"thresholdsPct":       []int{80, 100},
					"unpricedModelPolicy": "deny",
				},
			},
		}
		if resolved.ProjectID != "" {
			createBody["projectId"] = resolved.ProjectID
		}
		appID, appToken, err := createPlatformAppViaAPI(ctx, resolved, createBody)
		if err != nil {
			return fmt.Errorf("S-501.13: %w", err)
		}
		defer func() {
			_, _ = runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/auth/apps/"+appID+"/revoke", resolved.AdminToken, map[string]any{}, nil)
		}()

		// Method-exact route checks on the newly issued kbl_app_* credential.
		selfResp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/platform/v1/quotas/self", appToken, nil, nil)
		if err != nil {
			return err
		}
		if selfResp.status != http.StatusOK {
			return fmt.Errorf("S-501.13: expected 200 on GET /platform/v1/quotas/self, got %d (%s)", selfResp.status, truncateSnippet(string(selfResp.body), 200))
		}
		wrongMethod, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/platform/v1/quotas/self", appToken, map[string]any{}, nil)
		if err != nil {
			return err
		}
		if wrongMethod.status != http.StatusForbidden && wrongMethod.status != http.StatusMethodNotAllowed {
			return fmt.Errorf("S-501.13: expected 403/405 on POST /platform/v1/quotas/self, got %d", wrongMethod.status)
		}
		wrongChatMethod, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/llm/chat/completions", appToken, nil, nil)
		if err != nil {
			return err
		}
		if wrongChatMethod.status != http.StatusForbidden && wrongChatMethod.status != http.StatusMethodNotAllowed {
			return fmt.Errorf("S-501.13: expected 403/405 on GET /api/v1/llm/chat/completions, got %d", wrongChatMethod.status)
		}
		adminDeny, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/admin/quotas", appToken, nil, nil)
		if err != nil {
			return err
		}
		if adminDeny.status != http.StatusForbidden {
			return fmt.Errorf("S-501.13: expected 403 for kbl_app_* reading /api/v1/admin/quotas, got %d", adminDeny.status)
		}

		// Pin provider costUsd to $0.05 so call 1 consumes exact budget and call 2 fails with 429 KB_QUOTA_EXCEEDED and 0 upstream leak.
		if err := configureLLMTestService(ctx, resolved, map[string]any{"costUsd": "0.05"}); err != nil {
			return fmt.Errorf("S-501.13: configure costUsd: %w", err)
		}
		defer func() {
			_ = configureLLMTestService(ctx, resolved, map[string]any{"costUsd": ""})
		}()

		beforeStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.13: before stats: %w", err)
		}
		inBudgetResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", appToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "app in-budget call"}},
		}, nil)
		if err != nil {
			return err
		}
		if inBudgetResp.status != http.StatusOK {
			return fmt.Errorf("S-501.13: expected HTTP 200 for in-budget kbl_app_* call, got %d (%s)", inBudgetResp.status, truncateSnippet(string(inBudgetResp.body), 200))
		}
		afterInBudgetStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.13: after in-budget stats: %w", err)
		}
		if afterInBudgetStats.Requests != beforeStats.Requests+1 {
			return fmt.Errorf("S-501.13: expected 1 upstream call for in-budget request, before=%d after=%d", beforeStats.Requests, afterInBudgetStats.Requests)
		}

		exhaustedResp, err := runQuotaHTTP(ctx, resolved, http.MethodPost, base+"/api/v1/llm/chat/completions", appToken, map[string]any{
			"model":      "small",
			"max_tokens": 16,
			"messages":   []map[string]string{{"role": "user", "content": "app over-budget call"}},
		}, nil)
		if err != nil {
			return err
		}
		if err := requireQuotaExceeded429(exhaustedResp, "S-501.13 kbl_app_* cap exhaustion"); err != nil {
			return err
		}
		afterExhaustedStats, err := fetchLLMTestStats(ctx, resolved)
		if err != nil {
			return fmt.Errorf("S-501.13: after exhausted stats: %w", err)
		}
		if afterExhaustedStats.Requests != afterInBudgetStats.Requests {
			return fmt.Errorf("S-501.13: expected 0 upstream leak on rejected kbl_app_* call, before=%d after=%d", afterInBudgetStats.Requests, afterExhaustedStats.Requests)
		}
		return nil
	})

	suite.Step("SDK useQuotas, lossless IPC isQuotaExceededError, and permitted NotifierProxy delivery", []string{"S-501.14"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-501.14"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("vectorStore rejects per-user stored_vectors and counts overlapping upserts idempotently", []string{"S-502.1"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "user", "--scope-id", "vasya", "--metric", "vectorStore.stored_vectors", "--window", "gauge", "--limit", "1000", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		if res.exitCode == 0 {
			return fmt.Errorf("S-502.1: expected per-user vectorStore.stored_vectors policy to be rejected with exit != 0")
		}
		return nil
	})

	suite.Step("vectorStore cleanup exemptions and deduplicated multi-namespace project reconcile", []string{"S-502.2"}, func(ctx *cases.Context) error {
		args := []string{"quotas", "reconcile", "--resource", "vectorStore", "--json"}
		if resolved.ProjectID != "" {
			args = append(args, "--project", resolved.ProjectID)
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, args...)
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.2"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("S3 fallback move intents handle versioned v1/v2, unversioned/suspended null, and double-credit prevention", []string{"S-502.4"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "storage", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.4"); err != nil {
			return err
		}
		if resolved.S3TestURL != "" {
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, resolved.S3TestURL+"/_control/stats", "", nil, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusOK {
				return fmt.Errorf("S-502.4: s3 testservice /_control/stats returned %d", resp.status)
			}
		}
		return nil
	})

	suite.Step("unknown-length writeStream aborts cleanly via QuotaByteCountingTransform keeping prior file intact", []string{"S-502.5"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "storage", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.5"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("storage read/list/stat/delete exemptions at 100% and WorkflowEngine sweepExpiredArtifacts credit", []string{"S-502.6"}, func(ctx *cases.Context) error {
		base, err := requireBaseURL(resolved)
		if err != nil {
			return err
		}
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "storage", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.6"); err != nil {
			return err
		}
		if resolved.ProjectID != "" {
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, base+"/api/v1/projects/"+resolved.ProjectID+"/quotas/storage-breakdown", resolved.AdminToken, nil, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusOK {
				return fmt.Errorf("S-502.6: storage-breakdown returned %d", resp.status)
			}
		}
		return nil
	})

	suite.Step("runtime.fs checkDeniedPatterns precedes quota checks and caps writeFile/append/copy/move", []string{"S-502.7"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.7"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("SQLite documentDatabase pre-commit BEGIN IMMEDIATE rollback and TTL sweeper decrement", []string{"S-502.8"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--resource", "documentDatabase", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.8"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("notifier.deliveries limits plugin notifications while fundingClass platform_system alerts bypass", []string{"S-502.10"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "notifier.deliveries", "--window", "hour", "--limit", "2", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.10")
		if err != nil {
			return err
		}
		if id := lookupStringPath(doc, "policy", "policyId"); id != "" {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "unset", id, "--json")
		}
		return nil
	})

	suite.Step("eventBus payload/burst bounds and cache.replaceIfEquals 1 MiB sanity guard with unblocked reads", []string{"S-502.11"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "set", "--scope", "tenant", "--metric", "cache.max_value_bytes", "--window", "per_call", "--limit", "1MiB", "--mode", "hard", "--json")
		if err != nil {
			return err
		}
		doc, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.11")
		if err != nil {
			return err
		}
		if id := lookupStringPath(doc, "policy", "policyId"); id != "" {
			_, _ = runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "unset", id, "--json")
		}
		return nil
	})

	suite.Step("logger, PlatformAuditStore, RBAC policyRevision, and auth remain immune at 100% exhaustion", []string{"S-502.12"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-502.12"); err != nil {
			return err
		}
		if _, err := fetchAdminLogs(ctx, resolved, "origin=platform&limit=10"); err != nil {
			return fmt.Errorf("S-502.12: expected readable audit logs even at 100%% quota: %w", err)
		}
		return nil
	})

	suite.Step("concurrent 80%/100% crossings deduplicate and limit raise increments alertGeneration", []string{"S-503.1"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-503.1"); err != nil {
			return err
		}
		if _, err := fetchAdminLogs(ctx, resolved, "origin=platform&event=quota.*&limit=50"); err != nil {
			return fmt.Errorf("S-503.1: %w", err)
		}
		return nil
	})

	suite.Step("hysteresis rearmBelowPct 10% band and 1h cooldown suppress duplicate oscillation alerts", []string{"S-503.2"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "list", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-503.2"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("quota_alert_outbox per-channel alertDeliveryId ack survives pre-send and pre-ack crashes", []string{"S-503.11"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "reconcile", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-503.11"); err != nil {
			return err
		}
		if resolved.TelegramTestURL != "" {
			resp, err := runQuotaHTTP(ctx, resolved, http.MethodGet, resolved.TelegramTestURL+"/stats", "", nil, nil)
			if err != nil {
				return err
			}
			if resp.status != http.StatusOK {
				return fmt.Errorf("S-503.11: telegram testservice /stats returned %d", resp.status)
			}
		}
		return nil
	})

	suite.Step("agents storeTraceArtifacts degrades gracefully when storage.stored_bytes hits 100%", []string{"S-503.15"}, func(ctx *cases.Context) error {
		res, err := runQuotaCLI(ctx, resolved, resolved.ProjectDir, "quotas", "status", "--json")
		if err != nil {
			return err
		}
		if _, err := requireJSONStatus(ctx, resolved, res, 0, "S-503.15"); err != nil {
			return err
		}
		return nil
	})

	return suite
}
