package netproxy

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"syscall"
	"testing"
	"time"
)

func canUseLoopback(t *testing.T) (bool, string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return false, "listen blocked: " + err.Error()
		}
		t.Fatalf("probe loopback bind: %v", err)
	}
	defer func() { _ = ln.Close() }()

	done := make(chan struct{})
	go func() {
		defer close(done)
		if c, err := ln.Accept(); err == nil {
			_ = c.Close()
		}
	}()
	conn, err := net.DialTimeout("tcp", ln.Addr().String(), 200*time.Millisecond)
	if err != nil {
		_ = ln.Close()
		<-done
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			return false, "dial blocked: " + err.Error()
		}
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return false, "loopback dial timed out (sandbox network isolation): " + err.Error()
		}
		t.Fatalf("probe loopback dial: %v", err)
	}
	_ = conn.Close()
	<-done
	return true, ""
}

func TestRoundTripperFaultsOfflineDelayAndCapture(t *testing.T) {
	upstream, _ := url.Parse("http://upstream.local")
	secret := "proxy-secret-token-xyz123"
	upstreamRT := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Status:     "200 OK",
			Header:     http.Header{"X-Upstream": []string{"ok"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true,"path":"` + r.URL.Path + `"}`)),
			Request:    r,
		}, nil
	})

	p := New(Options{
		Upstream:     upstream,
		Transport:    upstreamRT,
		MaxCaptures:  3,
		ExtraSecrets: []string{secret},
	})
	client := &http.Client{Transport: p.RoundTripper()}

	// Once fault rule returns 503 on first call, then forwards to upstream.
	p.AddFault(FaultRule{
		Name:      "flake-once",
		Method:    http.MethodGet,
		PathExact: "/api/items",
		Status:    http.StatusServiceUnavailable,
		Body:      `{"error":"busy"}`,
		Headers:   map[string]string{"Retry-After": "1"},
		Once:      true,
	})

	resp1, err := client.Get("http://proxy.local/api/items")
	if err != nil {
		t.Fatalf("first GET: %v", err)
	}
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusServiceUnavailable || resp1.Header.Get("Retry-After") != "1" {
		t.Fatalf("expected injected 503 with Retry-After, got %d %v", resp1.StatusCode, resp1.Header)
	}

	req2, _ := http.NewRequest(http.MethodGet, "http://proxy.local/api/items", nil)
	req2.Header.Set("Authorization", "Bearer "+secret)
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("second GET: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("expected upstream 200 after Once exhausted, got %d", resp2.StatusCode)
	}

	// Offline mode rejects upstream calls.
	p.SetOffline(true)
	resp3, err := client.Get("http://proxy.local/api/other")
	if err != nil {
		t.Fatalf("offline GET: %v", err)
	}
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected offline 503, got %d", resp3.StatusCode)
	}
	p.SetOffline(false)

	// Drop fault returns ErrDropped.
	p.AddFault(FaultRule{Name: "drop-it", PathPrefix: "/drop", Drop: true, Count: 1})
	if _, err := client.Get("http://proxy.local/drop/me"); !errors.Is(err, ErrDropped) {
		t.Fatalf("expected ErrDropped, got %v", err)
	}

	// Bounded ring keeps last 3 captures.
	if p.RawCount() != 3 {
		t.Fatalf("expected bounded RawCount=3, got %d", p.RawCount())
	}

	// Redacted view must not contain secret.
	caps := p.Captures()
	for _, c := range caps {
		if strings.Contains(c.RequestHeaders.Get("Authorization"), secret) {
			t.Errorf("Captures() leaked Authorization secret: %v", c.RequestHeaders)
		}
	}

	// AssertNoSecret must detect secret in raw captures without echoing it.
	if err := p.AssertNoSecret(secret); err == nil {
		t.Fatal("AssertNoSecret must detect leaked header secret")
	} else if strings.Contains(err.Error(), secret) {
		t.Errorf("AssertNoSecret error leaked secret: %v", err)
	}
	if err := p.AssertNoSecret("completely-absent-secret"); err != nil {
		t.Errorf("AssertNoSecret unexpected failure: %v", err)
	}
}

func TestRoundTripperDelayRespectsContext(t *testing.T) {
	p := New(Options{})
	p.AddFault(FaultRule{Name: "slow", PathPrefix: "/slow", Delay: 5 * time.Second, Status: http.StatusOK})
	client := &http.Client{Transport: p.RoundTripper()}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://proxy.local/slow", nil)
	if _, err := client.Do(req); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}
}

func TestWaitHTTPReadyWithRoundTripper(t *testing.T) {
	calls := 0
	client := &http.Client{
		Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
			calls++
			code := http.StatusServiceUnavailable
			if calls >= 2 {
				code = http.StatusOK
			}
			return &http.Response{
				StatusCode: code,
				Body:       io.NopCloser(strings.NewReader("")),
				Header:     make(http.Header),
			}, nil
		}),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := WaitHTTPReady(ctx, "http://service.local/health", client); err != nil {
		t.Fatalf("WaitHTTPReady: %v", err)
	}
	if calls != 2 {
		t.Errorf("expected 2 calls, got %d", calls)
	}
}

func TestServeHTTPInjectedStatusOfflineAndDrop(t *testing.T) {
	p := New(Options{})
	p.AddFault(FaultRule{Name: "rate-limit", Method: http.MethodPost, PathExact: "/api/run", Status: http.StatusTooManyRequests, Body: `{"error":"limited"}`, Headers: map[string]string{"Retry-After": "2"}, Once: true})

	// Status injection.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "http://proxy.local/api/run", strings.NewReader(`{}`))
	p.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") != "2" {
		t.Fatalf("expected 429 with Retry-After, got %d %v", rec.Code, rec.Header())
	}

	// Offline mode.
	p.SetOffline(true)
	rec2 := httptest.NewRecorder()
	p.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "http://proxy.local/api/run", nil))
	if rec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected offline 503, got %d", rec2.Code)
	}
	p.SetOffline(false)

	// Non-hijackable drop falls back to http.ErrAbortHandler.
	p.AddFault(FaultRule{Name: "abort", PathExact: "/abort", Drop: true, Once: true})
	var panicked any
	func() {
		defer func() { panicked = recover() }()
		p.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "http://proxy.local/abort", nil))
	}()
	if panicked != http.ErrAbortHandler {
		t.Fatalf("expected http.ErrAbortHandler, got %v", panicked)
	}

	port, err := AllocateFreePort()
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("sandbox blocks AllocateFreePort: %v", err)
		}
		t.Fatalf("AllocateFreePort: %v", err)
	}
	if port <= 0 {
		t.Fatalf("invalid port: %d", port)
	}
}

func TestLoopbackProxyDropAndWebSocket(t *testing.T) {
	if ok, reason := canUseLoopback(t); !ok {
		t.Skipf("sandbox blocks loopback TCP: %s", reason)
	}

	port, err := AllocateFreePort()
	if err != nil {
		t.Fatalf("AllocateFreePort: %v", err)
	}
	if port <= 0 {
		t.Fatalf("invalid port: %d", port)
	}

	// Start minimal echo upstream supporting both HTTP GET and raw WS upgrade echo.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen upstream: %v", err)
	}
	defer func() { _ = ln.Close() }()

	upSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isWebSocketUpgrade(r) {
				hj, ok := w.(http.Hijacker)
				if !ok {
					http.Error(w, "no hijack", http.StatusInternalServerError)
					return
				}
				conn, rw, err := hj.Hijack()
				if err != nil {
					return
				}
				defer func() { _ = conn.Close() }()
				_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
				_ = rw.Flush()
				_, _ = io.Copy(conn, rw)
				return
			}
			_, _ = io.WriteString(w, "hello-from-upstream")
		}),
	}
	go func() { _ = upSrv.Serve(ln) }()
	defer func() { _ = upSrv.Close() }()

	upURL, _ := url.Parse("http://" + ln.Addr().String())
	p := New(Options{Upstream: upURL})
	proxyURL, err := p.StartLocal()
	if err != nil {
		t.Fatalf("StartLocal: %v", err)
	}
	defer func() { _ = p.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := WaitTCP(ctx, p.Addr()); err != nil {
		t.Fatalf("WaitTCP: %v", err)
	}
	if err := WaitHTTPReady(ctx, proxyURL+"/ping", nil); err != nil {
		t.Fatalf("WaitHTTPReady: %v", err)
	}

	// Test abrupt TCP drop fault.
	p.AddFault(FaultRule{Name: "hard-drop", PathExact: "/drop", Drop: true, Once: true})
	if resp, err := http.Get(proxyURL + "/drop"); err == nil {
		_ = resp.Body.Close()
		t.Fatalf("expected connection drop error, got status %d", resp.StatusCode)
	}

	// Test WebSocket upgrade tunneling & bidirectional echo.
	conn, err := net.DialTimeout("tcp", p.Addr(), 2*time.Second)
	if err != nil {
		t.Fatalf("dial ws proxy: %v", err)
	}
	defer func() { _ = conn.Close() }()
	_, _ = io.WriteString(conn, "GET /ws HTTP/1.1\r\nHost: "+p.Addr()+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101 upgrade response, got %q err=%v", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil || line == "\r\n" {
			break
		}
	}
	_, _ = io.WriteString(conn, "ping-ws")
	buf := make([]byte, 7)
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatalf("read ws echo: %v", err)
	}
	if string(buf) != "ping-ws" {
		t.Fatalf("ws echo=%q, want ping-ws", string(buf))
	}
}
