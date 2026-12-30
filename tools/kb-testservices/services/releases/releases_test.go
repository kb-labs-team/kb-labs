package releases

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-testservices/pool"
)

func TestReleasesServiceDefaultsAndEnv(t *testing.T) {
	svc, err := New(nil)
	if err != nil {
		t.Fatalf("New(nil): %v", err)
	}
	if svc.Kind() != pool.KindReleases {
		t.Fatalf("Kind()=%q, want %q", svc.Kind(), pool.KindReleases)
	}
	if secrets := svc.Secrets(); len(secrets) != 0 {
		t.Fatalf("expected no secrets, got %v", secrets)
	}
	env := svc.Env("http://127.0.0.1:9999/")
	if env["KB_UPDATES_INDEX_URL"] != "http://127.0.0.1:9999/release-index.json" {
		t.Fatalf("unexpected KB_UPDATES_INDEX_URL: %q", env["KB_UPDATES_INDEX_URL"])
	}
	if env["KB_RELEASES_URL"] != "http://127.0.0.1:9999" {
		t.Fatalf("unexpected KB_RELEASES_URL: %q", env["KB_RELEASES_URL"])
	}

	srv := httptest.NewServer(svc.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/release-index.json")
	if err != nil {
		t.Fatalf("GET /release-index.json: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	var payload map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode default index: %v", err)
	}
	if payload["schema"] != "kb.release-index/v1" {
		t.Fatalf("unexpected schema: %v", payload["schema"])
	}

	sigResp, err := http.Get(srv.URL + "/release-index.json.sig")
	if err != nil {
		t.Fatalf("GET /release-index.json.sig: %v", err)
	}
	_ = sigResp.Body.Close()
	if sigResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when signature unset, got %d", sigResp.StatusCode)
	}
}

func TestReleasesServiceLiveSwapAndSignature(t *testing.T) {
	svc, err := New(map[string]any{
		"signature": "ed25519-sig-placeholder\n",
		"index": map[string]any{
			"schema":   "kb.release-index/v1",
			"channels": map[string]string{"stable": "2.10.0"},
			"releases": []any{},
		},
	})
	if err != nil {
		t.Fatalf("New(): %v", err)
	}
	srv := httptest.NewServer(svc.Handler())
	defer srv.Close()

	// Initial index
	resp, err := http.Get(srv.URL + "/release-index.json")
	if err != nil {
		t.Fatalf("GET initial: %v", err)
	}
	var initial struct {
		Channels map[string]string `json:"channels"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&initial)
	_ = resp.Body.Close()
	if initial.Channels["stable"] != "2.10.0" {
		t.Fatalf("initial stable=%q, want 2.10.0", initial.Channels["stable"])
	}

	// Signature endpoint
	sigResp, err := http.Get(srv.URL + "/release-index.json.sig")
	if err != nil {
		t.Fatalf("GET sig: %v", err)
	}
	sigBody, _ := io.ReadAll(sigResp.Body)
	_ = sigResp.Body.Close()
	if sigResp.StatusCode != http.StatusOK || string(sigBody) != "ed25519-sig-placeholder\n" {
		t.Fatalf("unexpected sig response: status=%d body=%q", sigResp.StatusCode, string(sigBody))
	}

	// Live swap
	updater := svc.(pool.ReleasesIndexUpdater)
	if err := updater.SetIndex(`{"schema":"kb.release-index/v1","channels":{"stable":"3.0.0"},"releases":[]}`); err != nil {
		t.Fatalf("SetIndex valid: %v", err)
	}
	resp2, err := http.Get(srv.URL + "/release-index.json")
	if err != nil {
		t.Fatalf("GET swapped: %v", err)
	}
	var swapped struct {
		Channels map[string]string `json:"channels"`
	}
	_ = json.NewDecoder(resp2.Body).Decode(&swapped)
	_ = resp2.Body.Close()
	if swapped.Channels["stable"] != "3.0.0" {
		t.Fatalf("swapped stable=%q, want 3.0.0", swapped.Channels["stable"])
	}

	// Invalid JSON rejected without corrupting current state
	for _, bad := range []any{"", "not-json", "[]", "null"} {
		if err := updater.SetIndex(bad); err == nil {
			t.Fatalf("expected SetIndex(%v) to fail", bad)
		}
	}
	resp3, err := http.Get(srv.URL + "/release-index.json")
	if err != nil {
		t.Fatalf("GET after invalid swap: %v", err)
	}
	var after struct {
		Channels map[string]string `json:"channels"`
	}
	_ = json.NewDecoder(resp3.Body).Decode(&after)
	_ = resp3.Body.Close()
	if after.Channels["stable"] != "3.0.0" {
		t.Fatalf("index corrupted after invalid SetIndex: %q", after.Channels["stable"])
	}
}

func TestReleasesServiceStaticRootAndTraversalGuard(t *testing.T) {
	dir := t.TempDir()
	nested := filepath.Join(dir, "v2")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nested, "notes.txt"), []byte("hello release"), 0o600); err != nil {
		t.Fatalf("write file: %v", err)
	}
	outside := filepath.Join(filepath.Dir(dir), "secret.txt")
	_ = os.WriteFile(outside, []byte("top-secret"), 0o600)
	defer func() { _ = os.Remove(outside) }()

	svc, err := New(map[string]any{"rootDir": dir})
	if err != nil {
		t.Fatalf("New(rootDir): %v", err)
	}
	srv := httptest.NewServer(svc.Handler())
	defer srv.Close()

	okResp, err := http.Get(srv.URL + "/v2/notes.txt")
	if err != nil {
		t.Fatalf("GET valid static file: %v", err)
	}
	body, _ := io.ReadAll(okResp.Body)
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || string(body) != "hello release" {
		t.Fatalf("static file response: status=%d body=%q", okResp.StatusCode, string(body))
	}

	// Direct handler traversal test (net/http client normalizes .. before send)
	req := httptest.NewRequest(http.MethodGet, "/../secret.txt", nil)
	rec := httptest.NewRecorder()
	svc.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on path traversal, got %d", rec.Code)
	}

	dirResp := httptest.NewRecorder()
	svc.Handler().ServeHTTP(dirResp, httptest.NewRequest(http.MethodGet, "/v2", nil))
	if dirResp.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for directory listing, got %d", dirResp.Code)
	}
}
