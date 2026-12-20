// Package auth provides declarative session management, JWT expiry parsing,
// proactive refresh, HTTP/CLI auth injection, and Playwright storageState export
// for KB Labs Journey tests.
package auth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

// Role identifies the logical authorization role for a Journey session.
type Role string

const (
	RoleAdmin     Role = "admin"
	RoleMember    Role = "member"
	RoleViewer    Role = "viewer"
	RoleAnonymous Role = "anonymous"
)

// Mode identifies how authentication credentials are presented or simulated.
type Mode string

const (
	ModeSavedCLI Mode = "saved-cli"
	ModeBearer   Mode = "bearer"
	ModeCookie   Mode = "cookie"
	ModeRevoked  Mode = "revoked"
	ModeExpired  Mode = "expired"
)

const (
	// DefaultRefreshSkew triggers proactive token refresh this long before expiry.
	DefaultRefreshSkew = 60 * time.Second

	// DefaultCookieName is used when a cookie session does not specify an explicit name.
	DefaultCookieName = "kb_session"
)

var (
	// ErrInvalidRole indicates an unsupported role value.
	ErrInvalidRole = errors.New("invalid auth role")
	// ErrInvalidMode indicates an unsupported auth mode value.
	ErrInvalidMode = errors.New("invalid auth mode")
	// ErrNoLoginFunc indicates a session was requested without a cache hit or LoginFunc.
	ErrNoLoginFunc = errors.New("auth manager has no LoginFunc configured")
	// ErrNoRefreshFunc indicates a refresh was requested without a RefreshFunc.
	ErrNoRefreshFunc = errors.New("auth manager has no RefreshFunc configured")
)

// ValidateRole validates that role is one of the canonical Journey roles.
func ValidateRole(role Role) error {
	switch role {
	case RoleAdmin, RoleMember, RoleViewer, RoleAnonymous:
		return nil
	default:
		return fmt.Errorf("%w: %q", ErrInvalidRole, role)
	}
}

// ValidateMode validates that mode is one of the canonical Journey auth modes.
func ValidateMode(mode Mode) error {
	switch mode {
	case ModeSavedCLI, ModeBearer, ModeCookie, ModeRevoked, ModeExpired:
		return nil
	default:
		return fmt.Errorf("%w: %q", ErrInvalidMode, mode)
	}
}

// Key identifies a cached session slot.
type Key struct {
	Role Role
	Mode Mode
}

// String implements fmt.Stringer.
func (k Key) String() string {
	return string(k.Role) + ":" + string(k.Mode)
}

// Credentials holds login input with redacted formatting.
type Credentials struct {
	Username string
	Password string
	APIKey   string
	Token    string
}

// String prevents accidental credential leakage in logs and errors.
func (c Credentials) String() string {
	return fmt.Sprintf("Credentials{Username:%q, Password:%s, APIKey:%s, Token:%s}",
		c.Username,
		maskPresent(c.Password),
		maskPresent(c.APIKey),
		maskPresent(c.Token),
	)
}

// GoString prevents accidental credential leakage via %#v formatting.
func (c Credentials) GoString() string { return c.String() }

// Cookie represents a browser/HTTP session cookie.
type Cookie struct {
	Name     string
	Value    string
	Domain   string
	Path     string
	Expires  int64
	HTTPOnly bool
	Secure   bool
	SameSite string
}

// String prevents leaking raw cookie values.
func (c Cookie) String() string {
	return fmt.Sprintf("Cookie{Name:%q, Value:%s, Domain:%q, Path:%q}", c.Name, maskPresent(c.Value), c.Domain, c.Path)
}

// GoString prevents leaking raw cookie values via %#v formatting.
func (c Cookie) GoString() string { return c.String() }

// Session captures an authenticated (or explicitly anonymous/revoked/expired)
// Journey session. Formatting methods always redact sensitive values.
type Session struct {
	Role         Role
	Mode         Mode
	Token        string
	AccessToken  string
	RefreshToken string
	CookieName   string
	CookieValue  string
	Cookies      []Cookie
	LocalStorage map[string]string
	Env          map[string]string
	ExpiresAt    time.Time
	ObtainedAt   time.Time
	Metadata     map[string]string
}

