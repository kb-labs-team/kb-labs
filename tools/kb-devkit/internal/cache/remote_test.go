package cache

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRemoteConfigFromEnvDefaultsAndOverrides(t *testing.T) {
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_ENDPOINT", "https://r2.example.com/")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_BUCKET", "/build-cache/")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_PREFIX", "")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_REGION", "")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_MODE", "")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_ACCESS_KEY", "")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_SECRET_KEY", "")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_PATH_STYLE", "")

	cfg := RemoteConfigFromEnv()
	if cfg.Endpoint != "https://r2.example.com" {
		t.Fatalf("endpoint = %q", cfg.Endpoint)
	}
	if cfg.Bucket != "build-cache" {
		t.Fatalf("bucket = %q", cfg.Bucket)
	}
	if cfg.Prefix != "kb-devkit/v1" {
		t.Fatalf("default prefix = %q, want kb-devkit/v1", cfg.Prefix)
	}
	if cfg.Region != "auto" {
		t.Fatalf("default region = %q, want auto", cfg.Region)
	}
	if cfg.Mode != "ro" {
		t.Fatalf("default mode = %q, want ro", cfg.Mode)
	}
	if !cfg.PathStyle {
		t.Fatalf("default PathStyle = false, want true")
	}
	if !cfg.Enabled() || cfg.WriteThrough() {
		t.Fatalf("unexpected enabled=%t writeThrough=%t", cfg.Enabled(), cfg.WriteThrough())
	}

	t.Setenv("KB_DEVKIT_REMOTE_CACHE_PREFIX", "/custom/v2/")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_REGION", "eu-central-1")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_MODE", "RW")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_PATH_STYLE", "false")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_ACCESS_KEY", "AKIA_TEST_ID")
	t.Setenv("KB_DEVKIT_REMOTE_CACHE_SECRET_KEY", "SECRET_TEST_VALUE")

	cfg = RemoteConfigFromEnv()
	if cfg.Prefix != "custom/v2" || cfg.Region != "eu-central-1" || cfg.Mode != "rw" || cfg.PathStyle {
		t.Fatalf("unexpected override config: %s", cfg.String())
	}
	if !cfg.Enabled() || !cfg.WriteThrough() {
		t.Fatalf("expected enabled and writeThrough in rw mode")
	}
	if strings.Contains(cfg.String(), "AKIA_TEST_ID") || strings.Contains(cfg.String(), "SECRET_TEST_VALUE") {
		t.Fatalf("RemoteConfig.String() leaked credentials: %s", cfg.String())
	}

	t.Setenv("KB_DEVKIT_REMOTE_CACHE_MODE", "off")
	cfg = RemoteConfigFromEnv()
	if cfg.Enabled() || cfg.WriteThrough() {
		t.Fatalf("expected disabled in off mode")
	}
}

func TestNewS3BackendValidationAndSecretHygiene(t *testing.T) {
	const secret = "super-secret-do-not-leak-98765"
	const access = "access-key-do-not-leak-12345"

	cases := []struct {
		name string
		cfg  RemoteConfig
	}{
		{
			name: "missing endpoint",
			cfg:  RemoteConfig{Bucket: "b", Mode: "ro"},
		},
		{
			name: "invalid scheme",
			cfg:  RemoteConfig{Endpoint: "ftp://example.com", Bucket: "b", Mode: "ro"},
		},
		{
			name: "missing bucket",
			cfg:  RemoteConfig{Endpoint: "https://example.com", Mode: "ro"},
		},
		{
			name: "invalid mode",
			cfg:  RemoteConfig{Endpoint: "https://example.com", Bucket: "b", Mode: "admin", AccessKey: access, SecretKey: secret},
		},
		{
			name: "only access key set",
			cfg:  RemoteConfig{Endpoint: "https://example.com", Bucket: "b", Mode: "ro", AccessKey: access},
		},
		{
			name: "only secret key set",
			cfg:  RemoteConfig{Endpoint: "https://example.com", Bucket: "b", Mode: "ro", SecretKey: secret},
		},
		{
			name: "rw without credentials",
			cfg:  RemoteConfig{Endpoint: "https://example.com", Bucket: "b", Mode: "rw"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := NewS3Backend(tc.cfg)
			if err == nil {
				t.Fatalf("expected error")
			}
			if strings.Contains(err.Error(), secret) || strings.Contains(err.Error(), access) {
				t.Fatalf("error leaked credentials: %v", err)
			}
		})
	}
}

