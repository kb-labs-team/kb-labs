package quotas

import (
	"testing"
)

func TestQuotasSuitesMetadataAndCounts(t *testing.T) {
	fin := NewFinancialAndFaultSuite(Config{})
	sec := NewSecuredHierarchyAndSurfacesSuite(Config{})

	if fin.Name != "quotas-financial-and-fault" {
		t.Fatalf("unexpected financial suite name: %q", fin.Name)
	}
	if sec.Name != "quotas-secured-hierarchy-and-surfaces" {
		t.Fatalf("unexpected secured suite name: %q", sec.Name)
	}
	if err := fin.Validate(); err != nil {
		t.Fatalf("financial suite Validate() failed: %v", err)
	}
	if err := sec.Validate(); err != nil {
		t.Fatalf("secured suite Validate() failed: %v", err)
	}

	seen := make(map[string]string)
	finClaims := 0
	for _, st := range fin.Steps() {
		for _, id := range st.ClaimIDs {
			if prev, dup := seen[id]; dup {
				t.Fatalf("duplicate claim %q across %s and %s", id, prev, fin.Name)
			}
			seen[id] = fin.Name
			finClaims++
		}
	}
	secClaims := 0
	for _, st := range sec.Steps() {
		for _, id := range st.ClaimIDs {
			if prev, dup := seen[id]; dup {
				t.Fatalf("duplicate claim %q across %s and %s", id, prev, sec.Name)
			}
			seen[id] = sec.Name
			secClaims++
		}
	}

	if finClaims != 21 {
		t.Fatalf("financial suite claim count = %d, want 21", finClaims)
	}
	if secClaims != 27 {
		t.Fatalf("secured suite claim count = %d, want 27", secClaims)
	}
}

func TestQuotasHelpers(t *testing.T) {
	cfg := normalizeConfig(Config{
		Env: map[string]string{
			"GATEWAY_URL": "http://127.0.0.1:5050/",
		},
	})
	if cfg.BaseURL != "http://127.0.0.1:5050" {
		t.Fatalf("expected trailing slash trimmed on BaseURL, got %q", cfg.BaseURL)
	}
	if cfg.CLIBin != "kb" {
		t.Fatalf("expected default CLIBin kb, got %q", cfg.CLIBin)
	}

	v, err := lookupBigIntString("9007199254740993")
	if err != nil {
		t.Fatalf("lookupBigIntString failed: %v", err)
	}
	if v.String() != "9007199254740993" {
		t.Fatalf("bigint mismatch: got %s", v.String())
	}

	code := errorCodeFromBody([]byte(`{"ok":false,"error":{"code":"KB_QUOTA_EXCEEDED"}}`))
	if code != "KB_QUOTA_EXCEEDED" {
		t.Fatalf("errorCodeFromBody mismatch: got %q", code)
	}

	envCode := errorCodeFromBody([]byte(`{"kbErrorEnvelope":{"code":"KB_QUOTA_UNPRICED_MODEL"}}`))
	if envCode != "KB_QUOTA_UNPRICED_MODEL" {
		t.Fatalf("errorCodeFromBody kbErrorEnvelope mismatch: got %q", envCode)
	}

	wrapped := unwrapDataObject(map[string]any{"ok": true, "data": map[string]any{"policyRevision": float64(3)}})
	if lookupStringPath(wrapped, "policyRevision") != "3" {
		t.Fatalf("unwrapDataObject mismatch: got %v", wrapped)
	}

	if !hasSweepArrays(map[string]any{
		"ok": true,
		"data": map[string]any{
			"expiredUnstarted":             []any{},
			"movedToPendingReconciliation": []any{},
			"finalizedConservativeCeiling": []any{},
		},
	}) {
		t.Fatalf("expected hasSweepArrays to accept valid reconcile envelope")
	}
	if hasSweepArrays(map[string]any{"ok": true, "data": map[string]any{}}) {
		t.Fatalf("expected hasSweepArrays to reject empty reconcile envelope")
	}

	balOK := map[string]any{
		"settledNano":        "7000000000",
		"heldNano":           "3000000000",
		"availableNano":      "0",
		"effectiveLimitNano": "10000000000",
	}
	if _, _, _, err := checkBalanceConservation(balOK, nil); err != nil {
		t.Fatalf("expected conserved balance to pass, got %v", err)
	}
	balOverdraft := map[string]any{
		"settledNano":        "7000000001",
		"heldNano":           "3000000000",
		"availableNano":      "0",
		"effectiveLimitNano": "10000000000",
	}
	if _, _, _, err := checkBalanceConservation(balOverdraft, nil); err == nil {
		t.Fatalf("expected overdraft balance to fail conservation check")
	}

	if err := requireQuotaExceeded429(quotaHTTPResult{
		status: 429,
		body:   []byte(`{"error":{"code":"KB_QUOTA_EXCEEDED"}}`),
	}, "test"); err != nil {
		t.Fatalf("expected valid 429 KB_QUOTA_EXCEEDED to pass: %v", err)
	}
	if err := requireQuotaExceeded429(quotaHTTPResult{status: 200, body: []byte(`{}`)}, "test"); err == nil {
		t.Fatalf("expected HTTP 200 to fail requireQuotaExceeded429")
	}
	if err := requireQuotaExceeded429(quotaHTTPResult{
		status: 429,
		body:   []byte(`{"error":{"code":"KB_QUOTA_UNPRICED_MODEL"}}`),
	}, "test"); err == nil {
		t.Fatalf("expected non-KB_QUOTA_EXCEEDED 429 to fail requireQuotaExceeded429")
	}

	logs := []any{
		map[string]any{"event": "quota.exhausted"},
		map[string]any{"action": "quota.exhausted"},
		map[string]any{"event": "quota.threshold_crossed"},
	}
	if got := countMatchingLogEvents(logs, "quota.exhausted"); got != 2 {
		t.Fatalf("countMatchingLogEvents(quota.exhausted) = %d, want 2", got)
	}
}