// String prevents accidental leakage of tokens or cookies in logs and errors.
func (s *Session) String() string {
	if s == nil {
		return "Session(<nil>)"
	}
	return fmt.Sprintf(
		"Session{Role:%q, Mode:%q, Token:%s, AccessToken:%s, RefreshToken:%s, CookieName:%q, CookieValue:%s, Cookies:%d, ExpiresAt:%s}",
		s.Role,
		s.Mode,
		maskPresent(s.Token),
		maskPresent(s.AccessToken),
		maskPresent(s.RefreshToken),
		s.CookieName,
		maskPresent(s.CookieValue),
		len(s.Cookies),
		s.EffectiveExpiryString(),
	)
}

// GoString prevents accidental leakage via %#v formatting.
func (s *Session) GoString() string { return s.String() }

// Clone returns a deep copy of the session.
func (s *Session) Clone() *Session {
	if s == nil {
		return nil
	}
	cp := *s
	if len(s.Cookies) > 0 {
		cp.Cookies = make([]Cookie, len(s.Cookies))
		copy(cp.Cookies, s.Cookies)
	}
	if len(s.LocalStorage) > 0 {
		cp.LocalStorage = make(map[string]string, len(s.LocalStorage))
		for k, v := range s.LocalStorage {
			cp.LocalStorage[k] = v
		}
	}
	if len(s.Env) > 0 {
		cp.Env = make(map[string]string, len(s.Env))
		for k, v := range s.Env {
			cp.Env[k] = v
		}
	}
	if len(s.Metadata) > 0 {
		cp.Metadata = make(map[string]string, len(s.Metadata))
		for k, v := range s.Metadata {
			cp.Metadata[k] = v
		}
	}
	return &cp
}

// EffectiveToken returns the primary bearer/access token if set.
func (s *Session) EffectiveToken() string {
	if s == nil {
		return ""
	}
	if s.AccessToken != "" {
		return s.AccessToken
	}
	return s.Token
}

// EffectiveExpiry resolves ExpiresAt, falling back to JWT exp claim parsing
// on AccessToken or Token when ExpiresAt is zero.
func (s *Session) EffectiveExpiry() (time.Time, bool) {
	if s == nil {
		return time.Time{}, false
	}
	if !s.ExpiresAt.IsZero() {
		return s.ExpiresAt.UTC(), true
	}
	tok := s.EffectiveToken()
	if tok == "" {
		return time.Time{}, false
	}
	exp, ok, err := ParseJWTExpiry(tok)
	if err != nil || !ok {
		return time.Time{}, false
	}
	return exp, true
}

// EffectiveExpiryString formats the effective expiry for safe logging.
func (s *Session) EffectiveExpiryString() string {
	exp, ok := s.EffectiveExpiry()
	if !ok {
		return "none"
	}
	return exp.UTC().Format(time.RFC3339)
}

// IsExpiring reports whether the session is expired or within skew of expiry.
func (s *Session) IsExpiring(now time.Time, skew time.Duration) bool {
	if s == nil {
		return true
	}
	if skew < 0 {
		skew = 0
	}
	exp, ok := s.EffectiveExpiry()
	if !ok {
		return false
	}
	return !exp.After(now.Add(skew))
}

// Secrets returns all raw sensitive values held by the session (for redaction
// pipelines and leak assertions). Never log the returned slice directly.
func (s *Session) Secrets() []string {
	if s == nil {
		return nil
	}
	var out []string
	add := func(v string) {
		if v != "" {
			out = append(out, v)
		}
	}
	add(s.Token)
	add(s.AccessToken)
	add(s.RefreshToken)
	add(s.CookieValue)
	for _, c := range s.Cookies {
		add(c.Value)
	}
	for k, v := range s.Env {
		if diag.IsSecretKey(k) {
			add(v)
		}
	}
	return out
}

