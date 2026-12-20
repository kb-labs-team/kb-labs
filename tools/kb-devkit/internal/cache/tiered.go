package cache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// TieredObjectStore layers a LocalStore in front of a RemoteBackend.
// Reads check local first and fall back to remote, verifying the SHA256 digest
// before populating local storage. When writeThrough is true, local writes are
// also uploaded to remote on a best-effort (fail-open) basis.
type TieredObjectStore struct {
	local        *LocalStore
	remote       RemoteBackend
	writeThrough bool
}

var _ ObjectStore = (*TieredObjectStore)(nil)

// NewTieredObjectStore wraps local with remote. If remote is nil, all operations
// behave identically to local.
func NewTieredObjectStore(local *LocalStore, remote RemoteBackend, writeThrough bool) *TieredObjectStore {
	return &TieredObjectStore{
		local:        local,
		remote:       remote,
		writeThrough: writeThrough,
	}
}

func objectKey(sha256hex string) string {
	if len(sha256hex) < 4 {
		return "objects/" + sha256hex
	}
	return "objects/" + sha256hex[:2] + "/" + sha256hex[2:]
}

func shortHash(sha256hex string) string {
	if len(sha256hex) > 8 {
		return sha256hex[:8]
	}
	return sha256hex
}

// Has reports whether the object exists locally or in the remote tier.
// Remote errors fail open and return false.
func (s *TieredObjectStore) Has(sha256hex string) bool {
	if s.local.Has(sha256hex) {
		return true
	}
	if s.remote == nil {
		return false
	}
	return s.remote.Has(context.Background(), objectKey(sha256hex))
}

// Get returns a reader for sha256hex, downloading and verifying it from remote
// into local storage on a local miss.
func (s *TieredObjectStore) Get(sha256hex string) (io.ReadCloser, error) {
	if s.local.Has(sha256hex) || s.remote == nil {
		return s.local.Get(sha256hex)
	}
	if err := s.fetchToLocal(sha256hex); err != nil {
		return nil, err
	}
	return s.local.Get(sha256hex)
}

// RestoreFile restores sha256hex to destPath with mode, populating local storage
// from remote (with SHA256 verification) on a local miss.
func (s *TieredObjectStore) RestoreFile(sha256hex, destPath string, mode os.FileMode) error {
	if !s.local.Has(sha256hex) && s.remote != nil {
		if err := s.fetchToLocal(sha256hex); err != nil {
			return err
		}
	}
	return s.local.RestoreFile(sha256hex, destPath, mode)
}

// Put stores r locally and, when writeThrough is enabled, uploads the object to
// remote on a best-effort (fail-open) basis.
func (s *TieredObjectStore) Put(r io.Reader) (string, error) {
	sha, err := s.local.Put(r)
	if err != nil {
		return "", err
	}
	s.uploadFromLocal(sha)
	return sha, nil
}

// PutFile stores path locally and, when writeThrough is enabled, uploads the
// object to remote on a best-effort (fail-open) basis.
func (s *TieredObjectStore) PutFile(path string) (string, error) {
	sha, err := s.local.PutFile(path)
	if err != nil {
		return "", err
	}
	s.uploadFromLocal(sha)
	return sha, nil
}

func (s *TieredObjectStore) fetchToLocal(sha256hex string) error {
	rc, err := s.remote.Get(context.Background(), objectKey(sha256hex))
	if err != nil {
		return fmt.Errorf("cache remote get %s: %w", shortHash(sha256hex), err)
	}
	defer rc.Close()

	tmpDir := filepath.Join(s.local.root, "tmp")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return fmt.Errorf("cache stage dir: %w", err)
	}
	tmp, err := os.CreateTemp(tmpDir, "remote-obj-")
	if err != nil {
		return fmt.Errorf("cache stage: %w", err)
	}
	tmpPath := tmp.Name()

	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmp, h), rc); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("cache remote read %s: %w", shortHash(sha256hex), err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("cache remote close %s: %w", shortHash(sha256hex), err)
	}

	got := hex.EncodeToString(h.Sum(nil))
	if got != sha256hex {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("cache remote integrity mismatch for %s: got %s", shortHash(sha256hex), shortHash(got))
	}

	if s.local.Has(sha256hex) {
		_ = os.Remove(tmpPath)
		return nil
	}

	dest := s.local.objectPath(sha256hex)
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("cache commit %s: %w", shortHash(sha256hex), err)
	}
	return nil
}

func (s *TieredObjectStore) uploadFromLocal(sha256hex string) {
	if !s.writeThrough || s.remote == nil {
		return
	}
	key := objectKey(sha256hex)
	if s.remote.Has(context.Background(), key) {
		return
	}
	f, err := os.Open(s.local.objectPath(sha256hex))
	if err != nil {
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return
	}
	// Fail-open: never break local builds if the remote upload fails.
	_ = s.remote.Put(context.Background(), key, f, info.Size())
}