func TestS3BackendSigV4DeterminismAndHeaders(t *testing.T) {
	fixedTime := time.Date(2026, 12, 20, 17, 30, 0, 0, time.UTC)
	const accessKey = "TESTACCESSKEY123"
	const secretKey = "TESTSECRETKEY456789"
	const region = "auto"

	backend, err := NewS3Backend(RemoteConfig{
		Endpoint:  "https://acct.r2.cloudflarestorage.com",
		Bucket:    "kb-cache",
		Prefix:    "kb-devkit/v1",
		Region:    region,
		Mode:      "rw",
		AccessKey: accessKey,
		SecretKey: secretKey,
		PathStyle: true,
	})
	if err != nil {
		t.Fatalf("NewS3Backend: %v", err)
	}
	backend.now = func() time.Time { return fixedTime }

	payload := []byte("hello remote cas")
	sum := sha256.Sum256(payload)
	payloadHash := hex.EncodeToString(sum[:])

	makeReq := func() *http.Request {
		u, err := backend.objectURL("objects/ab/cdef012345")
		if err != nil {
			t.Fatalf("objectURL: %v", err)
		}
		if u.Path != "/kb-cache/kb-devkit/v1/objects/ab/cdef012345" {
			t.Fatalf("unexpected path: %q", u.Path)
		}
		req, err := http.NewRequest(http.MethodPut, u.String(), bytes.NewReader(payload))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		backend.signRequest(req, payloadHash)
		return req
	}

	req1 := makeReq()
	req2 := makeReq()

	auth1 := req1.Header.Get("Authorization")
	auth2 := req2.Header.Get("Authorization")
	if auth1 == "" || auth1 != auth2 {
		t.Fatalf("expected deterministic non-empty Authorization header, got %q vs %q", auth1, auth2)
	}
	if req1.Header.Get("x-amz-date") != "20261220T173000Z" {
		t.Fatalf("unexpected x-amz-date: %q", req1.Header.Get("x-amz-date"))
	}
	if req1.Header.Get("x-amz-content-sha256") != payloadHash {
		t.Fatalf("unexpected x-amz-content-sha256: %q", req1.Header.Get("x-amz-content-sha256"))
	}
	if strings.Contains(auth1, secretKey) {
		t.Fatalf("Authorization header leaked secret key")
	}

	// Independently verify AWS SigV4 signature calculation.
	scope := "20261220/auto/s3/aws4_request"
	canonicalHeaders := "host:acct.r2.cloudflarestorage.com\n" +
		"x-amz-content-sha256:" + payloadHash + "\n" +
		"x-amz-date:20261220T173000Z\n"
	canonicalReq := strings.Join([]string{
		"PUT",
		"/kb-cache/kb-devkit/v1/objects/ab/cdef012345",
		"",
		canonicalHeaders,
		"host;x-amz-content-sha256;x-amz-date",
		payloadHash,
	}, "\n")
	crHash := sha256.Sum256([]byte(canonicalReq))
	sts := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		"20261220T173000Z",
		scope,
		hex.EncodeToString(crHash[:]),
	}, "\n")
	expectedSig := hex.EncodeToString(hmacSHA256(deriveSigningKey(secretKey, "20261220", region, "s3"), sts))
	expectedAuth := "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope + ", SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=" + expectedSig
	if auth1 != expectedAuth {
		t.Fatalf("sigv4 mismatch:\n got: %s\nwant: %s", auth1, expectedAuth)
	}
}

