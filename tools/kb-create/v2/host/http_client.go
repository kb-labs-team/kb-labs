package host

import (
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func newLoopbackHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: loopbackBypassTransport(),
	}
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
