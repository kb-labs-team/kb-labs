package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeTestJWT(t *testing.T, exp int64) string {
	t.Helper()
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"JWT"}`))
	payloadBytes, err := json.Marshal(map[string]any{"sub": "u1", "exp": exp})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	sig := base64.RawURLEncoding.EncodeToString([]byte("test-signature-value"))
	return hdr + "." + payload + "." + sig
}

func TestParseJWTExpiry(t *testing.T) {
	want := time.Unix(1893456000, 0).UTC()
	tok := makeTestJWT(t, want.Unix())

	got, ok, err := ParseJWTExpiry(tok)
	if err != nil || !ok {
		t.Fatalf("ParseJWTExpiry: got (%v, %v, %v), want ok", got, ok, err)
	}
	if !got.Equal(want) {
		t.Errorf("exp=%v, want %v", got, want)
	}

	// Non-JWT opaque token returns ok=false, err=nil.
	if _, ok, err := ParseJWTExpiry("opaque-token-value"); err != nil || ok {
		t.Errorf("opaque token: got ok=%v err=%v, want false, nil", ok, err)
	}

	// Malformed 3-part JWT fails without leaking the token.
	badTok := "bad.!!!notbase64!!!.super-secret-jwt-tail"
	_, _, err = ParseJWTExpiry(badTok)
	if err == nil {
		t.Fatal("expected error for malformed JWT")
	}
	if strings.Contains(err.Error(), "super-secret-jwt-tail") {
		t.Errorf("error leaked raw token: %v", err)
	}
}

func TestManagerCachingAndProactiveRefresh(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	var loginCalls, refreshCalls atomic.Int32
	initialToken := makeTestJWT(t, now.Add(5*time.Minute).Unix())
	refreshedToken := makeTestJWT(t, now.Add(15*time.Minute).Unix())

	mgr := NewManager(Config{
		RefreshSkew: 60 * time.Second,
		Now:         func() time.Time { return now },
		Login: func(_ context.Context, role Role, mode Mode) (*Session, error) {
			loginCalls.Add(1)
			return &Session{Role: role, Mode: mode, AccessToken: initialToken}, nil
		},
		Refresh: func(_ context.Context, cur *Session) (*Session, error) {
			refreshCalls.Add(1)
			return &Session{Role: cur.Role, Mode: cur.Mode, AccessToken: refreshedToken}, nil
		},
	})

	s1, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil {
		t.Fatalf("first Session: %v", err)
	}
	if s1.EffectiveToken() != initialToken {
		t.Fatalf("unexpected initial token")
	}

	// Still well before skew -> cache hit.
	now = now.Add(3 * time.Minute)
	s2, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil {
		t.Fatalf("second Session: %v", err)
	}
	if s2.EffectiveToken() != initialToken {
		t.Fatalf("expected cached token before skew")
	}
	if loginCalls.Load() != 1 || refreshCalls.Load() != 0 {
		t.Fatalf("unexpected counts: login=%d refresh=%d", loginCalls.Load(), refreshCalls.Load())
	}

	// Within 60s skew -> proactive refresh.
	now = now.Add(90 * time.Second)
	s3, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err != nil {
		t.Fatalf("refreshed Session: %v", err)
	}
	if s3.EffectiveToken() != refreshedToken {
		t.Fatalf("expected refreshed token inside skew window")
	}
	if refreshCalls.Load() != 1 {
		t.Fatalf("expected 1 refresh call, got %d", refreshCalls.Load())
	}
}

func TestManagerExpiredRevokedAndAnonymous(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	var loginCalls, refreshCalls atomic.Int32
	expiredTok := makeTestJWT(t, now.Add(-10*time.Minute).Unix())

	mgr := NewManager(Config{
		Now: func() time.Time { return now },
		Login: func(_ context.Context, role Role, mode Mode) (*Session, error) {
			loginCalls.Add(1)
			return &Session{Role: role, Mode: mode, Token: expiredTok}, nil
		},
		Refresh: func(_ context.Context, _ *Session) (*Session, error) {
			refreshCalls.Add(1)
			return nil, errors.New("should not refresh")
		},
	})

	// Anonymous requires no login.
	anon, err := mgr.Session(context.Background(), RoleAnonymous, ModeBearer)
	if err != nil || anon.Role != RoleAnonymous {
		t.Fatalf("anonymous session failed: %v %v", anon, err)
	}
	if loginCalls.Load() != 0 {
		t.Fatalf("anonymous must not invoke login")
	}

	// Expired and revoked must never auto-refresh.
	for _, mode := range []Mode{ModeExpired, ModeRevoked} {
		if _, err := mgr.Session(context.Background(), RoleMember, mode); err != nil {
			t.Fatalf("session %s: %v", mode, err)
		}
		if _, err := mgr.Session(context.Background(), RoleMember, mode); err != nil {
			t.Fatalf("cached session %s: %v", mode, err)
		}
	}
	if refreshCalls.Load() != 0 {
		t.Fatalf("expected 0 refresh calls for expired/revoked, got %d", refreshCalls.Load())
	}
	if loginCalls.Load() != 2 {
		t.Fatalf("expected 2 login calls (one per mode), got %d", loginCalls.Load())
	}
}

func TestManagerConcurrentSingleflight(t *testing.T) {
	var loginCalls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})

	mgr := NewManager(Config{
		Login: func(_ context.Context, role Role, mode Mode) (*Session, error) {
			if loginCalls.Add(1) == 1 {
				close(started)
				<-release
			}
			return &Session{Role: role, Mode: mode, Token: "shared-token-12345"}, nil
		},
	})

	const callers = 4
	var wg sync.WaitGroup
	errs := make(chan error, callers)
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s, err := mgr.Session(context.Background(), RoleViewer, ModeSavedCLI)
			if err != nil {
				errs <- err
				return
			}
			if s.EffectiveToken() != "shared-token-12345" {
				errs <- fmt.Errorf("unexpected token")
			}
		}()
	}

	<-started
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent Session error: %v", err)
	}
	if loginCalls.Load() != 1 {
		t.Errorf("expected singleflight 1 login call, got %d", loginCalls.Load())
	}
}

func TestApplyHTTPAndEnvAndPlaywrightExport(t *testing.T) {
	bearer := &Session{
		Role:        RoleAdmin,
		Mode:        ModeBearer,
		AccessToken: "secret-bearer-token-99999",
		ExpiresAt:   time.Unix(1893456000, 0).UTC(),
	}
	req, _ := http.NewRequest(http.MethodGet, "https://example.com/api", nil)
	bearer.ApplyHTTP(req)
	if got := req.Header.Get("Authorization"); got != "Bearer secret-bearer-token-99999" {
		t.Errorf("Authorization=%q", got)
	}
	env := bearer.EnvForCLI()
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "KB_AUTH_ROLE=admin") || !strings.Contains(joined, "KB_AUTH_TOKEN=secret-bearer-token-99999") {
		t.Errorf("unexpected EnvForCLI: %v", env)
	}

	// Ensure String()/GoString() redact secrets.
	for _, formatted := range []string{bearer.String(), fmt.Sprintf("%#v", bearer)} {
		if strings.Contains(formatted, "secret-bearer-token-99999") {
			t.Errorf("formatted session leaked token: %s", formatted)
		}
	}

	cookieSess := &Session{
		Role:        RoleMember,
		Mode:        ModeCookie,
		CookieName:  "kb_sid",
		CookieValue: "cookie-secret-value-88888",
		LocalStorage: map[string]string{
			"theme": "dark",
		},
		ExpiresAt: time.Unix(1893456000, 0).UTC(),
	}
	creq, _ := http.NewRequest(http.MethodGet, "https://studio.example.com", nil)
	cookieSess.ApplyHTTP(creq)
	ck, err := creq.Cookie("kb_sid")
	if err != nil || ck.Value != "cookie-secret-value-88888" {
		t.Fatalf("cookie missing or wrong: %v %v", ck, err)
	}

	raw, err := cookieSess.ExportPlaywrightStorageState("https://studio.example.com")
	if err != nil {
		t.Fatalf("ExportPlaywrightStorageState: %v", err)
	}
	var parsed pwStorageState
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal storageState: %v", err)
	}
	if len(parsed.Cookies) != 1 || parsed.Cookies[0].Domain != "studio.example.com" || !parsed.Cookies[0].Secure {
		t.Errorf("unexpected cookies: %+v", parsed.Cookies)
	}
	if len(parsed.Origins) != 1 || parsed.Origins[0].Origin != "https://studio.example.com" {
		t.Errorf("unexpected origins: %+v", parsed.Origins)
	}
}

func TestErrorRedaction(t *testing.T) {
	rawSecret := "super-secret-password-abc123"
	mgr := NewManager(Config{
		Login: func(_ context.Context, _ Role, _ Mode) (*Session, error) {
			return nil, errors.New("login failed for password=" + rawSecret)
		},
	})
	_, err := mgr.Session(context.Background(), RoleAdmin, ModeBearer)
	if err == nil {
		t.Fatal("expected error")
	}
	if strings.Contains(err.Error(), rawSecret) {
		t.Errorf("error leaked secret: %v", err)
	}

	// Refresh error must redact cached session token too.
	cachedTok := "cached-token-secret-xyz987"
	mgr2 := NewManager(Config{
		Refresh: func(_ context.Context, cur *Session) (*Session, error) {
			return nil, errors.New("upstream rejected " + cur.EffectiveToken())
		},
	})
	_ = mgr2.Put(&Session{
		Role:      RoleAdmin,
		Mode:      ModeBearer,
		Token:     cachedTok,
		ExpiresAt: time.Now().Add(1 * time.Second),
	})
	_, err = mgr2.Session(context.Background(), RoleAdmin, ModeBearer)
	if err == nil {
		t.Fatal("expected refresh error")
	}
	if strings.Contains(err.Error(), cachedTok) {
		t.Errorf("refresh error leaked cached token: %v", err)
	}
}
