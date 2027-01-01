// Package netproxy provides a programmable local HTTP/WebSocket reverse proxy
// with fault injection, offline simulation, bounded redacted traffic capture,
// and context-aware readiness helpers for KB Labs Journey tests.
package netproxy

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// DefaultMaxCaptures caps the bounded capture ring retained in memory.
	DefaultMaxCaptures = 500
	// DefaultMaxBodyBytes caps request/response bytes copied per capture.
	DefaultMaxBodyBytes = 64 * 1024
	// DefaultPollInterval controls WaitTCP and WaitHTTPReady polling frequency.
	DefaultPollInterval = 25 * time.Millisecond
)

var (
	// ErrOffline is returned/emitted when offline mode rejects an upstream call.
	ErrOffline = errors.New("netproxy is in offline mode")
	// ErrDropped indicates a fault rule abruptly closed the connection.
	ErrDropped = errors.New("netproxy dropped connection")
)

// FaultRule configures a single programmable fault rule evaluated in order.
type FaultRule struct {
	Name              string
	Method            string // empty or "*" matches all HTTP methods
	PathExact         string
	PathPrefix        string
	PathExcludeSuffix string            // when non-empty, skips paths ending with this suffix
	Status            int               // when > 0, responds directly without forwarding upstream
	Body              string            // optional response body for injected status
	Headers           map[string]string // optional headers for injected status
	Delay             time.Duration     // context-aware delay before handling/forwarding
	Drop              bool              // abruptly closes client connection (hijack or abort)
	Once              bool              // match at most once
	Count             int               // match at most Count times when > 0 (0 and !Once = unlimited)

	hits int
}

func (r *FaultRule) matches(method, path string) bool {
	if r.Once && r.hits >= 1 {
		return false
	}
	if r.Count > 0 && r.hits >= r.Count {
		return false
	}
	if r.Method != "" && r.Method != "*" && !strings.EqualFold(r.Method, method) {
		return false
	}
	if r.PathExact != "" && path != r.PathExact {
		return false
	}
	if r.PathPrefix != "" && !strings.HasPrefix(path, r.PathPrefix) {
		return false
	}
	if r.PathExcludeSuffix != "" && strings.HasSuffix(path, r.PathExcludeSuffix) {
		return false
	}
	return true
}

func (r *FaultRule) label() string {
	if r.Name != "" {
		return r.Name
	}
	switch {
	case r.Drop:
		return "drop"
	case r.Status > 0:
		return fmt.Sprintf("status:%d", r.Status)
	case r.Delay > 0:
		return fmt.Sprintf("delay:%s", r.Delay)
	default:
		return "fault"
	}
}

// Capture holds one recorded request/response exchange.
type Capture struct {
	Sequence        int64
	Timestamp       time.Time
	Method          string
	URL             string
	Path            string
	RequestHeaders  http.Header
	RequestBody     string
	StatusCode      int
	ResponseHeaders http.Header
	ResponseBody    string
	Duration        time.Duration
	Fault           string
	Dropped         bool
	WebSocket       bool
	Error           string
}

// Options configures a Proxy.
type Options struct {
	Upstream     *url.URL
	Transport    http.RoundTripper
	MaxCaptures  int
	MaxBodyBytes int
	Env          map[string]string
	ExtraSecrets []string
	Offline      bool
}

// Proxy is a programmable HTTP/WS reverse proxy and fault-injection helper.
type Proxy struct {
	upstream     *url.URL
	transport    http.RoundTripper
	reverseProxy *httputil.ReverseProxy
	maxCaptures  int
	maxBodyBytes int
	env          map[string]string
	extraSecrets []string

	seq atomic.Int64

	mu          sync.Mutex
	rules       []*FaultRule
	offline     bool
	captures    []Capture
	server      *http.Server
	listener    net.Listener
	activeConns map[net.Conn]struct{}
	closed      bool
	wg          sync.WaitGroup
}

