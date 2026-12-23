package auth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// Canonical gateway cookie names (matches services/gateway/app/src/auth/user-cookies.ts).
	GatewayCookieAccess  = "kb_access"
	GatewayCookieRefresh = "kb_refresh"
	GatewayCookieCSRF    = "kb_csrf"

	defaultAdminEmail  = "admin@kb-labs.local"
	defaultMemberEmail = "member@kb-labs.local"
	defaultViewerEmail = "viewer@kb-labs.local"

	maxGatewayResponseBytes = 1 << 20 // 1 MiB
)

// GatewayConfig configures a real HTTP GatewayClient for Journey authentication.
// Construction is lazy: no network requests are made and no password environment
// variables are required until a network login is actually performed.
type GatewayConfig struct {
	BaseURL     string
	HTTPClient  *http.Client
	Credentials map[Role]Credentials
	Env         map[string]string
	RefreshSkew time.Duration
	Now         func() time.Time
}

// GatewayClient performs real user/CLI/cookie authentication, token refresh,
// logout revocation, and delegated personal API token management against the
// KB Labs Gateway HTTP API.
type GatewayClient struct {
	baseURL     string
	httpClient  *http.Client
	credentials map[Role]Credentials
	env         map[string]string
	refreshSkew time.Duration
	nowFn       func() time.Time
}

// NewGatewayClient creates a lazy GatewayClient.
func NewGatewayClient(cfg GatewayConfig) *GatewayClient {
	creds := make(map[Role]Credentials, len(cfg.Credentials))
	for k, v := range cfg.Credentials {
		creds[k] = v
	}
	envCopy := make(map[string]string, len(cfg.Env))
	for k, v := range cfg.Env {
		envCopy[k] = v
	}
	client := cfg.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	skew := cfg.RefreshSkew
	if skew <= 0 {
		skew = DefaultRefreshSkew
	}
	return &GatewayClient{
		baseURL:     strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"),
		httpClient:  client,
		credentials: creds,
		env:         envCopy,
		refreshSkew: skew,
		nowFn:       nowFn,
	}
}

// NewManager wraps the GatewayClient in a thread-safe Manager with proactive refresh.
func (c *GatewayClient) NewManager() *Manager {
	return NewManager(Config{
		RefreshSkew: c.refreshSkew,
		Now:         c.nowFn,
		Login:       c.Login,
		Refresh:     c.Refresh,
	})
}

// NewGatewayManager builds a lazy Manager backed by a GatewayClient.
func NewGatewayManager(cfg GatewayConfig) *Manager {
	return NewGatewayClient(cfg).NewManager()
}

// NewGatewayManagerWithClient builds both a lazy Manager and exposes its GatewayClient.
func NewGatewayManagerWithClient(cfg GatewayConfig) (*Manager, *GatewayClient) {
	c := NewGatewayClient(cfg)
	return c.NewManager(), c
}

// Login resolves the role's configured or default env credentials and logs in
// against cfg.BaseURL.
func (c *GatewayClient) Login(ctx context.Context, role Role, mode Mode) (*Session, error) {
	if err := ValidateRole(role); err != nil {
		return nil, err
	}
	if err := ValidateMode(mode); err != nil {
		return nil, err
	}
	if role == RoleAnonymous {
		return &Session{Role: RoleAnonymous, Mode: mode, ObtainedAt: c.nowFn().UTC()}, nil
	}
	if mode == ModeExpired {
		return c.syntheticExpiredSession(role), nil
	}
	creds, passEnv, err := c.resolveCredentials(role)
	if err != nil {
		return nil, err
	}
	if creds.Password == "" {
		return nil, fmt.Errorf("missing password for auth role %q (set %s or configure GatewayConfig.Credentials)", role, passEnv)
	}
	return c.LoginWithCredentials(ctx, c.baseURL, creds, role, mode)
}

