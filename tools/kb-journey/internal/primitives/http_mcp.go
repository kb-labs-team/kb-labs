package primitives

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
)

const (
	// DefaultHTTPBodyLimit bounds captured HTTP/MCP response bodies.
	DefaultHTTPBodyLimit = 2 * 1024 * 1024
)

// ErrorEnvelope decodes common KB Labs / REST JSON error responses.
type ErrorEnvelope struct {
	Code    string         `json:"code,omitempty"`
	Error   string         `json:"error,omitempty"`
	Message string         `json:"message,omitempty"`
	Details map[string]any `json:"details,omitempty"`
}

// String formats a compact human-readable error description.
func (e *ErrorEnvelope) String() string {
	if e == nil {
		return ""
	}
	parts := make([]string, 0, 3)
	if e.Code != "" {
		parts = append(parts, e.Code)
	}
	if e.Error != "" {
		parts = append(parts, e.Error)
	}
	if e.Message != "" && e.Message != e.Error {
		parts = append(parts, e.Message)
	}
	return strings.Join(parts, ": ")
}

// HTTPParams defines parameters for the canonical `http` primitive.
type HTTPParams struct {
	Method          string            `json:"method"`
	URL             string            `json:"url"`
	Headers         map[string]string `json:"headers,omitempty"`
	JSON            any               `json:"json,omitempty"`
	Body            string            `json:"body,omitempty"`
	ExpectedStatus  int               `json:"expectedStatus,omitempty"`
	TimeoutMs       int               `json:"timeoutMs,omitempty"`
	UseAuth         *bool             `json:"useAuth,omitempty"`
	Role            auth.Role         `json:"role,omitempty"`
	Mode            auth.Mode         `json:"mode,omitempty"`
	AllowErrorHTTP  bool              `json:"allowErrorHttp,omitempty"`
	FollowRedirects *bool             `json:"followRedirects,omitempty"`
	MaxResponseSize int64             `json:"maxResponseSize,omitempty"`
}

// HTTPResult holds the redacted outcome of an `http` primitive call.
type HTTPResult struct {
	Method                 string            `json:"method"`
	URL                    string            `json:"url"`
	StatusCode             int               `json:"statusCode"`
	Headers                map[string]string `json:"headers"`
	Body                   string            `json:"body"`
	JSON                   any               `json:"json,omitempty"`
	ErrorEnvelope          *ErrorEnvelope    `json:"errorEnvelope,omitempty"`
	DurationMs             int64             `json:"durationMs"`
	ExtractedSecrets       map[string]string `json:"-"`
	ExtractedLocation      string            `json:"-"`
	ExtractedCookies       map[string]string `json:"-"`
	ExtractedCookieHeader  string            `json:"-"`
	ExtractedRedirectQuery map[string]string `json:"-"`
	NoFollowRedirects      bool              `json:"-"`
}

var httpSecretScalarKeys = []string{
	"clientSecret",
	"accessToken",
	"refreshToken",
	"machineToken",
	"activationUrl",
	"activationToken",
	"token",
	"secret",
}

func extractActivationTokenFromURL(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	const prefix = "/activate/"
	if idx := strings.Index(u.Path, prefix); idx >= 0 {
		seg := u.Path[idx+len(prefix):]
		if slash := strings.IndexByte(seg, '/'); slash >= 0 {
			seg = seg[:slash]
		}
		if seg != "" {
			if dec, decErr := url.PathUnescape(seg); decErr == nil && dec != "" {
				return dec
			}
			return seg
		}
	}
	if tok := u.Query().Get("inviteToken"); tok != "" {
		return tok
	}
	return u.Query().Get("token")
}

func extractSecretScalars(raw []byte) map[string]string {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return nil
	}
	var out map[string]string
	collect := func(m map[string]any) {
		if m == nil {
			return
		}
		for _, k := range httpSecretScalarKeys {
			if _, exists := out[k]; exists {
				continue
			}
			if s, ok := m[k].(string); ok && s != "" {
				if out == nil {
					out = make(map[string]string)
				}
				out[k] = s
			}
		}
	}
	collect(doc)
	if data, ok := doc["data"].(map[string]any); ok {
		collect(data)
	}
	if result, ok := doc["result"].(map[string]any); ok {
		collect(result)
		if data, ok := result["data"].(map[string]any); ok {
			collect(data)
		}
	}
	if out != nil && out["activationToken"] == "" && out["activationUrl"] != "" {
		if tok := extractActivationTokenFromURL(out["activationUrl"]); tok != "" {
			out["activationToken"] = tok
		}
	}
	return out
}

