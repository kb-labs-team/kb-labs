package releases

import (
	"bytes"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/kb-labs/kb-testservices/pool"
)

const defaultIndexJSON = `{"schema":"kb.release-index/v1","channels":{"stable":"0.0.0"},"releases":[]}`

// Service implements an external static release catalog HTTP server serving
// /release-index.json, optional /release-index.json.sig, and optional files
// beneath a configured rootDir.
type Service struct {
	mu        sync.RWMutex
	indexJSON []byte
	signature string
	rootDir   string
}

// New constructs a releases catalog service from config:
//   - index: inline JSON object, JSON string, or raw JSON bytes for /release-index.json
//   - indexPath: path to a release-index.json file on disk
//   - signature: optional Ed25519 signature text served at /release-index.json.sig
//   - rootDir: optional directory of release artifacts served read-only with traversal protection
func New(cfg map[string]any) (pool.Service, error) {
	s := &Service{
		indexJSON: []byte(defaultIndexJSON),
	}

	if sig, ok := cfg["signature"].(string); ok {
		s.signature = sig
	}

	if rawRoot, ok := cfg["rootDir"].(string); ok && strings.TrimSpace(rawRoot) != "" {
		absRoot, err := filepath.Abs(strings.TrimSpace(rawRoot))
		if err != nil {
			return nil, fmt.Errorf("resolve releases rootDir %q: %w", rawRoot, err)
		}
		info, err := os.Stat(absRoot)
		if err != nil || !info.IsDir() {
			return nil, fmt.Errorf("releases rootDir %q must be an existing directory", rawRoot)
		}
		s.rootDir = absRoot
	}

	if rawPath, ok := cfg["indexPath"].(string); ok && strings.TrimSpace(rawPath) != "" {
		data, err := os.ReadFile(strings.TrimSpace(rawPath))
		if err != nil {
			return nil, fmt.Errorf("read releases indexPath %q: %w", rawPath, err)
		}
		if err := s.SetIndex(data); err != nil {
			return nil, fmt.Errorf("invalid releases indexPath %q: %w", rawPath, err)
		}
	}

	if rawIndex, exists := cfg["index"]; exists && rawIndex != nil {
		if err := s.SetIndex(rawIndex); err != nil {
			return nil, fmt.Errorf("invalid releases config.index: %w", err)
		}
	}

	return s, nil
}

func (s *Service) Kind() pool.ServiceKind { return pool.KindReleases }
func (s *Service) Handler() http.Handler  { return http.HandlerFunc(s.serveHTTP) }
func (s *Service) Secrets() []string      { return nil }

func (s *Service) Env(baseURL string) map[string]string {
	clean := strings.TrimRight(baseURL, "/")
	return map[string]string{
		"KB_UPDATES_INDEX_URL": clean + "/release-index.json",
		"KB_RELEASES_URL":      clean,
	}
}

// SetIndex validates index as a JSON object and swaps the bytes served at
// /release-index.json atomically.
func (s *Service) SetIndex(index any) error {
	var raw []byte
	switch v := index.(type) {
	case []byte:
		raw = bytes.TrimSpace(v)
	case json.RawMessage:
		raw = bytes.TrimSpace(v)
	case string:
		raw = []byte(strings.TrimSpace(v))
	default:
		encoded, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("marshal release index: %w", err)
		}
		raw = encoded
	}
	if len(raw) == 0 {
		return fmt.Errorf("release index JSON must not be empty")
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return fmt.Errorf("release index must be a valid JSON object: %w", err)
	}
	if obj == nil {
		return fmt.Errorf("release index must be a JSON object, got null")
	}
	normalized := make([]byte, len(raw))
	copy(normalized, raw)

	s.mu.Lock()
	s.indexJSON = normalized
	s.mu.Unlock()
	return nil
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	switch r.URL.Path {
	case "/release-index.json":
		s.mu.RLock()
		payload := append([]byte(nil), s.indexJSON...)
		s.mu.RUnlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write(payload)
		}
		return

	case "/release-index.json.sig":
		s.mu.RLock()
		sig := s.signature
		s.mu.RUnlock()
		if sig == "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(sig))
		}
		return
	}

	if s.rootDir == "" {
		http.NotFound(w, r)
		return
	}

	s.serveStaticFile(w, r)
}

func (s *Service) serveStaticFile(w http.ResponseWriter, r *http.Request) {
	reqPath := r.URL.Path
	if strings.Contains(reqPath, "\x00") || strings.Contains(reqPath, "\\") {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	rel := strings.TrimPrefix(reqPath, "/")
	if rel == "" {
		http.NotFound(w, r)
		return
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == ".." {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
	}

	target := filepath.Join(s.rootDir, filepath.FromSlash(rel))
	cleanRoot := filepath.Clean(s.rootDir)
	cleanTarget := filepath.Clean(target)
	if cleanTarget != cleanRoot && !strings.HasPrefix(cleanTarget, cleanRoot+string(filepath.Separator)) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	info, err := os.Stat(cleanTarget)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}

	if ext := filepath.Ext(cleanTarget); ext != "" {
		if ct := mime.TypeByExtension(ext); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
	}
	http.ServeFile(w, r, cleanTarget)
}