// LoginWithCredentials authenticates against origin using explicit credentials.
func (c *GatewayClient) LoginWithCredentials(ctx context.Context, origin string, creds Credentials, role Role, mode Mode) (*Session, error) {
	if err := ValidateRole(role); err != nil {
		return nil, err
	}
	if err := ValidateMode(mode); err != nil {
		return nil, err
	}
	if role == RoleAnonymous {
		return &Session{Role: RoleAnonymous, Mode: mode, ObtainedAt: c.nowFn().UTC()}, nil
	}
	if mode == ModeExpired {
		return c.syntheticExpiredSession(role), nil
	}
	normOrigin, err := normalizeOrigin(origin)
	if err != nil {
		return nil, err
	}
	email := strings.TrimSpace(creds.Username)
	if email == "" {
		email = defaultEmailForRole(role)
	}
	if creds.Password == "" {
		return nil, fmt.Errorf("missing password for auth role %q login", role)
	}

	switch mode {
	case ModeBearer, ModeSavedCLI:
		return c.loginCLI(ctx, normOrigin, email, creds.Password, role, mode)
	case ModeCookie:
		return c.loginCookie(ctx, normOrigin, email, creds.Password, role)
	case ModeRevoked:
		return c.loginRevoked(ctx, normOrigin, email, creds.Password, role)
	default:
		return nil, fmt.Errorf("%w: %q", ErrInvalidMode, mode)
	}
}