func registerExtractedSecrets(state *State, base []string, extracted map[string]string) []string {
	if len(extracted) == 0 {
		return base
	}
	secrets := base
	for _, k := range httpSecretScalarKeys {
		if v := extracted[k]; v != "" {
			secrets = append(secrets, v)
		}
	}
	if state == nil {
		return secrets
	}
	state.mu.Lock()
	seen := make(map[string]struct{}, len(state.ExtraSecrets))
	for _, existing := range state.ExtraSecrets {
		seen[existing] = struct{}{}
	}
	for _, k := range httpSecretScalarKeys {
		v := extracted[k]
		if v == "" {
			continue
		}
		if _, exists := seen[v]; !exists {
			seen[v] = struct{}{}
			state.ExtraSecrets = append(state.ExtraSecrets, v)
		}
	}
	state.mu.Unlock()
	return secrets
}

// DoHTTP executes an HTTP request with automatic auth injection, optional
// base-URL resolution, and structured ErrorEnvelope decoding.
func DoHTTP(ctx context.Context, p HTTPParams, state *State) (*HTTPResult, error) {
	method := strings.ToUpper(strings.TrimSpace(p.Method))
	if method == "" {
		method = http.MethodGet
	}
	rawURL := strings.TrimSpace(p.URL)
	if rawURL == "" {
		return nil, errors.New("http primitive requires url")
	}
	targetURL, err := resolveURL(rawURL, state)
	if err != nil {
		return nil, err
	}

	var bodyReader io.Reader
	contentType := ""
	if p.JSON != nil {
		encoded, mErr := json.Marshal(p.JSON)
		if mErr != nil {
			return nil, fmt.Errorf("marshal http json body: %w", mErr)
		}
		bodyReader = bytes.NewReader(encoded)
		contentType = "application/json"
	} else if p.Body != "" {
		bodyReader = strings.NewReader(p.Body)
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if p.TimeoutMs > 0 {
		reqCtx, cancel = context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
		defer cancel()
	}

	req, err := http.NewRequestWithContext(reqCtx, method, targetURL, bodyReader)
	if err != nil {
		return nil, fmt.Errorf("build http request: %w", err)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for k, v := range p.Headers {
		req.Header.Set(k, v)
	}

	useAuth := p.UseAuth == nil || *p.UseAuth
	secrets := state.allSecrets()
	if useAuth {
		sess, sErr := state.resolveAuthSession(reqCtx, p.Role, p.Mode)
		if sErr != nil {
			return nil, sErr
		}
		if sess != nil {
			explicitAuth := hasHeaderFold(p.Headers, "authorization")
			explicitCookie := hasHeaderFold(p.Headers, "cookie")
			skipApply := explicitAuth || explicitCookie
			if !skipApply {
				savedAuth := req.Header.Values("Authorization")
				savedCookie := req.Header.Values("Cookie")
				sess.ApplyHTTP(req)
				if explicitAuth {
					req.Header.Del("Authorization")
					for _, v := range savedAuth {
						req.Header.Add("Authorization", v)
					}
				}
				if explicitCookie {
					req.Header.Del("Cookie")
					for _, v := range savedCookie {
						req.Header.Add("Cookie", v)
					}
				}
			}
			secrets = append(secrets, sess.Secrets()...)
		}
	}

	client := state.httpClient()
	noFollow := p.FollowRedirects != nil && !*p.FollowRedirects
	if noFollow {
		cloned := *client
		cloned.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		}
		client = &cloned
	}
	started := time.Now()
	resp, err := client.Do(req)
	dur := time.Since(started)
	if err != nil {
		return nil, fmt.Errorf("http %s %s failed: %s", method, diag.RedactText(targetURL, state.env(), secrets...), diag.RedactText(err.Error(), state.env(), secrets...))
	}
	defer func() { _ = resp.Body.Close() }()

	limit := p.MaxResponseSize
	if limit <= 0 {
		limit = DefaultHTTPBodyLimit
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return nil, fmt.Errorf("read http response body: %w", err)
	}

	var extracted map[string]string
	isValidJSON := len(rawBody) > 0 && json.Valid(rawBody)
	if isValidJSON {
		extracted = extractSecretScalars(rawBody)
		secrets = registerExtractedSecrets(state, secrets, extracted)
	}

	var (
		extractedLocation      string
		extractedCookies       map[string]string
		extractedCookieHeader  string
		extractedRedirectQuery map[string]string
	)
	if noFollow {
		extractedLocation = resp.Header.Get("Location")
		if extractedLocation != "" {
			if parsedLoc, lErr := url.Parse(extractedLocation); lErr == nil {
				q := parsedLoc.Query()
				if len(q) > 0 {
					extractedRedirectQuery = make(map[string]string, len(q))
					for k, vals := range q {
						if len(vals) > 0 {
							extractedRedirectQuery[k] = vals[0]
						}
					}
				}
			}
		}
		if rawCookies := resp.Cookies(); len(rawCookies) > 0 {
			extractedCookies = make(map[string]string, len(rawCookies))
			for _, c := range rawCookies {
				if c.Name != "" && c.Value != "" {
					extractedCookies[c.Name] = c.Value
					// Register auth/session cookie values for log redaction.
					secrets = append(secrets, c.Value)
				}
			}
			if len(extractedCookies) > 0 {
				names := make([]string, 0, len(extractedCookies))
				for n := range extractedCookies {
					names = append(names, n)
				}
				sort.Strings(names)
				parts := make([]string, 0, len(names))
				for _, n := range names {
					parts = append(parts, n+"="+extractedCookies[n])
				}
				extractedCookieHeader = strings.Join(parts, "; ")
				secrets = append(secrets, extractedCookieHeader)
			}
		}
	}

	headers := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		if len(vals) == 0 {
			continue
		}
		lk := strings.ToLower(k)
		if lk == "set-cookie" || lk == "authorization" || diag.IsSecretKey(k) {
			headers[k] = diag.Redacted
			continue
		}
		headers[k] = diag.RedactText(strings.Join(vals, ", "), state.env(), secrets...)
	}

	redactedBody := diag.RedactText(string(rawBody), state.env(), secrets...)
	res := &HTTPResult{
		Method:                 method,
		URL:                    diag.RedactText(targetURL, state.env(), secrets...),
		StatusCode:             resp.StatusCode,
		Headers:                headers,
		Body:                   redactedBody,
		DurationMs:             dur.Milliseconds(),
		ExtractedSecrets:       extracted,
		ExtractedLocation:      extractedLocation,
		ExtractedCookies:       extractedCookies,
		ExtractedCookieHeader:  extractedCookieHeader,
		ExtractedRedirectQuery: extractedRedirectQuery,
		NoFollowRedirects:      noFollow,
	}

	if isValidJSON {
		var parsed any
		if err := json.Unmarshal(rawBody, &parsed); err == nil {
			res.JSON = diag.RedactReportValue(parsed, state.env(), secrets...)
		}
		if env := decodeErrorEnvelope(rawBody, state.env(), secrets...); env != nil {
			res.ErrorEnvelope = env
		}
	}

	if p.ExpectedStatus > 0 && resp.StatusCode != p.ExpectedStatus {
		return res, formatUnexpectedStatus(method, res.URL, resp.StatusCode, p.ExpectedStatus, res.ErrorEnvelope)
	}
	if p.ExpectedStatus == 0 && !p.AllowErrorHTTP && resp.StatusCode >= 400 {
		return res, formatUnexpectedStatus(method, res.URL, resp.StatusCode, 0, res.ErrorEnvelope)
	}
	return res, nil
}

