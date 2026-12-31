package host

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
)

// case: S-391.2
func TestProxyExcludingLoopbackBypassesLoopbackAndRespectsRemoteProxy(t *testing.T) {
	proxyURL, err := url.Parse("http://127.0.0.1:8888")
	if err != nil {
		t.Fatal(err)
	}
	var fallbackCalls int
	fallback := func(_ *http.Request) (*url.URL, error) {
		fallbackCalls++
		return proxyURL, nil
	}

	loopbackURLs := []string{
		"http://127.0.0.1:4000/health",
		"http://localhost:4000/health",
		"http://localhost.:4000/health",
		"http://sub.localhost:4000/health",
		"http://[::1]:4000/health",
	}
	for _, target := range loopbackURLs {
		req, err := http.NewRequest(http.MethodGet, target, nil)
		if err != nil {
			t.Fatalf("new request %s: %v", target, err)
		}
		got, err := proxyExcludingLoopbackWith(fallback, req)
		if err != nil {
			t.Fatalf("proxyExcludingLoopbackWith(%s) error: %v", target, err)
		}
		if got != nil {
			t.Fatalf("proxyExcludingLoopbackWith(%s) = %q, want nil", target, got.String())
		}
	}
	if fallbackCalls != 0 {
		t.Fatalf("loopback requests called fallback proxy %d times, want 0", fallbackCalls)
	}

	for _, target := range []string{"http://example.com/pkg", "https://example.com/pkg"} {
		req, err := http.NewRequest(http.MethodGet, target, nil)
		if err != nil {
			t.Fatalf("new request %s: %v", target, err)
		}
		got, err := proxyExcludingLoopbackWith(fallback, req)
		if err != nil {
			t.Fatalf("proxyExcludingLoopbackWith(%s) error: %v", target, err)
		}
		if got == nil || got.String() != proxyURL.String() {
			t.Fatalf("proxyExcludingLoopbackWith(%s) = %v, want %s", target, got, proxyURL.String())
		}
	}
	if fallbackCalls != 2 {
		t.Fatalf("remote requests called fallback proxy %d times, want 2", fallbackCalls)
	}
}

// case: S-391.2
func TestProcessRunnerLoopbackProbesBypassProxy(t *testing.T) {
	closedListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedProxyURL := "http://" + closedListener.Addr().String()
	_ = closedListener.Close()

	var proxyHits atomic.Int64
	recordingProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxyHits.Add(1)
		http.Error(w, "loopback request must not use proxy", http.StatusBadGateway)
	}))
	defer recordingProxy.Close()

	var serverURL string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(contracts.HostActiveWorkAddressHeader, serverURL)
			_, _ = w.Write([]byte(`{"data":{}}`))
		case "/v1/active-work":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer backend.Close()
	serverURL = backend.URL

	runner := &ProcessRunner{ControlCredential: "test-control-token"}

	t.Run("closed proxy port", func(t *testing.T) {
		t.Setenv("HTTP_PROXY", closedProxyURL)
		t.Setenv("HTTPS_PROXY", closedProxyURL)
		t.Setenv("http_proxy", closedProxyURL)
		t.Setenv("https_proxy", closedProxyURL)
		t.Setenv("NO_PROXY", "")
		t.Setenv("no_proxy", "")

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		for _, healthURL := range []string{backend.URL + "/health", strings.Replace(backend.URL, "127.0.0.1", "localhost", 1) + "/health"} {
			probe := runner.probeURL(ctx, healthURL)
			if !probe.Healthy {
				t.Fatalf("probeURL(%s) failed with closed proxy %s: %+v", healthURL, closedProxyURL, probe)
			}
		}
		if _, err := runner.QueryActiveWork(ctx); err != nil {
			t.Fatalf("QueryActiveWork(%s) failed with closed proxy %s: %v", runner.ControlAddress, closedProxyURL, err)
		}
	})

	t.Run("recording proxy sees zero loopback requests", func(t *testing.T) {
		t.Setenv("HTTP_PROXY", recordingProxy.URL)
		t.Setenv("HTTPS_PROXY", recordingProxy.URL)
		t.Setenv("http_proxy", recordingProxy.URL)
		t.Setenv("https_proxy", recordingProxy.URL)
		t.Setenv("NO_PROXY", "")
		t.Setenv("no_proxy", "")

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		probe := runner.probeURL(ctx, backend.URL+"/health")
		if !probe.Healthy {
			t.Fatalf("probeURL failed with recording proxy: %+v", probe)
		}
		if _, err := runner.QueryActiveWork(ctx); err != nil {
			t.Fatalf("QueryActiveWork failed with recording proxy: %v", err)
		}
		if hits := proxyHits.Load(); hits != 0 {
			t.Fatalf("recording proxy intercepted %d loopback requests, want 0", hits)
		}
	})

	t.Run("ipv6 loopback probe bypasses proxy", func(t *testing.T) {
		v6Listener, err := net.Listen("tcp6", "[::1]:0")
		if err != nil {
			t.Skipf("IPv6 loopback unavailable: %v", err)
		}
		v6Server := httptest.NewUnstartedServer(backend.Config.Handler)
		v6Server.Listener = v6Listener
		v6Server.Start()
		defer v6Server.Close()
		serverURL = v6Server.URL

		t.Setenv("HTTP_PROXY", closedProxyURL)
		t.Setenv("HTTPS_PROXY", closedProxyURL)
		t.Setenv("http_proxy", closedProxyURL)
		t.Setenv("https_proxy", closedProxyURL)
		t.Setenv("NO_PROXY", "")
		t.Setenv("no_proxy", "")

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		probe := runner.probeURL(ctx, v6Server.URL+"/health")
		if !probe.Healthy {
			t.Fatalf("IPv6 probeURL(%s) failed with closed proxy: %+v", v6Server.URL, probe)
		}
		if _, err := runner.QueryActiveWork(ctx); err != nil {
			t.Fatalf("IPv6 QueryActiveWork(%s) failed with closed proxy: %v", runner.ControlAddress, err)
		}
	})
}

// case: S-468.7
func TestControlHTTPClientTimeoutIsAtLeastFiveSeconds(t *testing.T) {
	if DefaultControlHTTPTimeout < 5*time.Second {
		t.Fatalf("DefaultControlHTTPTimeout = %v, want >= 5s", DefaultControlHTTPTimeout)
	}
	client := newControlHTTPClient(500 * time.Millisecond)
	if client.Timeout < 5*time.Second {
		t.Fatalf("newControlHTTPClient timeout = %v, want >= 5s", client.Timeout)
	}
	runner := &ProcessRunner{}
	if got := runner.controlClient().Timeout; got < 5*time.Second {
		t.Fatalf("ProcessRunner controlClient timeout = %v, want >= 5s", got)
	}
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()
	resp, err := client.Post(redirector.URL, "application/json", nil)
	if err != nil {
		t.Fatalf("redirect probe failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("control client followed redirect: status=%d, want 307", resp.StatusCode)
	}
}