// New constructs a Proxy targeting opts.Upstream (which may be nil when only
// offline/injected faults are exercised).
func New(opts Options) *Proxy {
	maxCaptures := opts.MaxCaptures
	if maxCaptures <= 0 {
		maxCaptures = DefaultMaxCaptures
	}
	maxBody := opts.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = DefaultMaxBodyBytes
	}
	tr := opts.Transport
	if tr == nil {
		tr = http.DefaultTransport
	}
	p := &Proxy{
		upstream:     opts.Upstream,
		transport:    tr,
		maxCaptures:  maxCaptures,
		maxBodyBytes: maxBody,
		env:          opts.Env,
		extraSecrets: append([]string(nil), opts.ExtraSecrets...),
		offline:      opts.Offline,
		activeConns:  make(map[net.Conn]struct{}),
	}
	if opts.Upstream != nil {
		rp := httputil.NewSingleHostReverseProxy(opts.Upstream)
		rp.Transport = tr
		rp.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, err error) {
			http.Error(w, diag.RedactText(err.Error(), p.env, p.extraSecrets...), http.StatusBadGateway)
		}
		p.reverseProxy = rp
	}
	return p
}

// StartLocal binds to 127.0.0.1:0 and starts serving HTTP/WS traffic in the background.
func (p *Proxy) StartLocal() (string, error) {
	return p.Start("127.0.0.1:0")
}

// Start binds to addr and begins serving HTTP/WS traffic in the background.
func (p *Proxy) Start(addr string) (string, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", fmt.Errorf("netproxy listen %s: %w", addr, err)
	}
	p.mu.Lock()
	if p.listener != nil {
		p.mu.Unlock()
		_ = ln.Close()
		return "", errors.New("netproxy is already started")
	}
	p.listener = ln
	srv := &http.Server{Handler: p}
	p.server = srv
	p.wg.Add(1)
	p.mu.Unlock()

	go func() {
		defer p.wg.Done()
		_ = srv.Serve(ln)
	}()
	return "http://" + ln.Addr().String(), nil
}

// Addr returns the listener address if Start/StartLocal was called.
func (p *Proxy) Addr() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.listener == nil {
		return ""
	}
	return p.listener.Addr().String()
}

// URL returns http://<addr> when listening on TCP.
func (p *Proxy) URL() string {
	addr := p.Addr()
	if addr == "" {
		return ""
	}
	return "http://" + addr
}

// Close stops the HTTP server, terminates any hijacked WebSocket/raw connections,
// and waits for active proxy goroutines to exit.
func (p *Proxy) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	srv := p.server
	conns := make([]net.Conn, 0, len(p.activeConns))
	for c := range p.activeConns {
		conns = append(conns, c)
	}
	p.mu.Unlock()

	for _, c := range conns {
		_ = c.Close()
	}
	var err error
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err = srv.Shutdown(ctx)
		cancel()
		if err != nil {
			_ = srv.Close()
		}
	}
	p.wg.Wait()
	return err
}

// AddFault appends a fault rule evaluated in insertion order.
func (p *Proxy) AddFault(rule FaultRule) {
	p.mu.Lock()
	r := rule
	p.rules = append(p.rules, &r)
	p.mu.Unlock()
}

// ClearFaults removes all configured fault rules.
func (p *Proxy) ClearFaults() {
	p.mu.Lock()
	p.rules = nil
	p.mu.Unlock()
}

// SetOffline toggles offline mode (rejecting all upstream calls).
func (p *Proxy) SetOffline(offline bool) {
	p.mu.Lock()
	p.offline = offline
	p.mu.Unlock()
}

// IsOffline reports whether offline mode is enabled.
func (p *Proxy) IsOffline() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.offline
}

// ClearCaptures discards all recorded captures.
func (p *Proxy) ClearCaptures() {
	p.mu.Lock()
	p.captures = nil
	p.mu.Unlock()
}

// RawCount returns the total number of retained captures.
func (p *Proxy) RawCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.captures)
}

// Captures returns a redacted snapshot of retained captures.
func (p *Proxy) Captures() []Capture {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]Capture, len(p.captures))
	for i, c := range p.captures {
		out[i] = p.redactCapture(c)
	}
	return out
}