func (c *GatewayClient) loginCLI(ctx context.Context, origin, email, password string, role Role, mode Mode) (*Session, error) {
	payload := map[string]string{
		"email":    email,
		"password": password,
	}
	status, body, _, err := c.doJSON(ctx, http.MethodPost, origin+"/auth/login/cli", payload, nil)
	if err != nil {
		return nil, fmt.Errorf("gateway CLI login failed: %s", c.redactErr(err, password))
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("gateway CLI login returned HTTP %d: %s", status, c.redactBody(body, password))
	}
	var parsed struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
		ExpiresIn    int64  `json:"expiresIn"`
		TenantID     string `json:"tenantId"`
		Data         struct {
			AccessToken  string `json:"accessToken"`
			RefreshToken string `json:"refreshToken"`
			ExpiresIn    int64  `json:"expiresIn"`
			TenantID     string `json:"tenantId"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode gateway CLI login response: %s", c.redactErr(err, password))
	}
	if parsed.AccessToken == "" && parsed.Data.AccessToken != "" {
		parsed.AccessToken = parsed.Data.AccessToken
		parsed.RefreshToken = parsed.Data.RefreshToken
		parsed.ExpiresIn = parsed.Data.ExpiresIn
		parsed.TenantID = parsed.Data.TenantID
	}
	if parsed.AccessToken == "" {
		return nil, errors.New("gateway CLI login response missing accessToken")
	}

	now := c.nowFn().UTC()
	expiresAt := resolveExpiry(now, parsed.ExpiresIn, parsed.AccessToken)
	meta := map[string]string{
		"origin": origin,
	}
	if parsed.TenantID != "" {
		meta["tenantId"] = parsed.TenantID
	}
	return &Session{
		Role:         role,
		Mode:         mode,
		Token:        parsed.AccessToken,
		AccessToken:  parsed.AccessToken,
		RefreshToken: parsed.RefreshToken,
		ExpiresAt:    expiresAt,
		ObtainedAt:   now,
		Metadata:     meta,
	}, nil
}

func (c *GatewayClient) loginCookie(ctx context.Context, origin, email, password string, role Role) (*Session, error) {
	payload := map[string]string{
		"email":    email,
		"password": password,
	}
	status, body, respCookies, err := c.doJSON(ctx, http.MethodPost, origin+"/auth/login", payload, nil)
	if err != nil {
		return nil, fmt.Errorf("gateway cookie login failed: %s", c.redactErr(err, password))
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("gateway cookie login returned HTTP %d: %s", status, c.redactBody(body, password))
	}

	now := c.nowFn().UTC()
	cookies := convertHTTPCookies(respCookies, now)
	accessVal := findCookieValue(cookies, GatewayCookieAccess)
	csrfVal := findCookieValue(cookies, GatewayCookieCSRF)
	if accessVal == "" {
		return nil, fmt.Errorf("gateway cookie login response missing %s cookie", GatewayCookieAccess)
	}
	meta := map[string]string{
		"origin": origin,
	}
	if csrfVal != "" {
		meta["csrfToken"] = csrfVal
	}
	expiresAt := resolveCookieExpiry(now, cookies, GatewayCookieAccess, accessVal)
	return &Session{
		Role:        role,
		Mode:        ModeCookie,
		CookieName:  GatewayCookieAccess,
		CookieValue: accessVal,
		Cookies:     cookies,
		ExpiresAt:   expiresAt,
		ObtainedAt:  now,
		Metadata:    meta,
	}, nil
}

func (c *GatewayClient) loginRevoked(ctx context.Context, origin, email, password string, role Role) (*Session, error) {
	sess, err := c.loginCLI(ctx, origin, email, password, role, ModeRevoked)
	if err != nil {
		return nil, err
	}
	secrets := append([]string{password}, sess.Secrets()...)

	// Revoke via POST /auth/logout (Bearer) and POST /auth/logout/cli (refreshToken).
	if sess.AccessToken != "" {
		status, body, _, lErr := c.doJSON(ctx, http.MethodPost, origin+"/auth/logout", nil, func(req *http.Request) {
			req.Header.Set("Authorization", "Bearer "+sess.AccessToken)
		})
		if lErr != nil {
			return nil, fmt.Errorf("gateway logout failed while preparing revoked session: %s", c.redactErr(lErr, secrets...))
		}
		if status < 200 || status >= 300 {
			return nil, fmt.Errorf("gateway logout returned HTTP %d: %s", status, c.redactBody(body, secrets...))
		}
	}
	if sess.RefreshToken != "" {
		status, body, _, lErr := c.doJSON(ctx, http.MethodPost, origin+"/auth/logout/cli", map[string]string{
			"refreshToken": sess.RefreshToken,
		}, nil)
		if lErr != nil {
			return nil, fmt.Errorf("gateway CLI logout failed while preparing revoked session: %s", c.redactErr(lErr, secrets...))
		}
		if status < 200 || status >= 300 {
			return nil, fmt.Errorf("gateway CLI logout returned HTTP %d: %s", status, c.redactBody(body, secrets...))
		}
	}
	sess.Mode = ModeRevoked
	return sess, nil
}

// Refresh rotates tokens for an existing bearer/saved-cli or cookie session.
func (c *GatewayClient) Refresh(ctx context.Context, current *Session) (*Session, error) {
	if current == nil {
		return nil, errors.New("cannot refresh nil session")
	}
	if current.Mode == ModeExpired || current.Mode == ModeRevoked {
		return nil, fmt.Errorf("cannot auto-refresh %s session", current.Mode)
	}
	origin := c.sessionOrigin(current)
	if origin == "" {
		return nil, errors.New("gateway origin URL is required for refresh")
	}
	normOrigin, err := normalizeOrigin(origin)
	if err != nil {
		return nil, err
	}

	switch current.Mode {
	case ModeBearer, ModeSavedCLI:
		return c.refreshCLI(ctx, normOrigin, current)
	case ModeCookie:
		return c.refreshCookie(ctx, normOrigin, current)
	default:
		return nil, fmt.Errorf("%w: %q", ErrInvalidMode, current.Mode)
	}
}

func (c *GatewayClient) refreshCLI(ctx context.Context, origin string, current *Session) (*Session, error) {
	if current.RefreshToken == "" {
		return nil, errors.New("cannot refresh CLI session without refreshToken")
	}
	secrets := current.Secrets()
	status, body, _, err := c.doJSON(ctx, http.MethodPost, origin+"/auth/refresh/cli", map[string]string{
		"refreshToken": current.RefreshToken,
	}, nil)
	if err != nil {
		return nil, fmt.Errorf("gateway CLI refresh failed: %s", c.redactErr(err, secrets...))
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("gateway CLI refresh returned HTTP %d: %s", status, c.redactBody(body, secrets...))
	}
	var parsed struct {
		AccessToken  string `json:"accessToken"`
		RefreshToken string `json:"refreshToken"`
		ExpiresIn    int64  `json:"expiresIn"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("decode gateway CLI refresh response: %s", c.redactErr(err, secrets...))
	}
	if parsed.AccessToken == "" {
		return nil, errors.New("gateway CLI refresh response missing accessToken")
	}
	now := c.nowFn().UTC()
	next := current.Clone()
	next.Token = parsed.AccessToken
	next.AccessToken = parsed.AccessToken
	if parsed.RefreshToken != "" {
		next.RefreshToken = parsed.RefreshToken
	}
	next.ExpiresAt = resolveExpiry(now, parsed.ExpiresIn, parsed.AccessToken)
	next.ObtainedAt = now
	if next.Metadata == nil {
		next.Metadata = make(map[string]string, 1)
	}
	next.Metadata["origin"] = origin
	return next, nil
}