func TestS3BackendVirtualHostedURLAndQueryEncoding(t *testing.T) {
	backend, err := NewS3Backend(RemoteConfig{
		Endpoint:  "https://s3.us-east-1.amazonaws.com",
		Bucket:    "my-bucket",
		Prefix:    "kb-devkit/v1",
		Region:    "us-east-1",
		Mode:      "ro",
		PathStyle: false,
	})
	if err != nil {
		t.Fatalf("NewS3Backend: %v", err)
	}
	u, err := backend.objectURL("tasks/acme__core/build/hash.json")
	if err != nil {
		t.Fatalf("objectURL: %v", err)
	}
	if u.Host != "my-bucket.s3.us-east-1.amazonaws.com" {
		t.Fatalf("host = %q", u.Host)
	}
	if u.Path != "/kb-devkit/v1/tasks/acme__core/build/hash.json" {
		t.Fatalf("path = %q", u.Path)
	}
	if got := canonicalURI("/bucket/a b/c~d/@scope"); got != "/bucket/a%20b/c~d/%40scope" {
		t.Fatalf("canonicalURI = %q", got)
	}
	q := map[string][]string{"b": {"2", "1"}, "a z": {"v/1"}}
	if got := canonicalQueryString(q); got != "a%20z=v%2F1&b=1&b=2" {
		t.Fatalf("canonicalQueryString = %q", got)
	}
}

