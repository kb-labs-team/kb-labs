package cache

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type mockS3Server struct {
	server    *httptest.Server
	mu        sync.Mutex
	objects   map[string][]byte
	encodings map[string]string
	putCount  atomic.Int64
	getCount  atomic.Int64
}

func newMockS3Server(t *testing.T) *mockS3Server {
	t.Helper()
	m := &mockS3Server{
		objects:   make(map[string][]byte),
		encodings: make(map[string]string),
	}
	m.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodHead:
			m.mu.Lock()
			_, ok := m.objects[r.URL.Path]
			m.mu.Unlock()
			if ok {
				w.WriteHeader(http.StatusOK)
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		case http.MethodGet:
			m.getCount.Add(1)
			m.mu.Lock()
			data, ok := m.objects[r.URL.Path]
			enc := m.encodings[r.URL.Path]
			m.mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if enc != "" {
				w.Header().Set("Content-Encoding", enc)
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodPut:
			m.putCount.Add(1)
			data, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			m.mu.Lock()
			m.objects[r.URL.Path] = data
			m.encodings[r.URL.Path] = r.Header.Get("Content-Encoding")
			m.mu.Unlock()
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(m.server.Close)
	return m
}

func newTestS3Backend(t *testing.T, endpoint, mode string) *S3Backend {
	t.Helper()
	cfg := RemoteConfig{
		Endpoint:  endpoint,
		Bucket:    "test-bucket",
		Prefix:    "kb-devkit/v1",
		Region:    "auto",
		Mode:      mode,
		PathStyle: true,
	}
	if mode == "rw" {
		cfg.AccessKey = "TEST_KEY"
		cfg.SecretKey = "TEST_SECRET"
	}
	b, err := NewS3Backend(cfg)
	if err != nil {
		t.Fatalf("NewS3Backend(%s): %v", mode, err)
	}
	return b
}

func TestTieredStoreReadOnlyPopulatesLocalAndSkipsPut(t *testing.T) {
	mock := newMockS3Server(t)
	payload := []byte("#!/bin/sh\necho hi\n")
	sum := sha256.Sum256(payload)
	sha := hex.EncodeToString(sum[:])

	remotePath := "/test-bucket/kb-devkit/v1/objects/" + sha[:2] + "/" + sha[2:]
	mock.objects[remotePath] = payload

	local, err := NewLocalStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	ro := newTestS3Backend(t, mock.server.URL, "ro")
	tiered := NewTieredObjectStore(local, ro, false)

	if local.Has(sha) {
		t.Fatalf("expected local miss initially")
	}
	if !tiered.Has(sha) {
		t.Fatalf("expected tiered hit from remote")
	}

	dest := filepath.Join(t.TempDir(), "bin", "tool.sh")
	if err := tiered.RestoreFile(sha, dest, 0o755); err != nil {
		t.Fatalf("RestoreFile: %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("restored content mismatch: %q err=%v", got, err)
	}
	info, err := os.Stat(dest)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if info.Mode().Perm() != 0o755 {
		t.Fatalf("mode = %o, want 0755", info.Mode().Perm())
	}
	if !local.Has(sha) {
		t.Fatalf("expected remote hit to populate local store")
	}

	// Subsequent read must serve from local without hitting remote again.
	getsBefore := mock.getCount.Load()
	rc, err := tiered.Get(sha)
	if err != nil {
		t.Fatalf("second Get: %v", err)
	}
	_ = rc.Close()
	if mock.getCount.Load() != getsBefore {
		t.Fatalf("expected local cache hit on second Get")
	}

	// Put in ro mode stores locally only — 0 PUT requests to remote.
	newData := []byte("local only content")
	newSHA, err := tiered.Put(bytes.NewReader(newData))
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if !local.Has(newSHA) {
		t.Fatalf("expected local store to contain Put object")
	}
	if mock.putCount.Load() != 0 {
		t.Fatalf("expected 0 PUT requests in ro mode, got %d", mock.putCount.Load())
	}
}

func TestTieredStoreReadWriteCrossMachineHit(t *testing.T) {
	mock := newMockS3Server(t)

	// Writer machine stores object + manifest in rw mode.
	writerRoot := t.TempDir()
	writerLocal, err := NewLocalStore(writerRoot)
	if err != nil {
		t.Fatalf("writer NewLocalStore: %v", err)
	}
	writerRemote := newTestS3Backend(t, mock.server.URL, "rw")
	writerObjects := NewTieredObjectStore(writerLocal, writerRemote, true)
	writerManifests := NewManifestStore(writerRoot)
	writerManifests.SetRemote(writerRemote, true)

	artifactPath := filepath.Join(t.TempDir(), "index.js")
	artifact := []byte(strings.Repeat("export const answer = 42;\n", 40))
	if err := os.WriteFile(artifactPath, artifact, 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	sha, err := writerObjects.PutFile(artifactPath)
	if err != nil {
		t.Fatalf("PutFile: %v", err)
	}
	if mock.putCount.Load() != 1 {
		t.Fatalf("expected 1 remote PUT for object, got %d", mock.putCount.Load())
	}
	remoteObjPath := "/test-bucket/kb-devkit/v1/objects/" + sha[:2] + "/" + sha[2:]
	mock.mu.Lock()
	wireObj := mock.objects[remoteObjPath]
	wireEnc := mock.encodings[remoteObjPath]
	mock.mu.Unlock()
	if wireEnc != "gzip" || len(wireObj) >= len(artifact) {
		t.Fatalf("expected gzipped remote object smaller than raw: enc=%q wire=%d raw=%d", wireEnc, len(wireObj), len(artifact))
	}

	// Storing the same object again must skip redundant upload via remote.Has.
	sha2, err := writerObjects.Put(bytes.NewReader(artifact))
	if err != nil || sha2 != sha {
		t.Fatalf("second Put: sha=%s err=%v", sha2, err)
	}
	if mock.putCount.Load() != 1 {
		t.Fatalf("expected dedup to skip second PUT, got %d", mock.putCount.Load())
	}

	mode := uint32(0o644)
	m := &Manifest{
		InputHash: "deadbeef1234",
		ExitCode:  0,
		Stdout:    "built ok",
		Elapsed:   "12ms",
		Outputs:   []OutputRef{{Path: "dist/index.js", Object: sha, Mode: &mode}},
	}
	if err := writerManifests.Put("@kb-labs/core", "build", m); err != nil {
		t.Fatalf("writer manifest Put: %v", err)
	}
	if mock.putCount.Load() != 2 {
		t.Fatalf("expected 2 remote PUTs (object + manifest), got %d", mock.putCount.Load())
	}

	// Fresh second machine gets instant cache hit on both manifest and object.
	readerRoot := t.TempDir()
	readerLocal, err := NewLocalStore(readerRoot)
	if err != nil {
		t.Fatalf("reader NewLocalStore: %v", err)
	}
	readerRemote := newTestS3Backend(t, mock.server.URL, "ro")
	readerObjects := NewTieredObjectStore(readerLocal, readerRemote, false)
	readerManifests := NewManifestStore(readerRoot)
	readerManifests.SetRemote(readerRemote, false)

	gotManifest, ok := readerManifests.Get("@kb-labs/core", "build", "deadbeef1234")
	if !ok {
		t.Fatalf("expected remote manifest hit")
	}
	if gotManifest.Stdout != "built ok" || len(gotManifest.Outputs) != 1 || gotManifest.Outputs[0].Object != sha {
		t.Fatalf("unexpected manifest: %+v", gotManifest)
	}
	// Manifest should now be persisted locally.
	readerLocalOnly := NewManifestStore(readerRoot)
	if _, ok := readerLocalOnly.Get("@kb-labs/core", "build", "deadbeef1234"); !ok {
		t.Fatalf("expected remote manifest to populate local store")
	}

	dest := filepath.Join(t.TempDir(), "dist", "index.js")
	if err := readerObjects.RestoreFile(sha, dest, os.FileMode(*gotManifest.Outputs[0].Mode)); err != nil {
		t.Fatalf("reader RestoreFile: %v", err)
	}
	gotData, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(gotData, artifact) {
		t.Fatalf("restored artifact mismatch: %q err=%v", gotData, err)
	}
}

func TestTieredStoreRejectsCorruptedRemoteBlob(t *testing.T) {
	mock := newMockS3Server(t)
	good := []byte("authentic content")
	sum := sha256.Sum256(good)
	sha := hex.EncodeToString(sum[:])

	remotePath := "/test-bucket/kb-devkit/v1/objects/" + sha[:2] + "/" + sha[2:]
	mock.objects[remotePath] = []byte("TAMPERED content!")

	root := t.TempDir()
	local, err := NewLocalStore(root)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	tiered := NewTieredObjectStore(local, newTestS3Backend(t, mock.server.URL, "ro"), false)

	if _, err := tiered.Get(sha); err == nil || !strings.Contains(err.Error(), "integrity mismatch") {
		t.Fatalf("expected integrity mismatch error on Get, got %v", err)
	}
	if local.Has(sha) {
		t.Fatalf("corrupted blob must not be stored locally")
	}

	dest := filepath.Join(t.TempDir(), "out.js")
	if err := tiered.RestoreFile(sha, dest, 0o644); err == nil {
		t.Fatalf("expected integrity error on RestoreFile")
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("corrupted blob must not be written to dest")
	}
	if local.Has(sha) {
		t.Fatalf("corrupted blob must not be committed locally after RestoreFile")
	}
	entries, err := os.ReadDir(filepath.Join(root, "tmp"))
	if err != nil {
		t.Fatalf("ReadDir tmp: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected temp staging file to be cleaned up, found %d entries", len(entries))
	}
}

func TestManifestStoreRejectsMismatchedRemoteInputHashAndInvalidJSON(t *testing.T) {
	mock := newMockS3Server(t)
	badManifest, _ := json.Marshal(Manifest{
		InputHash: "wrong-hash",
		ExitCode:  0,
	})
	mock.objects["/test-bucket/kb-devkit/v1/tasks/acme__app/build/expected-hash.json"] = badManifest
	mock.objects["/test-bucket/kb-devkit/v1/tasks/acme__app/build/corrupt-json.json"] = []byte("{not json")

	root := t.TempDir()
	ms := NewManifestStore(root)
	ms.SetRemote(newTestS3Backend(t, mock.server.URL, "ro"), false)

	if _, ok := ms.Get("@acme/app", "build", "expected-hash"); ok {
		t.Fatalf("expected mismatched InputHash manifest to be rejected")
	}
	localOnly := NewManifestStore(root)
	if _, ok := localOnly.Get("@acme/app", "build", "expected-hash"); ok {
		t.Fatalf("mismatched manifest must not be cached locally")
	}
	if _, ok := ms.Get("@acme/app", "build", "corrupt-json"); ok {
		t.Fatalf("expected invalid JSON manifest to be rejected")
	}
}

func TestTieredStoreFailOpenOnRemote500AndUnreachable(t *testing.T) {
	srv500 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv500.Close()

	// Closed server yields immediate connection-refused errors.
	closedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	closedURL := closedSrv.URL
	closedSrv.Close()

	for name, endpoint := range map[string]string{
		"http-500":    srv500.URL,
		"unreachable": closedURL,
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			local, err := NewLocalStore(root)
			if err != nil {
				t.Fatalf("NewLocalStore: %v", err)
			}
			remote := newTestS3Backend(t, endpoint, "rw")
			tiered := NewTieredObjectStore(local, remote, true)
			ms := NewManifestStore(root)
			ms.SetRemote(remote, true)

			if tiered.Has("0123456789abcdef") {
				t.Fatalf("expected Has to fail open to false")
			}
			if _, ok := ms.Get("@acme/pkg", "build", "missing"); ok {
				t.Fatalf("expected manifest Get to fail open to miss")
			}
			sha, err := tiered.Put(bytes.NewReader([]byte("still works locally")))
			if err != nil {
				t.Fatalf("Put must succeed locally when remote fails: %v", err)
			}
			if !local.Has(sha) {
				t.Fatalf("expected object saved locally")
			}
			if err := ms.Put("@acme/pkg", "build", &Manifest{InputHash: "h1", ExitCode: 0}); err != nil {
				t.Fatalf("manifest Put must succeed locally when remote fails: %v", err)
			}
		})
	}
}