func (c *GatewayClient) refreshCookie(ctx context.Context, origin string, current *Session) (*Session, error) {
	refreshVal := findCookieValue(current.Cookies, GatewayCookieRefresh)
	if refreshVal == "" {
		return nil, fmt.Errorf("cannot refresh cookie session without %s cookie", GatewayCookieRefresh)
	}
	secrets := current.Secrets()
	csrfVal := current.csrfToken()
	status, body, respCookies, err := c.doJSON(ctx, http.MethodPost, origin+"/auth/refresh", nil, func(req *http.Request) {
		req.AddCookie(&http.Cookie{Name: GatewayCookieRefresh, Value: refreshVal})
		if csrfVal != "" {
			req.Header.Set("X-CSRF-Token", csrfVal)
		}
	})
	if err != nil {
		return nil, fmt.Errorf("gateway cookie refresh failed: %s", c.redactErr(err, secrets...))
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("gateway cookie refresh returned HTTP %d: %s", status, c.redactBody(body, secrets...))
	}

	now := c.nowFn().UTC()
	rotated := convertHTTPCookies(respCookies, now)
	merged := mergeCookies(current.Cookies, rotated)
	accessVal := findCookieValue(merged, GatewayCookieAccess)
	if accessVal == "" {
		return nil, fmt.Errorf("gateway cookie refresh response missing %s cookie", GatewayCookieAccess)
	}
	next := current.Clone()
	next.Cookies = merged
	next.CookieName = GatewayCookieAccess
	next.CookieValue = accessVal
	next.ExpiresAt = resolveCookieExpiry(now, merged, GatewayCookieAccess, accessVal)
	next.ObtainedAt = now
	if next.Metadata == nil {
		next.Metadata = make(map[string]string, 2)
	}
	next.Metadata["origin"] = origin
	if newCSRF := findCookieValue(rotated, GatewayCookieCSRF); newCSRF != "" {
		next.Metadata["csrfToken"] = newCSRF
	}
	return next, nil
}

