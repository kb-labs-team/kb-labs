package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGatewayLazyConstructionWithoutCredentials(t *testing.T) {
	t.Setenv("KB_JOURNEY_ADMIN_PASSWORD", "")
	t.Setenv("KB_JOURNEY_MEMBER_PASSWORD", "")
	t.Setenv("KB_JOURNEY_VIEWER_PASSWORD", "")

	mgr, client := NewGatewayManagerWithClient(GatewayConfig{
		BaseURL: "http://127.0.0.1:1", // unreachable
		Env:     map[string]string{},
	})
	if mgr == nil || client == nil {
		t.Fatalf("expected non-nil manager and client")
	}

	// Anonymous succeeds with zero network calls and no credentials.
	anon, err := mgr.Session(context.Background(), RoleAnonymous, ModeBearer)
	if err != nil {
		t.Fatalf("anonymous session failed: %v", err)
	}
	if anon.Role != RoleAnonymous {
		t.Fatalf("expected RoleAnonymous, got %q", anon.Role)
	}

	// Expired succeeds synthetically even when gateway is unreachable.
	expSess, err := mgr.Session(context.Background(), RoleAdmin, ModeExpired)
	if err != nil {
		t.Fatalf("expired session failed: %v", err)
	}
	if expSess.Mode != ModeExpired {
		t.Fatalf("expected ModeExpired, got %q", expSess.Mode)
	}
	parts := strings.Split(expSess.EffectiveToken(), ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3-part synthetic expired JWT, got %d parts", len(parts))
	}
	expTime, ok, err := ParseJWTExpiry(expSess.EffectiveToken())
	if err != nil || !ok {
		t.Fatalf("ParseJWTExpiry failed: ok=%v err=%v", ok, err)
	}
	if !expTime.Before(time.Now().Add(-5 * time.Minute)) {
		t.Fatalf("expected expired JWT exp in the past, got %v", expTime)
	}
}

func TestGatewayCLILoginAndProactiveRefresh(t *testing.T) {
	var loginCalls, refreshCalls atomic.Int32
	nowMu := sync.Mutex{}
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/auth/login/cli":
			loginCalls.Add(1)
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode login body: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body["email"] != "admin@kb-labs.local" || body["password"] != "super-pw-123" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  "acc-v1",
				"refreshToken": "ref-v1",
				"expiresIn":    300,
				"tenantId":     "tenant-main",
			})
		case "/auth/refresh/cli":
			refreshCalls.Add(1)
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode refresh body: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body["refreshToken"] != "ref-v1" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  "acc-v2",
				"refreshToken": "ref-v2",
				"expiresIn":    600,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	mgr := NewGatewayManager(GatewayConfig{
		BaseURL:     srv.URL,
		RefreshSkew: 60 * time.Second,
		Env: map[string]string{
			"KB_JOURNEY_ADMIN_PASSWORD": "super-pw-123",
		},
		Now: func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		},
	})

	sess1, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil {
		t.Fatalf("first login failed: %v", err)
	}
	if sess1.EffectiveToken() != "acc-v1" || sess1.RefreshToken != "ref-v1" || sess1.Metadata["tenantId"] != "tenant-main" {
		t.Fatalf("unexpected sess1: token=%q refresh=%q meta=%v", sess1.EffectiveToken(), sess1.RefreshToken, sess1.Metadata)
	}
	if loginCalls.Load() != 1 || refreshCalls.Load() != 0 {
		t.Fatalf("unexpected call counts: login=%d refresh=%d", loginCalls.Load(), refreshCalls.Load())
	}

	// Still valid: cached hit.
	sessCached, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil || sessCached.EffectiveToken() != "acc-v1" || loginCalls.Load() != 1 || refreshCalls.Load() != 0 {
		t.Fatalf("expected cached hit, got err=%v token=%q login=%d refresh=%d", err, sessCached.EffectiveToken(), loginCalls.Load(), refreshCalls.Load())
	}

	// Advance into refresh skew window (250s elapsed of 300s TTL; 50s remaining <= 60s skew).
	nowMu.Lock()
	now = now.Add(250 * time.Second)
	nowMu.Unlock()

	sess2, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil {
		t.Fatalf("proactive refresh failed: %v", err)
	}
	if sess2.EffectiveToken() != "acc-v2" || sess2.RefreshToken != "ref-v2" || sess2.Metadata["tenantId"] != "tenant-main" {
		t.Fatalf("unexpected refreshed session: token=%q refresh=%q meta=%v", sess2.EffectiveToken(), sess2.RefreshToken, sess2.Metadata)
	}
	if loginCalls.Load() != 1 || refreshCalls.Load() != 1 {
		t.Fatalf("expected 1 login and 1 refresh, got login=%d refresh=%d", loginCalls.Load(), refreshCalls.Load())
	}
}