func TestS3BackendRoundTripAndUnsignedRO(t *testing.T) {
	const accessKey = "MOCK_ACCESS"
	const secretKey = "MOCK_SECRET"
	var mu sync.Mutex
	objects := make(map[string][]byte)
	encodings := make(map[string]string)
	var lastAuth string
	var lastMethod string
	var lastPutContentEnc string
	var lastPutContentLen int64
	var lastPutWireSize int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		lastMethod = r.Method
		lastAuth = r.Header.Get("Authorization")
		switch r.Method {
		case http.MethodHead:
			if _, ok := objects[r.URL.Path]; ok {
				w.WriteHeader(http.StatusOK)
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		case http.MethodGet:
			data, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if enc := encodings[r.URL.Path]; enc != "" {
				w.Header().Set("Content-Encoding", enc)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodPut:
			if !strings.HasPrefix(lastAuth, "AWS4-HMAC-SHA256 ") {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			data, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			sum := sha256.Sum256(data)
			if r.Header.Get("x-amz-content-sha256") != hex.EncodeToString(sum[:]) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			lastPutContentEnc = r.Header.Get("Content-Encoding")
			lastPutContentLen = r.ContentLength
			lastPutWireSize = len(data)
			objects[r.URL.Path] = data
			encodings[r.URL.Path] = lastPutContentEnc
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	rw, err := NewS3Backend(RemoteConfig{
		Endpoint:  srv.URL,
		Bucket:    "cache-bucket",
		Prefix:    "kb-devkit/v1",
		Region:    "auto",
		Mode:      "rw",
		AccessKey: accessKey,
		SecretKey: secretKey,
		PathStyle: true,
	})
	if err != nil {
		t.Fatalf("NewS3Backend rw: %v", err)
	}

	ctx := context.Background()
	content := []byte(strings.Repeat("compiled js artifact ", 64))
	key := "objects/aa/bbcc"
	if rw.Has(ctx, key) {
		t.Fatalf("expected missing before Put")
	}
	if err := rw.Put(ctx, key, bytes.NewReader(content), int64(len(content))); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if !rw.Has(ctx, key) {
		t.Fatalf("expected present after Put")
	}

	mu.Lock()
	if lastPutContentEnc != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip on PUT, got %q", lastPutContentEnc)
	}
	if lastPutWireSize >= len(content) || lastPutContentLen != int64(lastPutWireSize) {
		t.Fatalf("expected compressed wire body smaller than raw: wire=%d contentLen=%d raw=%d", lastPutWireSize, lastPutContentLen, len(content))
	}
	mu.Unlock()

	// Unsigned public mirror RO client must read without Authorization header and gunzip transparently.
	ro, err := NewS3Backend(RemoteConfig{
		Endpoint:  srv.URL,
		Bucket:    "cache-bucket",
		Prefix:    "kb-devkit/v1",
		Region:    "auto",
		Mode:      "ro",
		PathStyle: true,
	})
	if err != nil {
		t.Fatalf("NewS3Backend ro: %v", err)
	}
	rc, err := ro.Get(ctx, key)
	if err != nil {
		t.Fatalf("ro Get: %v", err)
	}
	got, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("ro Get content mismatch: len=%d want=%d err=%v", len(got), len(content), err)
	}
	mu.Lock()
	if lastMethod != http.MethodGet || lastAuth != "" {
		t.Fatalf("expected unsigned GET, got method=%q auth=%q", lastMethod, lastAuth)
	}
	mu.Unlock()

	// Gzipped object served without Content-Encoding header must still gunzip via magic bytes.
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	magicPayload := []byte("magic-byte-gzip-object")
	if _, err := gw.Write(magicPayload); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	mu.Lock()
	objects["/cache-bucket/kb-devkit/v1/objects/cc/magic"] = gzBuf.Bytes()
	encodings["/cache-bucket/kb-devkit/v1/objects/cc/magic"] = ""
	// Uncompressed legacy object must be returned verbatim.
	legacyPayload := []byte("legacy uncompressed artifact")
	objects["/cache-bucket/kb-devkit/v1/objects/dd/legacy"] = legacyPayload
	encodings["/cache-bucket/kb-devkit/v1/objects/dd/legacy"] = ""
	mu.Unlock()

	rcMagic, err := ro.Get(ctx, "objects/cc/magic")
	if err != nil {
		t.Fatalf("magic Get: %v", err)
	}
	gotMagic, err := io.ReadAll(rcMagic)
	_ = rcMagic.Close()
	if err != nil || !bytes.Equal(gotMagic, magicPayload) {
		t.Fatalf("magic Get = %q, want %q, err = %v", gotMagic, magicPayload, err)
	}

	rcLegacy, err := ro.Get(ctx, "objects/dd/legacy")
	if err != nil {
		t.Fatalf("legacy Get: %v", err)
	}
	gotLegacy, err := io.ReadAll(rcLegacy)
	_ = rcLegacy.Close()
	if err != nil || !bytes.Equal(gotLegacy, legacyPayload) {
		t.Fatalf("legacy Get = %q, want %q, err = %v", gotLegacy, legacyPayload, err)
	}

	// Empty object stays raw (no Content-Encoding header).
	if err := rw.Put(ctx, "objects/ee/empty", bytes.NewReader(nil), 0); err != nil {
		t.Fatalf("empty Put: %v", err)
	}
	mu.Lock()
	emptyEnc := encodings["/cache-bucket/kb-devkit/v1/objects/ee/empty"]
	emptyLen := len(objects["/cache-bucket/kb-devkit/v1/objects/ee/empty"])
	mu.Unlock()
	if emptyEnc != "" || emptyLen != 0 {
		t.Fatalf("expected empty object uncompressed (enc=%q, len=%d)", emptyEnc, emptyLen)
	}
	rcEmpty, err := ro.Get(ctx, "objects/ee/empty")
	if err != nil {
		t.Fatalf("empty Get: %v", err)
	}
	gotEmpty, err := io.ReadAll(rcEmpty)
	_ = rcEmpty.Close()
	if err != nil || len(gotEmpty) != 0 {
		t.Fatalf("empty Get = %q, err = %v", gotEmpty, err)
	}

	if err := ro.Put(ctx, key, bytes.NewReader(content), int64(len(content))); err == nil {
		t.Fatalf("expected Put error in ro mode")
	}
}

func TestS3BackendErrorNeverLeaksCredentials(t *testing.T) {
	const accessKey = "LEAK_CHECK_ACCESS_777"
	const secretKey = "LEAK_CHECK_SECRET_888"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("internal error"))
	}))
	defer srv.Close()

	b, err := NewS3Backend(RemoteConfig{
		Endpoint:  srv.URL,
		Bucket:    "cache",
		Prefix:    "kb-devkit/v1",
		Mode:      "rw",
		AccessKey: accessKey,
		SecretKey: secretKey,
		PathStyle: true,
	})
	if err != nil {
		t.Fatalf("NewS3Backend: %v", err)
	}

	_, err = b.Get(context.Background(), "objects/aa/bb")
	if err == nil || strings.Contains(err.Error(), accessKey) || strings.Contains(err.Error(), secretKey) {
		t.Fatalf("Get error invalid or leaked secret: %v", err)
	}
	err = b.Put(context.Background(), "objects/aa/bb", bytes.NewReader([]byte("x")), 1)
	if err == nil || strings.Contains(err.Error(), accessKey) || strings.Contains(err.Error(), secretKey) {
		t.Fatalf("Put error invalid or leaked secret: %v", err)
	}
}