func hasHeaderFold(headers map[string]string, name string) bool {
	for k := range headers {
		if strings.EqualFold(k, name) {
			return true
		}
	}
	return false
}

func decodeErrorEnvelope(raw []byte, envMap map[string]string, extraSecrets ...string) *ErrorEnvelope {
	var top map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		return nil
	}
	env := &ErrorEnvelope{}
	if v, ok := top["code"].(string); ok {
		env.Code = diag.RedactText(v, envMap, extraSecrets...)
	}
	if v, ok := top["message"].(string); ok {
		env.Message = diag.RedactText(v, envMap, extraSecrets...)
	}
	switch e := top["error"].(type) {
	case string:
		env.Error = diag.RedactText(e, envMap, extraSecrets...)
	case map[string]any:
		if code, ok := e["code"].(string); ok && env.Code == "" {
			env.Code = diag.RedactText(code, envMap, extraSecrets...)
		}
		if msg, ok := e["message"].(string); ok && env.Message == "" {
			env.Message = diag.RedactText(msg, envMap, extraSecrets...)
		}
		if name, ok := e["error"].(string); ok {
			env.Error = diag.RedactText(name, envMap, extraSecrets...)
		} else if env.Message != "" {
			env.Error = env.Message
		}
		if det, ok := e["details"].(map[string]any); ok {
			if red, ok := diag.RedactReportValue(det, envMap, extraSecrets...).(map[string]any); ok {
				env.Details = red
			}
		}
	}
	if env.Details == nil {
		if det, ok := top["details"].(map[string]any); ok {
			if red, ok := diag.RedactReportValue(det, envMap, extraSecrets...).(map[string]any); ok {
				env.Details = red
			}
		}
	}
	if env.Code == "" && env.Error == "" && env.Message == "" {
		return nil
	}
	return env
}

