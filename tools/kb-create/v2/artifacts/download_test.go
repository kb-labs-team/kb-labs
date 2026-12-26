package artifacts

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/contracts"
)

type timeoutTransport struct {
	attempts int
	failures int
}

func (t *timeoutTransport) RoundTrip(*http.Request) (*http.Response, error) {
	t.attempts++
	if t.attempts <= t.failures {
		return nil, &timeoutError{}
	}
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("binary")), Header: make(http.Header)}, nil
}

type timeoutError struct{}

func (*timeoutError) Error() string   { return "timeout" }
func (*timeoutError) Timeout() bool   { return true }
func (*timeoutError) Temporary() bool { return true }

// case: S-284.21
func TestDownloadRetriesTimeoutAndBoundsAttempts(t *testing.T) {
	for _, tc := range []struct {
		failures, attempts int
		wantError          bool
	}{{1, 2, false}, {10, 3, true}} {
		transport := &timeoutTransport{failures: tc.failures}
		data, err := fetchArtifact(&http.Client{Transport: transport}, contracts.Artifact{ID: "kb-create", Kind: "binary"}, "https://fixture.invalid/binary")
		if (err != nil) != tc.wantError || transport.attempts != tc.attempts {
			t.Fatalf("failures=%d: attempts=%d error=%v", tc.failures, transport.attempts, err)
		}
		if !tc.wantError && string(data) != "binary" {
			t.Fatalf("data=%q", data)
		}
		if tc.wantError && !errors.As(err, new(*timeoutError)) {
			t.Fatalf("timeout cause lost: %v", err)
		}
	}
}

func TestDownloadFailureNamesReleaseIndexWhenItOwnsTheURL(t *testing.T) {
	item := contracts.Artifact{ID: "platform", ResolvedFrom: "release-index"}
	err := downloadFailure(item, "https://producer.invalid/platform.tgz", errors.New("unreachable"))
	if !strings.Contains(err.Error(), "release index tarball URL") || strings.Contains(err.Error(), "--registry or npm_config_registry") {
		t.Fatalf("diagnostic does not identify URL owner: %v", err)
	}
}

// case: S-285.21
func TestBinaryFallbackURL(t *testing.T) {
	got, ok := BinaryFallbackURL("https://releases.kblabs.ru/v2.122.0-binaries/kb-create-linux-arm64", "")
	want := DefaultGitHubBinaryBaseURL + "/v2.122.0-binaries/kb-create-linux-arm64"
	if !ok || got != want {
		t.Fatalf("mirror fallback = (%q, %t), want (%q, true)", got, ok, want)
	}
	if _, ok := BinaryFallbackURL(want, ""); ok {
		t.Fatal("GitHub Releases URL must not fall back to itself")
	}
	if _, ok := BinaryFallbackURL("http://127.0.0.1:8080/v2.122.0-binaries/kb-create-linux-arm64", ""); ok {
		t.Fatal("loopback URL must not fall back to public GitHub when fallbackBaseURL is unset")
	}
	if _, ok := BinaryFallbackURL("https://registry.npmjs.org/@kb-labs/pkg/-/pkg-1.0.0.tgz", ""); ok {
		t.Fatal("non-binary URL must not fall back to GitHub Releases")
	}
}

// case: S-285.21
func TestFetchBinaryWithFallbackHTTP404AndChecksum(t *testing.T) {
	const goodBody = "verified-kb-create-binary"
	goodSum := fmt.Sprintf("%x", sha256.Sum256([]byte(goodBody)))

	var fallbackHits int
	fallback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fallbackHits++
		switch r.URL.Path {
		case "/v2.122.0-binaries/kb-create-linux-arm64":
			_, _ = w.Write([]byte(goodBody))
		case "/v2.122.0-binaries/tampered":
			_, _ = w.Write([]byte("tampered-bytes"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer fallback.Close()

	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "server-error") {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		http.NotFound(w, r)
	}))
	defer mirror.Close()

	t.Run("404 falls back and verifies SHA256", func(t *testing.T) {
		fallbackHits = 0
		root := t.TempDir()
		item := contracts.Artifact{
			ID: "kb-create", Kind: "binary",
			ResolvedURL: mirror.URL + "/v2.122.0-binaries/kb-create-linux-arm64",
			SHA256:      goodSum, Target: "kb-create",
		}
		err := (Binaries{
			Root:            root,
			CacheRoot:       filepath.Join(root, "cache"),
			Client:          mirror.Client(),
			FallbackBaseURL: fallback.URL,
		}).Install([]contracts.Artifact{item})
		if err != nil {
			t.Fatalf("expected 404 fallback install to succeed, got: %v", err)
		}
		if fallbackHits != 1 {
			t.Fatalf("fallback hits = %d, want 1", fallbackHits)
		}
	})

	t.Run("tampered fallback bytes fail SHA256 verification", func(t *testing.T) {
		root := t.TempDir()
		item := contracts.Artifact{
			ID: "kb-create", Kind: "binary",
			ResolvedURL: mirror.URL + "/v2.122.0-binaries/tampered",
			SHA256:      goodSum, Target: "kb-create",
		}
		err := (Binaries{
			Root:            root,
			CacheRoot:       filepath.Join(root, "cache"),
			Client:          mirror.Client(),
			FallbackBaseURL: fallback.URL,
		}).Install([]contracts.Artifact{item})
		if err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
			t.Fatalf("expected checksum mismatch on tampered fallback, got: %v", err)
		}
	})

	t.Run("non-404 mirror failure does not fall back", func(t *testing.T) {
		fallbackHits = 0
		item := contracts.Artifact{ID: "kb-create", Kind: "binary"}
		_, _, err := FetchBinaryWithFallback(mirror.Client(), item, mirror.URL+"/v2.122.0-binaries/server-error", fallback.URL)
		if err == nil {
			t.Fatal("expected HTTP 500 error from mirror")
		}
		if fallbackHits != 0 {
			t.Fatalf("expected no fallback on HTTP 500, got %d hits", fallbackHits)
		}
	})
}

func TestNormalizeSourceURLRejectsVersionedBinaryTag(t *testing.T) {
	if _, err := NormalizeSourceURL("https://releases.kblabs.ru/v2.123.0-canary.abc-binaries"); err == nil || !strings.Contains(err.Error(), "base URL") {
		t.Fatalf("expected base URL hint for versioned -binaries suffix, got: %v", err)
	}
	if _, err := NormalizeSourceURL("https://releases.kblabs.ru/binaries-canary"); err == nil || !strings.Contains(err.Error(), "base URL") {
		t.Fatalf("expected base URL hint for binaries- channel segment, got: %v", err)
	}
	for _, valid := range []string{"https://releases.kblabs.ru", "http://127.0.0.1:8080/releases"} {
		got, err := NormalizeSourceURL(valid)
		if err != nil || got != valid {
			t.Fatalf("NormalizeSourceURL(%q) = (%q, %v), want (%q, nil)", valid, got, err, valid)
		}
	}
}
