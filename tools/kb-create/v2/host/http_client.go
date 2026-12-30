package host

import (
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// DefaultControlHTTPTimeout ensures the control client never times out before
// the host's 1500ms global active-work deadline completes.
const DefaultControlHTTPTimeout = 5 * time.Second

func newLoopbackHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: loopbackBypassTransport(),
	}
}

func newControlHTTPClient(timeout time.Duration) *http.Client {
	if timeout < DefaultControlHTTPTimeout {
		timeout = DefaultControlHTTPTimeout
	}
	client := newLoopbackHTTPClient(timeout)
	// Control requests must never follow redirects; shutdown confirmation
	// requires HTTP 200 directly from the original loopback endpoint.
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return client
}

func loopbackBypassTransport() *http.Transport {
	var transport *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		transport = base.Clone()
	} else {
		transport = &http.Transport{}
	}
	transport.Proxy = proxyExcludingLoopback
	return transport
}

func proxyExcludingLoopback(req *http.Request) (*url.URL, error) {
	return proxyExcludingLoopbackWith(http.ProxyFromEnvironment, req)
}

func proxyExcludingLoopbackWith(fallback func(*http.Request) (*url.URL, error), req *http.Request) (*url.URL, error) {
	if req != nil && req.URL != nil && isLoopbackHost(req.URL.Hostname()) {
		return nil, nil
	}
	return fallback(req)
}

func isLoopbackHost(host string) bool {
	normalized := strings.TrimSuffix(strings.ToLower(host), ".")
	if normalized == "localhost" || strings.HasSuffix(normalized, ".localhost") {
		return true
	}
	ip := net.ParseIP(normalized)
	return ip != nil && ip.IsLoopback()
}