func TestGatewayCookieTripleCSRFAndStorageState(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/auth/login":
			http.SetCookie(w, &http.Cookie{
				Name:     GatewayCookieAccess,
				Value:    "cookie-acc-1",
				Path:     "/",
				MaxAge:   300,
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
			})
			http.SetCookie(w, &http.Cookie{
				Name:     GatewayCookieRefresh,
				Value:    "cookie-ref-1",
				Path:     "/api/auth/refresh",
				MaxAge:   3600,
				HttpOnly: true,
				SameSite: http.SameSiteStrictMode,
			})
			http.SetCookie(w, &http.Cookie{
				Name:     GatewayCookieCSRF,
				Value:    "csrf-tok-1",
				Path:     "/",
				MaxAge:   3600,
				HttpOnly: false,
				SameSite: http.SameSiteStrictMode,
			})
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/auth/refresh":
			ref, err := r.Cookie(GatewayCookieRefresh)
			if err != nil || ref.Value != "cookie-ref-1" {
				t.Errorf("expected kb_refresh=cookie-ref-1, got %v err=%v", ref, err)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if r.Header.Get("X-CSRF-Token") != "csrf-tok-1" {
				t.Errorf("expected X-CSRF-Token=csrf-tok-1 on refresh, got %q", r.Header.Get("X-CSRF-Token"))
			}
			http.SetCookie(w, &http.Cookie{Name: GatewayCookieAccess, Value: "cookie-acc-2", Path: "/", MaxAge: 300, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: GatewayCookieRefresh, Value: "cookie-ref-2", Path: "/api/auth/refresh", MaxAge: 3600, HttpOnly: true})
			http.SetCookie(w, &http.Cookie{Name: GatewayCookieCSRF, Value: "csrf-tok-2", Path: "/", MaxAge: 3600})
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	mgr, client := NewGatewayManagerWithClient(GatewayConfig{
		BaseURL: srv.URL,
		Env: map[string]string{
			"KB_JOURNEY_MEMBER_EMAIL":    "member@custom.local",
			"KB_JOURNEY_MEMBER_PASSWORD": "member-pw-xyz",
		},
		Now: func() time.Time { return now },
	})

	sess, err := mgr.Session(context.Background(), RoleMember, ModeCookie)
	if err != nil {
		t.Fatalf("cookie login failed: %v", err)
	}
	if sess.CookieName != GatewayCookieAccess || sess.CookieValue != "cookie-acc-1" {
		t.Fatalf("unexpected primary cookie: %q=%q", sess.CookieName, sess.CookieValue)
	}
	if sess.Metadata["csrfToken"] != "csrf-tok-1" {
		t.Fatalf("expected csrfToken=csrf-tok-1, got %q", sess.Metadata["csrfToken"])
	}
	if len(sess.Cookies) != 3 {
		t.Fatalf("expected 3 cookies, got %d", len(sess.Cookies))
	}

	// GET must attach Cookie and NOT attach X-CSRF-Token.
	getReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/test", nil)
	sess.ApplyHTTP(getReq)
	if getReq.Header.Get("X-CSRF-Token") != "" {
		t.Errorf("GET must not attach X-CSRF-Token, got %q", getReq.Header.Get("X-CSRF-Token"))
	}
	if ck, err := getReq.Cookie(GatewayCookieAccess); err != nil || ck.Value != "cookie-acc-1" {
		t.Errorf("GET missing kb_access cookie: %v err=%v", ck, err)
	}

	// POST must attach Cookie AND X-CSRF-Token.
	postReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/test", nil)
	sess.ApplyHTTP(postReq)
	if postReq.Header.Get("X-CSRF-Token") != "csrf-tok-1" {
		t.Errorf("POST expected X-CSRF-Token=csrf-tok-1, got %q", postReq.Header.Get("X-CSRF-Token"))
	}
	if ck, err := postReq.Cookie(GatewayCookieAccess); err != nil || ck.Value != "cookie-acc-1" {
		t.Errorf("POST missing kb_access cookie: %v err=%v", ck, err)
	}

	// Explicit X-CSRF-Token on POST must not be overwritten.
	customPost, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/test", nil)
	customPost.Header.Set("X-CSRF-Token", "caller-csrf")
	sess.ApplyHTTP(customPost)
	if customPost.Header.Get("X-CSRF-Token") != "caller-csrf" {
		t.Errorf("explicit X-CSRF-Token overwritten: %q", customPost.Header.Get("X-CSRF-Token"))
	}

	// ExportPlaywrightStorageState must include all 3 cookies.
	rawState, err := sess.ExportPlaywrightStorageState(srv.URL)
	if err != nil {
		t.Fatalf("ExportPlaywrightStorageState failed: %v", err)
	}
	var state struct {
		Cookies []struct {
			Name     string `json:"name"`
			Value    string `json:"value"`
			HTTPOnly bool   `json:"httpOnly"`
			SameSite string `json:"sameSite"`
		} `json:"cookies"`
	}
	if err := json.Unmarshal(rawState, &state); err != nil {
		t.Fatalf("unmarshal storageState: %v", err)
	}
	if len(state.Cookies) != 3 {
		t.Fatalf("expected 3 cookies in storageState, got %d: %s", len(state.Cookies), string(rawState))
	}

	// Refresh cookie session rotates triple.
	refreshed, err := client.Refresh(context.Background(), sess)
	if err != nil {
		t.Fatalf("cookie refresh failed: %v", err)
	}
	if refreshed.CookieValue != "cookie-acc-2" || refreshed.Metadata["csrfToken"] != "csrf-tok-2" {
		t.Fatalf("unexpected rotated cookie session: val=%q csrf=%q", refreshed.CookieValue, refreshed.Metadata["csrfToken"])
	}
}

func TestGatewayRevokedSessionAndNoAutoRefresh(t *testing.T) {
	var sawLogout, sawLogoutCLI atomic.Bool
	var loginCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/auth/login/cli":
			loginCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accessToken":  "revoked-acc",
				"refreshToken": "revoked-ref",
				"expiresIn":    -60, // already expired too
			})
		case "/auth/logout":
			if r.Header.Get("Authorization") == "Bearer revoked-acc" {
				sawLogout.Store(true)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/auth/logout/cli":
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["refreshToken"] == "revoked-ref" {
				sawLogoutCLI.Store(true)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	mgr := NewGatewayManager(GatewayConfig{
		BaseURL: srv.URL,
		Env:     map[string]string{"KB_JOURNEY_VIEWER_PASSWORD": "viewer-pw"},
	})

	sess1, err := mgr.Session(context.Background(), RoleViewer, ModeRevoked)
	if err != nil {
		t.Fatalf("ModeRevoked failed: %v", err)
	}
	if !sawLogout.Load() || !sawLogoutCLI.Load() {
		t.Fatalf("expected both /auth/logout and /auth/logout/cli called, got logout=%v logoutCLI=%v", sawLogout.Load(), sawLogoutCLI.Load())
	}
	if sess1.Mode != ModeRevoked || sess1.EffectiveToken() != "revoked-acc" {
		t.Fatalf("unexpected revoked session: mode=%q token=%q", sess1.Mode, sess1.EffectiveToken())
	}

	// Second call must hit cache and NEVER auto-refresh or re-login.
	sess2, err := mgr.Session(context.Background(), RoleViewer, ModeRevoked)
	if err != nil {
		t.Fatalf("second ModeRevoked failed: %v", err)
	}
	if sess2.EffectiveToken() != "revoked-acc" || loginCount.Load() != 1 {
		t.Fatalf("ModeRevoked should stay cached without re-login, got count=%d", loginCount.Load())
	}
}

func TestGatewayMintAndRevokeAPIToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer human-acc" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/auth/tokens":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if body["name"] != "ci-agent" || body["expiresInDays"] != float64(7) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"token": "kbt_secret_agent_token",
				"tokenRecord": map[string]any{
					"id": "tok_rec_123",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/auth/tokens/tok_rec_123/revoke":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client := NewGatewayClient(GatewayConfig{BaseURL: srv.URL})
	human := &Session{
		Role:        RoleAdmin,
		Mode:        ModeBearer,
		AccessToken: "human-acc",
		Token:       "human-acc",
	}

	tok, id, err := client.MintAPIToken(context.Background(), human, "ci-agent", 7)
	if err != nil {
		t.Fatalf("MintAPIToken failed: %v", err)
	}
	if tok != "kbt_secret_agent_token" || id != "tok_rec_123" {
		t.Fatalf("unexpected minted token: tok=%q id=%q", tok, id)
	}
	if err := client.RevokeAPIToken(context.Background(), human, id); err != nil {
		t.Fatalf("RevokeAPIToken failed: %v", err)
	}
}

func TestGatewayErrorRedaction(t *testing.T) {
	const rawPass = "UltraSecretPassw0rd!"
	const rawTok = "raw-leak-token-abc999"

	t.Run("401 login error redacts password", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"bad login for password ` + rawPass + `"}`))
		}))
		defer srv.Close()

		client := NewGatewayClient(GatewayConfig{BaseURL: srv.URL})
		_, err := client.LoginWithCredentials(context.Background(), srv.URL, Credentials{
			Username: "admin@kb-labs.local",
			Password: rawPass,
		}, RoleAdmin, ModeBearer)
		if err == nil {
			t.Fatalf("expected error on 401")
		}
		if strings.Contains(err.Error(), rawPass) {
			t.Fatalf("error leaked raw password: %v", err)
		}
	})

	t.Run("500 refresh error redacts token", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"refresh exploded for ` + rawTok + `"}`))
		}))
		defer srv.Close()

		client := NewGatewayClient(GatewayConfig{BaseURL: srv.URL})
		_, err := client.Refresh(context.Background(), &Session{
			Role:         RoleAdmin,
			Mode:         ModeBearer,
			AccessToken:  "old-acc",
			RefreshToken: rawTok,
		})
		if err == nil {
			t.Fatalf("expected error on 500")
		}
		if strings.Contains(err.Error(), rawTok) {
			t.Fatalf("error leaked raw token: %v", err)
		}
	})
}