// MintAPIToken mints a delegated personal API token using a human user session
// (POST /auth/tokens -> 201 {"token", "tokenRecord": {"id"}}).
func (c *GatewayClient) MintAPIToken(ctx context.Context, humanSess *Session, name string, expiresInDays int) (token string, recordID string, err error) {
	if humanSess == nil {
		return "", "", errors.New("human session is required to mint API token")
	}
	trimmedName := strings.TrimSpace(name)
	if trimmedName == "" {
		return "", "", errors.New("API token name is required")
	}
	origin := c.sessionOrigin(humanSess)
	normOrigin, err := normalizeOrigin(origin)
	if err != nil {
		return "", "", err
	}
	payload := map[string]any{
		"name": trimmedName,
	}
	if expiresInDays > 0 {
		payload["expiresInDays"] = expiresInDays
	}
	secrets := humanSess.Secrets()
	status, body, _, reqErr := c.doJSON(ctx, http.MethodPost, normOrigin+"/auth/tokens", payload, func(req *http.Request) {
		humanSess.ApplyHTTP(req)
	})
	if reqErr != nil {
		return "", "", fmt.Errorf("mint API token failed: %s", c.redactErr(reqErr, secrets...))
	}
	if status != http.StatusCreated {
		return "", "", fmt.Errorf("mint API token returned HTTP %d: %s", status, c.redactBody(body, secrets...))
	}
	var parsed struct {
		Token       string `json:"token"`
		TokenRecord struct {
			ID string `json:"id"`
		} `json:"tokenRecord"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", "", fmt.Errorf("decode mint API token response: %s", c.redactErr(err, secrets...))
	}
	if parsed.Token == "" || parsed.TokenRecord.ID == "" {
		return "", "", errors.New("mint API token response missing token or tokenRecord.id")
	}
	return parsed.Token, parsed.TokenRecord.ID, nil
}

// RevokeAPIToken revokes a personal API token owned by humanSess
// (POST /auth/tokens/<id>/revoke -> 200).
func (c *GatewayClient) RevokeAPIToken(ctx context.Context, humanSess *Session, tokenID string) error {
	if humanSess == nil {
		return errors.New("human session is required to revoke API token")
	}
	trimmedID := strings.TrimSpace(tokenID)
	if trimmedID == "" {
		return errors.New("API token id is required")
	}
	origin := c.sessionOrigin(humanSess)
	normOrigin, err := normalizeOrigin(origin)
	if err != nil {
		return err
	}
	secrets := humanSess.Secrets()
	endpoint := normOrigin + "/auth/tokens/" + url.PathEscape(trimmedID) + "/revoke"
	status, body, _, reqErr := c.doJSON(ctx, http.MethodPost, endpoint, nil, func(req *http.Request) {
		humanSess.ApplyHTTP(req)
	})
	if reqErr != nil {
		return fmt.Errorf("revoke API token failed: %s", c.redactErr(reqErr, secrets...))
	}
	if status != http.StatusOK {
		return fmt.Errorf("revoke API token returned HTTP %d: %s", status, c.redactBody(body, secrets...))
	}
	return nil
}

func (c *GatewayClient) syntheticExpiredSession(role Role) *Session {
	now := c.nowFn().UTC()
	exp := now.Add(-10 * time.Minute)
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	payloadBytes, _ := json.Marshal(map[string]any{
		"sub":  "journey-expired-" + string(role),
		"role": string(role),
		"iat":  exp.Add(-5 * time.Minute).Unix(),
		"exp":  exp.Unix(),
	})
	payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	tok := header + "." + payload + ".expired"
	return &Session{
		Role:        role,
		Mode:        ModeExpired,
		Token:       tok,
		AccessToken: tok,
		ExpiresAt:   exp,
		ObtainedAt:  now,
	}
}

func (c *GatewayClient) resolveCredentials(role Role) (Credentials, string, error) {
	emailEnv, passEnv, defaultEmail := roleEnvVars(role)
	if passEnv == "" {
		return Credentials{}, "", fmt.Errorf("%w: %q", ErrInvalidRole, role)
	}
	creds := c.credentials[role]
	if creds.Username == "" {
		if v, ok := c.lookupEnv(emailEnv); ok && strings.TrimSpace(v) != "" {
			creds.Username = strings.TrimSpace(v)
		} else {
			creds.Username = defaultEmail
		}
	}
	if creds.Password == "" {
		if v, ok := c.lookupEnv(passEnv); ok && v != "" {
			creds.Password = v
		}
	}
	return creds, passEnv, nil
}

func (c *GatewayClient) lookupEnv(key string) (string, bool) {
	if c.env != nil {
		if v, ok := c.env[key]; ok {
			return v, true
		}
	}
	return os.LookupEnv(key)
}

func (c *GatewayClient) sessionOrigin(sess *Session) string {
	if sess != nil && sess.Metadata != nil {
		if o := strings.TrimSpace(sess.Metadata["origin"]); o != "" {
			return o
		}
	}
	return c.baseURL
}

func (c *GatewayClient) doJSON(
	ctx context.Context,
	method string,
	targetURL string,
	payload any,
	decorate func(*http.Request),
) (int, []byte, []*http.Cookie, error) {
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, nil, nil, fmt.Errorf("marshal request body: %w", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if decorate != nil {
		decorate(req)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxGatewayResponseBytes))
	if err != nil {
		return resp.StatusCode, nil, resp.Cookies(), err
	}
	return resp.StatusCode, body, resp.Cookies(), nil
}

func (c *GatewayClient) redactErr(err error, extraSecrets ...string) string {
	if err == nil {
		return ""
	}
	return diag.RedactText(err.Error(), c.env, extraSecrets...)
}

func (c *GatewayClient) redactBody(body []byte, extraSecrets ...string) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return "<empty>"
	}
	if len(trimmed) > 512 {
		trimmed = trimmed[:512] + "..."
	}
	return diag.RedactText(trimmed, c.env, extraSecrets...)
}

func roleEnvVars(role Role) (emailEnv, passEnv, defaultEmail string) {
	switch role {
	case RoleAdmin:
		return "KB_JOURNEY_ADMIN_EMAIL", "KB_JOURNEY_ADMIN_PASSWORD", defaultAdminEmail
	case RoleMember:
		return "KB_JOURNEY_MEMBER_EMAIL", "KB_JOURNEY_MEMBER_PASSWORD", defaultMemberEmail
	case RoleViewer:
		return "KB_JOURNEY_VIEWER_EMAIL", "KB_JOURNEY_VIEWER_PASSWORD", defaultViewerEmail
	default:
		return "", "", ""
	}
}

func defaultEmailForRole(role Role) string {
	_, _, def := roleEnvVars(role)
	return def
}

func normalizeOrigin(raw string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", errors.New("gateway origin URL is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid gateway origin URL %q: %w", raw, err)
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("gateway origin must use http or https with a host, got %q", raw)
	}
	return u.Scheme + "://" + u.Host + strings.TrimRight(u.Path, "/"), nil
}

func resolveExpiry(now time.Time, expiresInSec int64, accessToken string) time.Time {
	if expiresInSec > 0 {
		return now.Add(time.Duration(expiresInSec) * time.Second).UTC()
	}
	if exp, ok, err := ParseJWTExpiry(accessToken); err == nil && ok {
		return exp
	}
	return time.Time{}
}

func resolveCookieExpiry(now time.Time, cookies []Cookie, name, accessToken string) time.Time {
	for _, ck := range cookies {
		if ck.Name == name && ck.Expires > 0 {
			return time.Unix(ck.Expires, 0).UTC()
		}
	}
	if exp, ok, err := ParseJWTExpiry(accessToken); err == nil && ok {
		return exp
	}
	return now.Add(15 * time.Minute).UTC()
}

func convertHTTPCookies(in []*http.Cookie, now time.Time) []Cookie {
	out := make([]Cookie, 0, len(in))
	for _, ck := range in {
		if ck == nil || ck.Name == "" {
			continue
		}
		var expires int64
		if ck.MaxAge > 0 {
			expires = now.Add(time.Duration(ck.MaxAge) * time.Second).Unix()
		} else if !ck.Expires.IsZero() {
			expires = ck.Expires.Unix()
		}
		sameSite := ""
		switch ck.SameSite {
		case http.SameSiteStrictMode:
			sameSite = "Strict"
		case http.SameSiteLaxMode:
			sameSite = "Lax"
		case http.SameSiteNoneMode:
			sameSite = "None"
		}
		out = append(out, Cookie{
			Name:     ck.Name,
			Value:    ck.Value,
			Domain:   ck.Domain,
			Path:     ck.Path,
			Expires:  expires,
			HTTPOnly: ck.HttpOnly,
			Secure:   ck.Secure,
			SameSite: sameSite,
		})
	}
	return out
}

func mergeCookies(existing, updates []Cookie) []Cookie {
	byName := make(map[string]Cookie, len(existing)+len(updates))
	order := make([]string, 0, len(existing)+len(updates))
	add := func(ck Cookie) {
		if ck.Name == "" {
			return
		}
		if _, seen := byName[ck.Name]; !seen {
			order = append(order, ck.Name)
		}
		byName[ck.Name] = ck
	}
	for _, ck := range existing {
		add(ck)
	}
	for _, ck := range updates {
		add(ck)
	}
	out := make([]Cookie, 0, len(order))
	for _, name := range order {
		if ck := byName[name]; ck.Value != "" {
			out = append(out, ck)
		}
	}
	return out
}

func findCookieValue(cookies []Cookie, name string) string {
	for _, ck := range cookies {
		if ck.Name == name && ck.Value != "" {
			return ck.Value
		}
	}
	return ""
}
