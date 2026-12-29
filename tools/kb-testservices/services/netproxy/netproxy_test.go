package netproxy

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kb-labs/kb-testservices/pool"
)

func TestNetProxyForwardingAndValidation(t *testing.T) {
	if _, err := New(nil); err == nil {
		t.Fatalf("expected error on missing upstream")
	}
	if _, err := New(map[string]any{"upstream": "ftp://example.com"}); err == nil {
		t.Fatalf("expected error on non-http scheme")
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Upstream", "ok")
		_, _ = io.WriteString(w, "proxied:"+r.URL.Path)
	}))
	defer upstream.Close()

	pool.RegisterFactory(pool.KindNetProxy, New)
	p := pool.New()
	defer func() { _ = p.CloseAll(context.Background()) }()

	info, err := p.Acquire(context.Background(), pool.InstanceSpec{
		Kind:   pool.KindNetProxy,
		Config: map[string]any{"upstream": upstream.URL},
	})
	if err != nil {
		t.Fatalf("acquire netproxy: %v", err)
	}
	if info.Env["UPSTREAM_PROXY_URL"] != info.URL {
		t.Fatalf("unexpected env: %+v", info.Env)
	}

	resp, err := http.Get(info.URL + "/ping")
	if err != nil {
		t.Fatalf("proxy get failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("X-Upstream") != "ok" || string(body) != "proxied:/ping" {
		t.Fatalf("unexpected proxy response: %d %q %+v", resp.StatusCode, string(body), resp.Header)
	}

	// Verify fault injection wraps proxy.
	if err := p.SetFaults(info.ID, []pool.FaultRule{{Status: 502, Body: "bad gw", Once: true}}); err != nil {
		t.Fatalf("set faults: %v", err)
	}
	resp2, err := http.Get(info.URL + "/ping")
	if err != nil {
		t.Fatalf("proxy fault get failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != 502 {
		t.Fatalf("expected 502 fault, got %d", resp2.StatusCode)
	}
}
