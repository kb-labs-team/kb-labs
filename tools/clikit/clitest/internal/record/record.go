// Package record writes output-only asciinema v2 recordings and redacted
// checkpoint screen snapshots. Raw secrets are never written to disk.
package record

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type header struct {
	Version   int   `json:"version"`
	Width     int   `json:"width"`
	Height    int   `json:"height"`
	Timestamp int64 `json:"timestamp"`
}

// Policy supplies dynamic redaction and maximum secret length so secrets
// registered after session startup are handled across read chunk boundaries.
type Policy struct {
	Redact       func(string) string
	MaxSecretLen func() int
}

// Recorder writes an output-only asciinema v2 cast file and redacted snapshots.
type Recorder struct {
	mu         sync.Mutex
	dir        string
	file       *os.File
	startedAt  time.Time
	policy     Policy
	pending    string
	suppressed bool
	closed     bool
}

// New creates a recorder writing session.cast and snapshots inside dir.
// If dir is empty, it returns (nil, nil).
func New(dir string, cols, rows int, policy Policy) (*Recorder, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create artifact dir: %w", err)
	}
	castPath := filepath.Join(dir, "session.cast")
	f, err := os.OpenFile(castPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open session.cast: %w", err)
	}
	now := time.Now()
	hdr := header{
		Version:   2,
		Width:     cols,
		Height:    rows,
		Timestamp: now.Unix(),
	}
	line, err := json.Marshal(hdr)
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("marshal cast header: %w", err)
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("write cast header: %w", err)
	}
	return &Recorder{
		dir:       dir,
		file:      f,
		startedAt: now,
		policy:    policy,
	}, nil
}

// SetSuppressed disables persisting output frames while sensitive input is in
// flight. Suppressed data is discarded rather than buffered.
func (r *Recorder) SetSuppressed(suppressed bool) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if suppressed && !r.suppressed {
		r.flushLocked(true)
	}
	r.suppressed = suppressed
}

// RecordOutput buffers raw terminal output across chunk boundaries, redacts it,
// and emits output-only ("o") asciinema v2 events.
func (r *Recorder) RecordOutput(raw string) error {
	if r == nil || raw == "" {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.file == nil {
		return nil
	}
	if r.suppressed {
		return nil
	}
	r.pending += raw
	return r.flushLocked(false)
}

// Flush forces any held-back bytes to be redacted and written to session.cast.
func (r *Recorder) Flush() error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.file == nil {
		return nil
	}
	return r.flushLocked(true)
}

// Dir returns the artifact directory configured for this recorder, or empty if disabled.
func (r *Recorder) Dir() string {
	if r == nil {
		return ""
	}
	return r.dir
}

// WriteSnapshot writes a sanitized, redacted visible screen snapshot to dir and
// returns its relative filename.
func (r *Recorder) WriteSnapshot(name, screenText string) (string, error) {
	if r == nil {
		return "", nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return "", fmt.Errorf("recorder is closed")
	}
	safeName := sanitizeName(name) + ".txt"
	redacted := r.applyRedact(screenText)
	fullPath := filepath.Join(r.dir, safeName)
	if err := os.WriteFile(fullPath, []byte(redacted), 0o600); err != nil {
		return "", fmt.Errorf("write snapshot %s: %w", safeName, err)
	}
	return safeName, nil
}

// Close flushes remaining redacted output and closes session.cast.
func (r *Recorder) Close() error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return nil
	}
	flushErr := r.flushLocked(true)
	r.closed = true
	var closeErr error
	if r.file != nil {
		closeErr = r.file.Close()
		r.file = nil
	}
	if flushErr != nil {
		return flushErr
	}
	return closeErr
}

func (r *Recorder) flushLocked(flushAll bool) error {
	if r.pending == "" || r.file == nil {
		return nil
	}
	// Redact the full pending buffer first so split secrets spanning the
	// holdback boundary are caught and replaced immediately.
	redacted := r.applyRedact(r.pending)
	holdback := 0
	if !flushAll && r.policy.MaxSecretLen != nil {
		if m := r.policy.MaxSecretLen(); m > 1 {
			holdback = m - 1
		}
	}
	if holdback > 0 {
		// Wait until enough bytes accumulate so a partial secret prefix at the
		// tail is never emitted before the remaining chunk arrives.
		if len(redacted) <= holdback {
			r.pending = redacted
			return nil
		}
		emit := redacted[:len(redacted)-holdback]
		r.pending = redacted[len(redacted)-holdback:]
		return r.emitEventLocked(emit)
	}
	r.pending = ""
	return r.emitEventLocked(redacted)
}

func (r *Recorder) emitEventLocked(data string) error {
	if data == "" {
		return nil
	}
	elapsed := time.Since(r.startedAt).Seconds()
	event := [3]any{elapsed, "o", data}
	line, err := json.Marshal(event)
	if err != nil {
		return fmt.Errorf("marshal cast event: %w", err)
	}
	if _, err := r.file.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("write cast event: %w", err)
	}
	return nil
}

func (r *Recorder) applyRedact(s string) string {
	if r.policy.Redact == nil {
		return s
	}
	return r.policy.Redact(s)
}

func sanitizeName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return "snapshot"
	}
	var sb strings.Builder
	for _, ch := range name {
		switch {
		case ch >= 'a' && ch <= 'z', ch >= 'A' && ch <= 'Z', ch >= '0' && ch <= '9', ch == '-', ch == '_', ch == '.':
			sb.WriteRune(ch)
		default:
			sb.WriteByte('-')
		}
	}
	out := strings.Trim(sb.String(), ".-")
	if out == "" {
		return "snapshot"
	}
	return out
}