// AssertNoSecret scans raw captured URLs, request/response headers, bodies, and
// errors for any provided secret. Returned errors never echo the secret value.
func (p *Proxy) AssertNoSecret(secrets ...string) error {
	p.mu.Lock()
	snapshot := make([]Capture, len(p.captures))
	copy(snapshot, p.captures)
	p.mu.Unlock()

	for idx, secret := range secrets {
		if secret == "" {
			continue
		}
		for _, c := range snapshot {
			if strings.Contains(c.URL, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d URL (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
			if headerContains(c.RequestHeaders, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d request headers (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
			if strings.Contains(c.RequestBody, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d request body (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
			if headerContains(c.ResponseHeaders, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d response headers (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
			if strings.Contains(c.ResponseBody, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d response body (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
			if strings.Contains(c.Error, secret) {
				return fmt.Errorf("secret #%d leaked in capture #%d error (%s %s)", idx, c.Sequence, c.Method, c.Path)
			}
		}
	}
	return nil
}

// ServeHTTP handles HTTP and WebSocket proxy requests with fault injection and capture.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	reqBody := p.snapshotRequestBody(r)
	capRec := &Capture{
		Sequence:       p.seq.Add(1),
		Timestamp:      started.UTC(),
		Method:         r.Method,
		URL:            r.URL.String(),
		Path:           r.URL.Path,
		RequestHeaders: cloneHeader(r.Header),
		RequestBody:    reqBody,
		WebSocket:      isWebSocketUpgrade(r),
	}

	rule, offline := p.matchRuleAndOffline(r.Method, r.URL.Path)
	if rule != nil && rule.Delay > 0 {
		if err := waitCtx(r.Context(), rule.Delay); err != nil {
			capRec.Fault = rule.label()
			capRec.Error = err.Error()
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return
		}
	}

	if rule != nil && rule.Drop {
		capRec.Fault = rule.label()
		capRec.Dropped = true
		capRec.Error = ErrDropped.Error()
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		dropConnection(w)
		return
	}

	if offline {
		capRec.Fault = "offline"
		capRec.StatusCode = http.StatusServiceUnavailable
		capRec.Error = ErrOffline.Error()
		body := `{"error":"offline","message":"network proxy is in offline mode"}`
		capRec.ResponseBody = body
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, body)
		capRec.ResponseHeaders = cloneHeader(w.Header())
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	if rule != nil && rule.Status > 0 {
		capRec.Fault = rule.label()
		for k, v := range rule.Headers {
			w.Header().Set(k, v)
		}
		capRec.StatusCode = rule.Status
		capRec.ResponseBody = rule.Body
		w.WriteHeader(rule.Status)
		if rule.Body != "" {
			_, _ = io.WriteString(w, rule.Body)
		}
		capRec.ResponseHeaders = cloneHeader(w.Header())
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	if rule != nil {
		capRec.Fault = rule.label()
	}

	if p.upstream == nil {
		capRec.StatusCode = http.StatusBadGateway
		capRec.Error = "no upstream configured"
		http.Error(w, "no upstream configured", http.StatusBadGateway)
		capRec.ResponseHeaders = cloneHeader(w.Header())
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	if capRec.WebSocket {
		p.handleWebSocket(w, r, capRec, started)
		return
	}

	rec := newCaptureResponseWriter(w, p.maxBodyBytes)
	p.reverseProxy.ServeHTTP(rec, r)
	capRec.StatusCode = rec.statusCode()
	capRec.ResponseHeaders = cloneHeader(rec.Header())
	capRec.ResponseBody = rec.body.String()
	capRec.Duration = time.Since(started)
	p.appendCapture(*capRec)
}

// RoundTripper returns an http.RoundTripper that routes requests through the same
// fault rules, offline mode, and capture pipeline without requiring a TCP socket.
func (p *Proxy) RoundTripper() http.RoundTripper {
	return roundTripFunc(func(req *http.Request) (*http.Response, error) {
		started := time.Now()
		reqClone := req.Clone(req.Context())
		reqBody := p.snapshotRequestBody(reqClone)
		capRec := &Capture{
			Sequence:       p.seq.Add(1),
			Timestamp:      started.UTC(),
			Method:         reqClone.Method,
			URL:            reqClone.URL.String(),
			Path:           reqClone.URL.Path,
			RequestHeaders: cloneHeader(reqClone.Header),
			RequestBody:    reqBody,
		}

		rule, offline := p.matchRuleAndOffline(reqClone.Method, reqClone.URL.Path)
		if rule != nil && rule.Delay > 0 {
			if err := waitCtx(reqClone.Context(), rule.Delay); err != nil {
				capRec.Fault = rule.label()
				capRec.Error = err.Error()
				capRec.Duration = time.Since(started)
				p.appendCapture(*capRec)
				return nil, err
			}
		}
		if rule != nil && rule.Drop {
			capRec.Fault = rule.label()
			capRec.Dropped = true
			capRec.Error = ErrDropped.Error()
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return nil, ErrDropped
		}
		if offline {
			capRec.Fault = "offline"
			capRec.StatusCode = http.StatusServiceUnavailable
			capRec.Error = ErrOffline.Error()
			body := `{"error":"offline","message":"network proxy is in offline mode"}`
			capRec.ResponseBody = body
			hdr := make(http.Header)
			hdr.Set("Content-Type", "application/json")
			capRec.ResponseHeaders = cloneHeader(hdr)
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return &http.Response{
				StatusCode: http.StatusServiceUnavailable,
				Status:     http.StatusText(http.StatusServiceUnavailable),
				Header:     hdr,
				Body:       io.NopCloser(strings.NewReader(body)),
				Request:    req,
			}, nil
		}
		if rule != nil && rule.Status > 0 {
			capRec.Fault = rule.label()
			hdr := make(http.Header)
			for k, v := range rule.Headers {
				hdr.Set(k, v)
			}
			capRec.StatusCode = rule.Status
			capRec.ResponseHeaders = cloneHeader(hdr)
			capRec.ResponseBody = rule.Body
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return &http.Response{
				StatusCode: rule.Status,
				Status:     http.StatusText(rule.Status),
				Header:     hdr,
				Body:       io.NopCloser(strings.NewReader(rule.Body)),
				Request:    req,
			}, nil
		}
		if rule != nil {
			capRec.Fault = rule.label()
		}

		if p.upstream != nil {
			targetURL := *reqClone.URL
			targetURL.Scheme = p.upstream.Scheme
			targetURL.Host = p.upstream.Host
			reqClone.URL = &targetURL
			reqClone.Host = p.upstream.Host
		}
		resp, err := p.transport.RoundTrip(reqClone)
		if err != nil {
			capRec.Error = err.Error()
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return nil, err
		}
		capRec.StatusCode = resp.StatusCode
		capRec.ResponseHeaders = cloneHeader(resp.Header)
		if resp.Body != nil {
			raw, readErr := io.ReadAll(io.LimitReader(resp.Body, int64(p.maxBodyBytes)+1))
			if readErr == nil {
				if len(raw) > p.maxBodyBytes {
					capRec.ResponseBody = string(raw[:p.maxBodyBytes])
					resp.Body = struct {
						io.Reader
						io.Closer
					}{
						Reader: io.MultiReader(bytes.NewReader(raw), resp.Body),
						Closer: resp.Body,
					}
				} else {
					capRec.ResponseBody = string(raw)
					_ = resp.Body.Close()
					resp.Body = io.NopCloser(bytes.NewReader(raw))
				}
			}
		}
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return resp, nil
	})
}

func (p *Proxy) handleWebSocket(w http.ResponseWriter, r *http.Request, capRec *Capture, started time.Time) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		capRec.StatusCode = http.StatusInternalServerError
		capRec.Error = "response writer does not support hijacking"
		http.Error(w, capRec.Error, http.StatusInternalServerError)
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	upstreamAddr := p.upstream.Host
	if _, _, err := net.SplitHostPort(upstreamAddr); err != nil {
		if p.upstream.Scheme == "https" || p.upstream.Scheme == "wss" {
			upstreamAddr = net.JoinHostPort(upstreamAddr, "443")
		} else {
			upstreamAddr = net.JoinHostPort(upstreamAddr, "80")
		}
	}

	var (
		upConn net.Conn
		err    error
	)
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	if p.upstream.Scheme == "https" || p.upstream.Scheme == "wss" {
		upConn, err = tls.DialWithDialer(dialer, "tcp", upstreamAddr, &tls.Config{ServerName: p.upstream.Hostname()})
	} else {
		upConn, err = dialer.DialContext(r.Context(), "tcp", upstreamAddr)
	}
	if err != nil {
		capRec.StatusCode = http.StatusBadGateway
		capRec.Error = err.Error()
		http.Error(w, diag.RedactText(err.Error(), p.env, p.extraSecrets...), http.StatusBadGateway)
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	clientConn, clientRW, err := hj.Hijack()
	if err != nil {
		_ = upConn.Close()
		capRec.StatusCode = http.StatusInternalServerError
		capRec.Error = err.Error()
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	p.trackConn(clientConn)
	p.trackConn(upConn)
	defer func() {
		p.untrackConn(clientConn)
		p.untrackConn(upConn)
		_ = clientConn.Close()
		_ = upConn.Close()
	}()

	reqCopy := r.Clone(r.Context())
	reqCopy.Host = p.upstream.Host
	if err := reqCopy.Write(upConn); err != nil {
		capRec.Error = err.Error()
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	upReader := bufio.NewReader(upConn)
	if resp, respErr := http.ReadResponse(upReader, reqCopy); respErr == nil {
		capRec.StatusCode = resp.StatusCode
		capRec.ResponseHeaders = cloneHeader(resp.Header)
		if writeErr := resp.Write(clientRW); writeErr != nil {
			capRec.Error = writeErr.Error()
			capRec.Duration = time.Since(started)
			p.appendCapture(*capRec)
			return
		}
		_ = clientRW.Flush()
	} else {
		capRec.Error = respErr.Error()
		capRec.Duration = time.Since(started)
		p.appendCapture(*capRec)
		return
	}

	p.wg.Add(2)
	done := make(chan struct{}, 2)
	go func() {
		defer p.wg.Done()
		_, _ = io.Copy(upConn, clientRW)
		closeWrite(upConn)
		done <- struct{}{}
	}()
	go func() {
		defer p.wg.Done()
		_, _ = io.Copy(clientConn, upReader)
		closeWrite(clientConn)
		done <- struct{}{}
	}()
	<-done
	_ = clientConn.Close()
	_ = upConn.Close()
	<-done

	capRec.Duration = time.Since(started)
	p.appendCapture(*capRec)
}

func (p *Proxy) trackConn(c net.Conn) {
	p.mu.Lock()
	p.activeConns[c] = struct{}{}
	p.mu.Unlock()
}

func (p *Proxy) untrackConn(c net.Conn) {
	p.mu.Lock()
	delete(p.activeConns, c)
	p.mu.Unlock()
}

func (p *Proxy) matchRuleAndOffline(method, path string) (*FaultRule, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var matched *FaultRule
	for _, r := range p.rules {
		if r.matches(method, path) {
			r.hits++
			cp := *r
			matched = &cp
			break
		}
	}
	return matched, p.offline
}

func (p *Proxy) appendCapture(c Capture) {
	p.mu.Lock()
	if len(p.captures) >= p.maxCaptures {
		copy(p.captures, p.captures[1:])
		p.captures[len(p.captures)-1] = c
	} else {
		p.captures = append(p.captures, c)
	}
	p.mu.Unlock()
}

func (p *Proxy) snapshotRequestBody(r *http.Request) string {
	if r.Body == nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, int64(p.maxBodyBytes)+1))
	if err != nil {
		return ""
	}
	if len(raw) > p.maxBodyBytes {
		r.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(raw), r.Body),
			Closer: r.Body,
		}
		return string(raw[:p.maxBodyBytes])
	}
	_ = r.Body.Close()
	r.Body = io.NopCloser(bytes.NewReader(raw))
	return string(raw)
}

func (p *Proxy) redactCapture(c Capture) Capture {
	return Capture{
		Sequence:        c.Sequence,
		Timestamp:       c.Timestamp,
		Method:          c.Method,
		URL:             diag.RedactText(c.URL, p.env, p.extraSecrets...),
		Path:            diag.RedactText(c.Path, p.env, p.extraSecrets...),
		RequestHeaders:  p.redactHeaders(c.RequestHeaders),
		RequestBody:     diag.RedactText(c.RequestBody, p.env, p.extraSecrets...),
		StatusCode:      c.StatusCode,
		ResponseHeaders: p.redactHeaders(c.ResponseHeaders),
		ResponseBody:    diag.RedactText(c.ResponseBody, p.env, p.extraSecrets...),
		Duration:        c.Duration,
		Fault:           c.Fault,
		Dropped:         c.Dropped,
		WebSocket:       c.WebSocket,
		Error:           diag.RedactText(c.Error, p.env, p.extraSecrets...),
	}
}

func (p *Proxy) redactHeaders(h http.Header) http.Header {
	if h == nil {
		return nil
	}
	out := make(http.Header, len(h))
	for k, vals := range h {
		lk := strings.ToLower(k)
		if lk == "authorization" || lk == "cookie" || lk == "set-cookie" || lk == "proxy-authorization" || diag.IsSecretKey(k) {
			redacted := make([]string, len(vals))
			for i := range vals {
				redacted[i] = diag.Redacted
			}
			out[k] = redacted
			continue
		}
		redacted := make([]string, len(vals))
		for i, v := range vals {
			redacted[i] = diag.RedactText(v, p.env, p.extraSecrets...)
		}
		out[k] = redacted
	}
	return out
}

func headerContains(h http.Header, secret string) bool {
	for k, vals := range h {
		if strings.Contains(k, secret) {
			return true
		}
		for _, v := range vals {
			if strings.Contains(v, secret) {
				return true
			}
		}
	}
	return false
}

func cloneHeader(h http.Header) http.Header {
	if h == nil {
		return nil
	}
	cp := make(http.Header, len(h))
	for k, vals := range h {
		cp[k] = append([]string(nil), vals...)
	}
	return cp
}

func isWebSocketUpgrade(r *http.Request) bool {
	conn := strings.ToLower(r.Header.Get("Connection"))
	upgrade := strings.ToLower(r.Header.Get("Upgrade"))
	return strings.Contains(conn, "upgrade") && upgrade == "websocket"
}

func dropConnection(w http.ResponseWriter) {
	if hj, ok := w.(http.Hijacker); ok {
		if conn, _, err := hj.Hijack(); err == nil {
			_ = conn.Close()
			return
		}
	}
	panic(http.ErrAbortHandler)
}

func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

func waitCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type captureResponseWriter struct {
	http.ResponseWriter
	code      int
	wroteCode bool
	maxBytes  int
	body      bytes.Buffer
}

func newCaptureResponseWriter(w http.ResponseWriter, maxBytes int) *captureResponseWriter {
	return &captureResponseWriter{ResponseWriter: w, maxBytes: maxBytes}
}

func (c *captureResponseWriter) WriteHeader(code int) {
	if !c.wroteCode {
		c.code = code
		c.wroteCode = true
	}
	c.ResponseWriter.WriteHeader(code)
}

func (c *captureResponseWriter) Write(p []byte) (int, error) {
	if !c.wroteCode {
		c.code = http.StatusOK
		c.wroteCode = true
	}
	if rem := c.maxBytes - c.body.Len(); rem > 0 {
		if len(p) > rem {
			c.body.Write(p[:rem])
		} else {
			c.body.Write(p)
		}
	}
	return c.ResponseWriter.Write(p)
}

func (c *captureResponseWriter) statusCode() int {
	if !c.wroteCode {
		return http.StatusOK
	}
	return c.code
}

func (c *captureResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := c.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("underlying ResponseWriter does not implement http.Hijacker")
	}
	return hj.Hijack()
}

func (c *captureResponseWriter) Flush() {
	if fl, ok := c.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// AllocateFreePort asks the OS for an ephemeral free TCP port on 127.0.0.1.
func AllocateFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, fmt.Errorf("allocate free port: %w", err)
	}
	defer func() { _ = ln.Close() }()
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		return 0, fmt.Errorf("unexpected listener addr type %T", ln.Addr())
	}
	return tcpAddr.Port, nil
}

// WaitTCP polls addr until a TCP connection succeeds or ctx is cancelled.
func WaitTCP(ctx context.Context, addr string) error {
	if strings.TrimSpace(addr) == "" {
		return errors.New("TCP address is required")
	}
	ticker := time.NewTicker(DefaultPollInterval)
	defer ticker.Stop()
	dialer := &net.Dialer{Timeout: 500 * time.Millisecond}

	var lastErr error
	for {
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		lastErr = err
		select {
		case <-ctx.Done():
			return fmt.Errorf("TCP %s not ready: %w (last error: %v)", addr, ctx.Err(), lastErr)
		case <-ticker.C:
		}
	}
}

// WaitHTTPReady polls rawURL with HTTP GET until it responds 2xx or ctx is cancelled.
func WaitHTTPReady(ctx context.Context, rawURL string, client *http.Client) error {
	if strings.TrimSpace(rawURL) == "" {
		return errors.New("HTTP URL is required")
	}
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	ticker := time.NewTicker(DefaultPollInterval)
	defer ticker.Stop()

	var lastErr error
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
		} else {
			lastErr = err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("HTTP endpoint %s not ready: %w (last error: %v)", rawURL, ctx.Err(), lastErr)
		case <-ticker.C:
		}
	}
}