// ApplyHTTP attaches session authentication credentials to req.
// It is safe to call on nil session/request and never mutates unrelated headers.
func (s *Session) ApplyHTTP(req *http.Request) {
	if s == nil || req == nil || s.Role == RoleAnonymous {
		return
	}
	switch s.Mode {
	case ModeCookie:
		cookies := s.resolvedCookies()
		for _, c := range cookies {
			req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
		if isMutatingHTTPMethod(req.Method) && req.Header.Get("X-CSRF-Token") == "" {
			if csrf := s.csrfToken(); csrf != "" {
				req.Header.Set("X-CSRF-Token", csrf)
			}
		}
	case ModeBearer, ModeSavedCLI, ModeExpired, ModeRevoked:
		if tok := s.EffectiveToken(); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		for _, c := range s.Cookies {
			if c.Name != "" && c.Value != "" {
				req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
			}
		}
	}
}

func (s *Session) resolvedCookies() []Cookie {
	if len(s.Cookies) > 0 {
		out := make([]Cookie, 0, len(s.Cookies))
		for _, c := range s.Cookies {
			if c.Name != "" && c.Value != "" {
				out = append(out, c)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	val := s.CookieValue
	if val == "" {
		val = s.EffectiveToken()
	}
	if val == "" {
		return nil
	}
	name := s.CookieName
	if name == "" {
		name = DefaultCookieName
	}
	return []Cookie{{Name: name, Value: val, Path: "/", HTTPOnly: true}}
}

func (s *Session) csrfToken() string {
	if s == nil {
		return ""
	}
	for _, c := range s.Cookies {
		if c.Name == GatewayCookieCSRF && c.Value != "" {
			return c.Value
		}
	}
	if s.Metadata != nil {
		return s.Metadata["csrfToken"]
	}
	return ""
}

func isMutatingHTTPMethod(method string) bool {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

// EnvForCLI returns a sorted KEY=VALUE environment slice for isolated CLI execution.
func (s *Session) EnvForCLI() []string {
	if s == nil {
		return nil
	}
	m := make(map[string]string, len(s.Env)+4)
	m["KB_AUTH_ROLE"] = string(s.Role)
	m["KB_AUTH_MODE"] = string(s.Mode)
	if s.Role != RoleAnonymous {
		if tok := s.EffectiveToken(); tok != "" {
			m["KB_AUTH_TOKEN"] = tok
		}
		if s.Mode == ModeCookie {
			if cookies := s.resolvedCookies(); len(cookies) > 0 {
				parts := make([]string, 0, len(cookies))
				for _, c := range cookies {
					parts = append(parts, c.Name+"="+c.Value)
				}
				m["KB_AUTH_COOKIE"] = strings.Join(parts, "; ")
			}
		}
	}
	for k, v := range s.Env {
		m[k] = v
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+m[k])
	}
	return out
}

type pwStorageState struct {
	Cookies []pwCookie `json:"cookies"`
	Origins []pwOrigin `json:"origins"`
}

type pwCookie struct {
	Name     string `json:"name"`
	Value    string `json:"value"`
	Domain   string `json:"domain"`
	Path     string `json:"path"`
	Expires  int64  `json:"expires"`
	HTTPOnly bool   `json:"httpOnly"`
	Secure   bool   `json:"secure"`
	SameSite string `json:"sameSite"`
}

type pwOrigin struct {
	Origin       string            `json:"origin"`
	LocalStorage []pwLocalStorageK `json:"localStorage"`
}

type pwLocalStorageK struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ExportPlaywrightStorageState serializes the session into valid Playwright
// storageState JSON for the given origin.
func (s *Session) ExportPlaywrightStorageState(origin string) ([]byte, error) {
	if s == nil {
		return nil, errors.New("cannot export storageState for nil session")
	}
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil {
		return nil, fmt.Errorf("invalid origin URL: %w", err)
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("origin must use http or https with a host, got %q", origin)
	}
	normalizedOrigin := u.Scheme + "://" + u.Host
	host := u.Hostname()
	isHTTPS := u.Scheme == "https"

	state := pwStorageState{
		Cookies: make([]pwCookie, 0),
		Origins: make([]pwOrigin, 0),
	}

	if s.Role != RoleAnonymous {
		var cookies []Cookie
		if s.Mode == ModeCookie || len(s.Cookies) > 0 || s.CookieValue != "" {
			cookies = s.resolvedCookies()
		}
		for _, c := range cookies {
			domain := c.Domain
			if domain == "" {
				domain = host
			}
			path := c.Path
			if path == "" {
				path = "/"
			}
			expires := c.Expires
			if expires == 0 {
				if exp, ok := s.EffectiveExpiry(); ok {
					expires = exp.Unix()
				} else {
					expires = -1
				}
			}
			sameSite := c.SameSite
			if sameSite == "" {
				sameSite = "Lax"
			}
			secure := c.Secure
			if !secure && isHTTPS && c.Domain == "" {
				secure = true
			}
			state.Cookies = append(state.Cookies, pwCookie{
				Name:     c.Name,
				Value:    c.Value,
				Domain:   domain,
				Path:     path,
				Expires:  expires,
				HTTPOnly: c.HTTPOnly,
				Secure:   secure,
				SameSite: sameSite,
			})
		}

		lsMap := make(map[string]string, len(s.LocalStorage)+1)
		for k, v := range s.LocalStorage {
			lsMap[k] = v
		}
		if len(lsMap) == 0 && (s.Mode == ModeBearer || s.Mode == ModeSavedCLI || s.Mode == ModeExpired || s.Mode == ModeRevoked) {
			if tok := s.EffectiveToken(); tok != "" {
				lsMap["kb.auth.token"] = tok
			}
		}
		if len(lsMap) > 0 {
			keys := make([]string, 0, len(lsMap))
			for k := range lsMap {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			items := make([]pwLocalStorageK, 0, len(keys))
			for _, k := range keys {
				items = append(items, pwLocalStorageK{Name: k, Value: lsMap[k]})
			}
			state.Origins = append(state.Origins, pwOrigin{
				Origin:       normalizedOrigin,
				LocalStorage: items,
			})
		}
	}

	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("marshal playwright storageState: %w", err)
	}
	return data, nil
}

// ParseJWTExpiry extracts the `exp` claim from a JWT without verifying its signature.
// It returns (zero, false, nil) when token is not a 3-part JWT or carries no exp claim.
// Error messages never include the raw token.
func ParseJWTExpiry(token string) (time.Time, bool, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false, nil
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return time.Time{}, false, errors.New("decode JWT payload failed")
	}
	var claims struct {
		Exp *json.Number `json:"exp"`
	}
	dec := json.NewDecoder(strings.NewReader(string(payload)))
	dec.UseNumber()
	if err := dec.Decode(&claims); err != nil {
		return time.Time{}, false, errors.New("parse JWT payload JSON failed")
	}
	if claims.Exp == nil {
		return time.Time{}, false, nil
	}
	if i, err := claims.Exp.Int64(); err == nil {
		return time.Unix(i, 0).UTC(), true, nil
	}
	f, err := claims.Exp.Float64()
	if err != nil {
		return time.Time{}, false, errors.New("parse JWT exp claim failed")
	}
	sec := int64(f)
	nsec := int64((f - float64(sec)) * float64(time.Second))
	return time.Unix(sec, nsec).UTC(), true, nil
}

// LoginFunc acquires a fresh session for (role, mode).
type LoginFunc func(ctx context.Context, role Role, mode Mode) (*Session, error)

// RefreshFunc refreshes an existing session before expiry.
type RefreshFunc func(ctx context.Context, current *Session) (*Session, error)

// Config configures a Manager.
type Config struct {
	RefreshSkew time.Duration
	Now         func() time.Time
	Login       LoginFunc
	Refresh     RefreshFunc
}

type inflightCall struct {
	done chan struct{}
	sess *Session
	err  error
}

// Manager caches auth sessions per (Role, Mode) and proactively refreshes
// expiring tokens without exposing raw secrets in errors or logs.
type Manager struct {
	skew    time.Duration
	nowFn   func() time.Time
	login   LoginFunc
	refresh RefreshFunc

	mu       sync.Mutex
	cache    map[Key]*Session
	inflight map[Key]*inflightCall
}

// NewManager builds a thread-safe session manager.
func NewManager(cfg Config) *Manager {
	skew := cfg.RefreshSkew
	if skew <= 0 {
		skew = DefaultRefreshSkew
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Manager{
		skew:     skew,
		nowFn:    nowFn,
		login:    cfg.Login,
		refresh:  cfg.Refresh,
		cache:    make(map[Key]*Session),
		inflight: make(map[Key]*inflightCall),
	}
}

// Session returns a cached session for (role, mode), acquiring or proactively
// refreshing it as needed. ModeExpired and ModeRevoked are never auto-refreshed.
func (m *Manager) Session(ctx context.Context, role Role, mode Mode) (*Session, error) {
	if err := ValidateRole(role); err != nil {
		return nil, err
	}
	if err := ValidateMode(mode); err != nil {
		return nil, err
	}
	if role == RoleAnonymous {
		return &Session{Role: RoleAnonymous, Mode: mode, ObtainedAt: m.nowFn().UTC()}, nil
	}

	key := Key{Role: role, Mode: mode}
	autoRefresh := mode != ModeExpired && mode != ModeRevoked

	for {
		m.mu.Lock()
		cached := m.cache[key]
		if cached != nil && (!autoRefresh || !cached.IsExpiring(m.nowFn().UTC(), m.skew)) {
			cp := cached.Clone()
			m.mu.Unlock()
			return cp, nil
		}
		if call, ok := m.inflight[key]; ok {
			m.mu.Unlock()
			select {
			case <-call.done:
				if call.err != nil {
					return nil, call.err
				}
				return call.sess.Clone(), nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		call := &inflightCall{done: make(chan struct{})}
		m.inflight[key] = call
		current := cached.Clone()
		m.mu.Unlock()

		var (
			next *Session
			err  error
		)
		if current != nil && autoRefresh && m.refresh != nil {
			next, err = m.refresh(ctx, current)
			if err != nil {
				err = fmt.Errorf("refresh session %s: %s", key, safeErrText(err, current.Secrets()...))
			}
		} else if m.login != nil {
			next, err = m.login(ctx, role, mode)
			if err != nil {
				var secrets []string
				if current != nil {
					secrets = current.Secrets()
				}
				err = fmt.Errorf("login session %s: %s", key, safeErrText(err, secrets...))
			}
		} else if current != nil {
			err = ErrNoRefreshFunc
		} else {
			err = ErrNoLoginFunc
		}

		if err == nil && next == nil {
			err = fmt.Errorf("auth callback for %s returned nil session", key)
		}
		if err == nil {
			next = next.Clone()
			next.Role = role
			next.Mode = mode
			if next.ObtainedAt.IsZero() {
				next.ObtainedAt = m.nowFn().UTC()
			}
		}

		m.mu.Lock()
		if err == nil {
			m.cache[key] = next
			call.sess = next
		} else {
			call.err = err
		}
		delete(m.inflight, key)
		close(call.done)
		m.mu.Unlock()

		if err != nil {
			return nil, err
		}
		return next.Clone(), nil
	}
}

// Put stores a pre-built session in the cache under (sess.Role, sess.Mode).
func (m *Manager) Put(sess *Session) error {
	if sess == nil {
		return errors.New("cannot cache nil session")
	}
	if err := ValidateRole(sess.Role); err != nil {
		return err
	}
	if err := ValidateMode(sess.Mode); err != nil {
		return err
	}
	m.mu.Lock()
	m.cache[Key{Role: sess.Role, Mode: sess.Mode}] = sess.Clone()
	m.mu.Unlock()
	return nil
}

// Invalidate evicts the cached session for (role, mode).
func (m *Manager) Invalidate(role Role, mode Mode) {
	m.mu.Lock()
	delete(m.cache, Key{Role: role, Mode: mode})
	m.mu.Unlock()
}

// Clear removes all cached sessions.
func (m *Manager) Clear() {
	m.mu.Lock()
	clear(m.cache)
	m.mu.Unlock()
}

// Secrets returns all raw secret values across cached sessions for redaction or leak checks.
func (m *Manager) Secrets() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	seen := make(map[string]struct{})
	var out []string
	for _, s := range m.cache {
		for _, sec := range s.Secrets() {
			if _, ok := seen[sec]; ok {
				continue
			}
			seen[sec] = struct{}{}
			out = append(out, sec)
		}
	}
	return out
}

func maskPresent(v string) string {
	if v == "" {
		return "<empty>"
	}
	return diag.Redacted
}

func safeErrText(err error, extraSecrets ...string) string {
	if err == nil {
		return ""
	}
	return diag.RedactText(err.Error(), nil, extraSecrets...)
}