func formatUnexpectedStatus(method, rawURL string, got, want int, env *ErrorEnvelope) error {
	base := fmt.Sprintf("http %s %s returned HTTP %d", method, rawURL, got)
	if want > 0 {
		base += fmt.Sprintf(" (want %d)", want)
	}
	if env != nil && env.String() != "" {
		base += ": " + env.String()
	}
	return errors.New(base)
}

func resolveURL(raw string, state *State) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("invalid URL %q: %w", raw, err)
	}
	if u.IsAbs() {
		return u.String(), nil
	}
	if state == nil || strings.TrimSpace(state.BaseURL) == "" {
		return "", fmt.Errorf("relative URL %q requires State.BaseURL", raw)
	}
	base, err := url.Parse(strings.TrimSpace(state.BaseURL))
	if err != nil {
		return "", fmt.Errorf("invalid State.BaseURL %q: %w", state.BaseURL, err)
	}
	return base.ResolveReference(u).String(), nil
}

// MCPParams defines a JSON-RPC 2.0 HTTP POST request for the canonical `mcp` primitive.
type MCPParams struct {
	URL        string            `json:"url"`
	Method     string            `json:"method"`
	Params     any               `json:"params,omitempty"`
	ID         any               `json:"id,omitempty"`
	Headers    map[string]string `json:"headers,omitempty"`
	TimeoutMs  int               `json:"timeoutMs,omitempty"`
	UseAuth    *bool             `json:"useAuth,omitempty"`
	Role       auth.Role         `json:"role,omitempty"`
	Mode       auth.Mode         `json:"mode,omitempty"`
	AllowError bool              `json:"allowError,omitempty"`
}

// MCPError represents a JSON-RPC 2.0 error object.
type MCPError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

// Error implements error.
func (e *MCPError) Error() string {
	return fmt.Sprintf("mcp json-rpc error %d: %s", e.Code, e.Message)
}

// MCPResult captures the decoded JSON-RPC 2.0 response envelope.
type MCPResult struct {
	JSONRPC          string            `json:"jsonrpc"`
	ID               any               `json:"id,omitempty"`
	Result           any               `json:"result,omitempty"`
	Error            *MCPError         `json:"error,omitempty"`
	StatusCode       int               `json:"statusCode"`
	DurationMs       int64             `json:"durationMs"`
	ExtractedSecrets map[string]string `json:"-"`
}

// DoMCP invokes a JSON-RPC 2.0 MCP endpoint over HTTP POST with auth injection.
func DoMCP(ctx context.Context, p MCPParams, state *State) (*MCPResult, error) {
	if strings.TrimSpace(p.Method) == "" {
		return nil, errors.New("mcp primitive requires method")
	}
	id := p.ID
	if id == nil {
		id = 1
	}
	rpcReq := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  p.Method,
	}
	if p.Params != nil {
		rpcReq["params"] = p.Params
	}
	hdrs := make(map[string]string, len(p.Headers)+2)
	hdrs["Accept"] = "application/json"
	for k, v := range p.Headers {
		hdrs[k] = v
	}

	httpRes, err := DoHTTP(ctx, HTTPParams{
		Method:         http.MethodPost,
		URL:            p.URL,
		Headers:        hdrs,
		JSON:           rpcReq,
		TimeoutMs:      p.TimeoutMs,
		UseAuth:        p.UseAuth,
		Role:           p.Role,
		Mode:           p.Mode,
		AllowErrorHTTP: p.AllowError,
	}, state)
	if err != nil {
		return nil, err
	}

	var envelope struct {
		JSONRPC string    `json:"jsonrpc"`
		ID      any       `json:"id"`
		Result  any       `json:"result"`
		Error   *MCPError `json:"error"`
	}
	if err := json.Unmarshal([]byte(httpRes.Body), &envelope); err != nil {
		return nil, fmt.Errorf("decode mcp JSON-RPC response: %w", err)
	}
	if envelope.JSONRPC != "" && envelope.JSONRPC != "2.0" {
		return nil, fmt.Errorf("unexpected mcp jsonrpc version %q", envelope.JSONRPC)
	}
	secrets := state.allSecrets()
	res := &MCPResult{
		JSONRPC:          envelope.JSONRPC,
		ID:               envelope.ID,
		Result:           diag.RedactReportValue(envelope.Result, state.env(), secrets...),
		StatusCode:       httpRes.StatusCode,
		DurationMs:       httpRes.DurationMs,
		ExtractedSecrets: httpRes.ExtractedSecrets,
	}
	if envelope.Error != nil {
		res.Error = &MCPError{
			Code:    envelope.Error.Code,
			Message: diag.RedactText(envelope.Error.Message, state.env(), secrets...),
			Data:    diag.RedactReportValue(envelope.Error.Data, state.env(), secrets...),
		}
		if !p.AllowError {
			return res, res.Error
		}
	}
	return res, nil
}
