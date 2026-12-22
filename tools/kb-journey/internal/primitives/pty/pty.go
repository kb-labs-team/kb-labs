// Package pty adapts the shared github.com/kb-labs/clikit/clitest harness for
// Journey's declarative PTY primitive and pipe-backed unit tests. It owns zero
// process-group/session setup or direct pseudo-terminal syscalls.
package pty

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// DefaultRows is the default terminal row count when Options.Rows is 0.
	DefaultRows uint16 = clitest.DefaultRows
	// DefaultCols is the default terminal column count when Options.Cols is 0.
	DefaultCols uint16 = clitest.DefaultCols
	// DefaultTailBytes bounds the redacted buffer excerpt included in Expect errors.
	DefaultTailBytes = 512
)

var (
	// ErrUnsupported is returned on platforms without POSIX PTY support.
	ErrUnsupported = clitest.ErrUnsupported
	// ErrClosed indicates the PTY session has already been closed.
	ErrClosed = clitest.ErrClosed
	// ErrInvalidMatcher indicates Expect received an unsupported matcher type.
	ErrInvalidMatcher = errors.New("matcher must be string, *regexp.Regexp, or MatcherFunc")
	// ErrInvalidKey indicates Press received a key outside the closed enum.
	ErrInvalidKey = clitest.ErrInvalidKey
)

// ValidKeys returns the closed set of supported Press key names.
var ValidKeys = map[string]clitest.Key{
	"Enter":  clitest.KeyEnter,
	"Escape": clitest.KeyEscape,
	"Up":     clitest.KeyUp,
	"Down":   clitest.KeyDown,
	"Space":  clitest.KeySpace,
	"Tab":    clitest.KeyTab,
	"CtrlC":  clitest.KeyCtrlC,
}

// MatcherFunc inspects unread output starting at the current expect cursor.
// It returns the matched substring, the byte offset immediately after the match
// (relative to the input slice), and whether a match occurred.
type MatcherFunc func(unread string) (match string, end int, ok bool)

// Options configures a PTY or pipe-backed session.
type Options struct {
	Dir          string
	Env          map[string]string
	CompleteEnv  bool
	ExtraSecrets []string
	Rows         uint16
	Cols         uint16
	ArtifactDir  string
	// LineEnding overrides the newline sequence used by SendLine (defaults to "\r" on PTY, "\n" on pipe).
	LineEnding string
}

// ExitResult captures termination status and terminal restoration outcome.
type ExitResult struct {
	ExitCode    int    `json:"exitCode"`
	Signal      string `json:"signal,omitempty"`
	TTYRestored bool   `json:"ttyRestored"`
}

// Session wraps either a real *clitest.Session or a pipe-backed stream pair
// for unit tests.
type Session struct {
	cli        *clitest.Session
	opts       Options
	lineEnding string

	// Pipe-backed state (only populated by NewPipeSession).
	reader    io.ReadCloser
	writer    io.WriteCloser
	mu        sync.Mutex
	rawBuf    strings.Builder
	cursor    int
	outputSeq uint64
	reqSeq    uint64
	notify    chan struct{}
	readErr   error
	eof       bool
	closed    bool
	readDone  chan struct{}
	closeOnce sync.Once
	lastExit  *ExitResult
}

// Start spawns name with args attached to a new POSIX pseudo-terminal via
// github.com/kb-labs/clikit/clitest.
func Start(ctx context.Context, name string, args []string, opts Options) (*Session, error) {
	if strings.TrimSpace(name) == "" {
		return nil, errors.New("pty command name is required")
	}
	if opts.Rows == 0 {
		opts.Rows = DefaultRows
	}
	if opts.Cols == 0 {
		opts.Cols = DefaultCols
	}
	if opts.LineEnding == "" {
		opts.LineEnding = "\r"
	}

	var cmdEnv map[string]string
	if opts.CompleteEnv {
		cmdEnv = copyEnvMap(opts.Env)
	} else if len(opts.Env) > 0 {
		cmdEnv = mergeEnvMaps(os.Environ(), opts.Env)
	}
	redactEnv := opts.Env
	if len(redactEnv) == 0 {
		redactEnv = cmdEnv
	}

	var secrets []string
	secrets = append(secrets, diag.CollectSecrets(redactEnv, opts.ExtraSecrets)...)
	for _, s := range opts.ExtraSecrets {
		if s != "" {
			secrets = append(secrets, s)
		}
	}

	cliSess, err := clitest.Start(ctx, clitest.Command{
		Path: name,
		Args: args,
		Dir:  opts.Dir,
		Env:  cmdEnv,
	}, clitest.Options{
		Rows:        opts.Rows,
		Cols:        opts.Cols,
		Secrets:     secrets,
		ArtifactDir: opts.ArtifactDir,
		Redact: func(s string) string {
			return diag.RedactText(s, redactEnv, opts.ExtraSecrets...)
		},
	})
	if err != nil {
		return nil, fmt.Errorf("start pty command %q: %s", name, diag.RedactText(err.Error(), redactEnv, opts.ExtraSecrets...))
	}

	return &Session{
		cli:        cliSess,
		opts:       opts,
		lineEnding: opts.LineEnding,
	}, nil
}

// NewPipeSession constructs a Session backed by caller-provided reader/writer
// streams for deterministic unit tests without spawning a PTY.
func NewPipeSession(reader io.ReadCloser, writer io.WriteCloser, opts Options) *Session {
	if opts.LineEnding == "" {
		opts.LineEnding = "\n"
	}
	s := &Session{
		opts:       opts,
		lineEnding: opts.LineEnding,
		reader:     reader,
		writer:     writer,
		notify:     make(chan struct{}),
		readDone:   make(chan struct{}),
	}
	if reader != nil {
		go s.readPipeLoop()
	} else {
		s.eof = true
		close(s.readDone)
	}
	return s
}

func (s *Session) readPipeLoop() {
	defer close(s.readDone)
	buf := make([]byte, 4096)
	for {
		n, err := s.reader.Read(buf)
		if n > 0 {
			s.mu.Lock()
			s.rawBuf.Write(buf[:n])
			s.outputSeq++
			ch := s.notify
			s.notify = make(chan struct{})
			close(ch)
			s.mu.Unlock()
		}
		if err != nil {
			s.mu.Lock()
			s.eof = true
			if !errors.Is(err, io.EOF) && !errors.Is(err, os.ErrClosed) && !errors.Is(err, io.ErrClosedPipe) {
				s.readErr = err
			}
			ch := s.notify
			s.notify = make(chan struct{})
			close(ch)
			s.mu.Unlock()
			return
		}
	}
}

// Expect waits until matcher matches unread output after the previous Expect
// cursor, or until ctx is cancelled / EOF is reached.
func (s *Session) Expect(ctx context.Context, matcher any) (string, error) {
	fn, desc, err := compileMatcher(matcher)
	if err != nil {
		return "", err
	}
	if s.cli != nil {
		return s.cli.ExpectUnread(ctx, fn, desc)
	}
	for {
		s.mu.Lock()
		full := s.rawBuf.String()
		unread := ""
		if s.cursor < len(full) {
			unread = full[s.cursor:]
		}
		if match, end, ok := fn(unread); ok {
			if end < 0 {
				end = 0
			}
			if end > len(unread) {
				end = len(unread)
			}
			s.cursor += end
			s.mu.Unlock()
			return match, nil
		}
		eof := s.eof
		readErr := s.readErr
		ch := s.notify
		s.mu.Unlock()

		if eof {
			tail := s.redactedTail(unread)
			if readErr != nil {
				return "", fmt.Errorf("pty expect %s failed on read error (%s); tail=%q", desc, diag.RedactText(readErr.Error(), s.opts.Env, s.opts.ExtraSecrets...), tail)
			}
			return "", fmt.Errorf("pty expect %s reached EOF; tail=%q", desc, tail)
		}

		select {
		case <-ch:
		case <-ctx.Done():
			s.mu.Lock()
			full = s.rawBuf.String()
			rem := ""
			if s.cursor < len(full) {
				rem = full[s.cursor:]
			}
			s.mu.Unlock()
			return "", fmt.Errorf("pty expect %s timed out (%w); tail=%q", desc, ctx.Err(), s.redactedTail(rem))
		}
	}
}

// ExpectString waits until substr appears in unread output.
func (s *Session) ExpectString(ctx context.Context, substr string) (string, error) {
	return s.Expect(ctx, substr)
}

// ExpectRegexp waits until re matches unread output.
func (s *Session) ExpectRegexp(ctx context.Context, re *regexp.Regexp) (string, error) {
	return s.Expect(ctx, re)
}

// WaitFor waits until pattern appears in the normalized visible screen buffer.
// After any input call, fresh output is required before matching.
func (s *Session) WaitFor(ctx context.Context, pattern string) error {
	if s.cli != nil {
		return s.cli.WaitFor(ctx, pattern)
	}
	if pattern == "" {
		return errors.New("pty wait-for: pattern must not be empty")
	}
	for {
		s.mu.Lock()
		seq := s.outputSeq
		req := s.reqSeq
		full := s.rawBuf.String()
		eof := s.eof
		readErr := s.readErr
		ch := s.notify
		s.mu.Unlock()

		if seq >= req && strings.Contains(full, pattern) {
			return nil
		}
		if eof {
			tail := s.redactedTail(full)
			if readErr != nil {
				return fmt.Errorf("pty wait-for %q failed on read error (%s); tail=%q", pattern, diag.RedactText(readErr.Error(), s.opts.Env, s.opts.ExtraSecrets...), tail)
			}
			return fmt.Errorf("pty wait-for %q reached EOF; tail=%q", pattern, tail)
		}
		select {
		case <-ch:
		case <-ctx.Done():
			s.mu.Lock()
			rem := s.rawBuf.String()
			s.mu.Unlock()
			return fmt.Errorf("pty wait-for %q timed out (%w); tail=%q", pattern, ctx.Err(), s.redactedTail(rem))
		}
	}
}

// Send writes public text to the PTY master or pipe writer.
func (s *Session) Send(text string) error {
	if s.cli != nil {
		return s.cli.Type(text)
	}
	s.mu.Lock()
	closed := s.closed
	w := s.writer
	if !closed && w != nil {
		s.reqSeq = s.outputSeq + 1
	}
	s.mu.Unlock()
	if closed || w == nil {
		return ErrClosed
	}
	if _, err := io.WriteString(w, text); err != nil {
		return fmt.Errorf("pty send: %w", err)
	}
	return nil
}

// SendLine writes line followed by the configured line ending ("\r" on real PTY, "\n" on pipe).
func (s *Session) SendLine(line string) error {
	return s.Send(line + s.lineEnding)
}

// TypeSecret registers secret before writing, waits for slave ECHO to be disabled,
// and writes secret without appending Enter.
func (s *Session) TypeSecret(ctx context.Context, secret []byte) error {
	if s.cli == nil {
		return fmt.Errorf("%w: type-secret requires a real PTY session", ErrUnsupported)
	}
	return s.cli.TypeSecret(ctx, secret)
}

// Press sends a named key from the closed ValidKeys enum (including CtrlC).
func (s *Session) Press(key string) error {
	mapped, ok := ValidKeys[key]
	if !ok {
		return fmt.Errorf("%w: %q", ErrInvalidKey, key)
	}
	if s.cli != nil {
		return s.cli.Press(mapped)
	}
	switch mapped {
	case clitest.KeyEnter:
		return s.Send(s.lineEnding)
	case clitest.KeyEscape:
		return s.Send("\x1b")
	case clitest.KeyUp:
		return s.Send("\x1b[A")
	case clitest.KeyDown:
		return s.Send("\x1b[B")
	case clitest.KeySpace:
		return s.Send(" ")
	case clitest.KeyTab:
		return s.Send("\t")
	case clitest.KeyCtrlC:
		return s.Send("\x03")
	default:
		return fmt.Errorf("%w: %q", ErrInvalidKey, key)
	}
}

// WaitContext waits for the child process to exit and returns its structured
// ExitResult (including TTY restoration status). Nonzero exit codes yield a
// nil error from WaitContext so callers can assert on ExitCode explicitly.
func (s *Session) WaitContext(ctx context.Context) (ExitResult, error) {
	if s.cli == nil {
		res := ExitResult{ExitCode: 0, TTYRestored: true}
		s.mu.Lock()
		s.lastExit = &res
		s.mu.Unlock()
		return res, nil
	}
	exit, err := s.cli.Wait(ctx)
	if err != nil {
		return ExitResult{}, err
	}
	restored := s.cli.TTYRestored() == nil
	res := ExitResult{
		ExitCode:    exit.Code,
		Signal:      exit.Signal,
		TTYRestored: restored,
	}
	s.mu.Lock()
	s.lastExit = &res
	s.mu.Unlock()
	return res, nil
}

// Wait preserves the legacy signature: returns nil only when exit code is 0
// and no terminating signal was observed.
func (s *Session) Wait() error {
	res, err := s.WaitContext(context.Background())
	if err != nil {
		return err
	}
	if res.Signal != "" {
		return fmt.Errorf("pty process terminated by signal %s (exitCode=%d)", res.Signal, res.ExitCode)
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("pty process exited with code %d", res.ExitCode)
	}
	return nil
}

// Snapshot writes a redacted visible screen snapshot to ArtifactDir and returns
// the absolute path of the written snapshot file (or "" if recording is disabled).
func (s *Session) Snapshot(name string) (string, error) {
	if s.cli == nil {
		return "", nil
	}
	dir := s.cli.ArtifactDir()
	if dir == "" {
		return "", nil
	}
	relName, err := s.cli.WriteSnapshot(name)
	if err != nil || relName == "" {
		return "", err
	}
	return filepath.Join(dir, relName), nil
}

// CastPath returns the absolute path to the session's redacted session.cast file,
// or "" if artifact recording was not enabled.
func (s *Session) CastPath() string {
	if s.cli == nil {
		return ""
	}
	dir := s.cli.ArtifactDir()
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "session.cast")
}

// Screen returns the current normalized visible screen text with registered
// secrets redacted.
func (s *Session) Screen() string {
	if s.cli != nil {
		return s.cli.Screen()
	}
	return s.Transcript()
}

// Transcript returns the accumulated terminal output redacted through diag.RedactText.
func (s *Session) Transcript() string {
	if s.cli != nil {
		return s.cli.Transcript()
	}
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	return diag.RedactText(raw, s.opts.Env, s.opts.ExtraSecrets...)
}

// AssertNoSecret fails without echoing any secret value if any registered secret
// or caller-provided secret appears in the raw output captured from the session.
func (s *Session) AssertNoSecret(secrets ...string) error {
	if s.cli != nil {
		return s.cli.AssertSecrets(secrets...)
	}
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	for i, secret := range secrets {
		if secret == "" {
			continue
		}
		if strings.Contains(raw, secret) {
			return fmt.Errorf("secret #%d (len=%d) leaked in PTY output", i, len(secret))
		}
	}
	return nil
}

// TTYRestored verifies that slave terminal flags match their initial state.
func (s *Session) TTYRestored() error {
	if s.cli == nil {
		return nil
	}
	return s.cli.TTYRestored()
}

// Close cancels the managed process tree, closes PTY handles, flushes cast
// artifacts, and waits for reader teardown. It is idempotent.
func (s *Session) Close() error {
	if s.cli != nil {
		return s.cli.Close()
	}
	var firstErr error
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()
		if s.writer != nil {
			if err := s.writer.Close(); err != nil && !errors.Is(err, os.ErrClosed) && firstErr == nil {
				firstErr = err
			}
		}
		if s.reader != nil {
			if err := s.reader.Close(); err != nil && !errors.Is(err, os.ErrClosed) && firstErr == nil {
				firstErr = err
			}
		}
		<-s.readDone
	})
	return firstErr
}

func (s *Session) redactedTail(raw string) string {
	if len(raw) > DefaultTailBytes {
		raw = raw[len(raw)-DefaultTailBytes:]
	}
	return diag.RedactText(raw, s.opts.Env, s.opts.ExtraSecrets...)
}

func compileMatcher(matcher any) (MatcherFunc, string, error) {
	switch m := matcher.(type) {
	case string:
		if m == "" {
			return nil, "", fmt.Errorf("%w: empty literal string", ErrInvalidMatcher)
		}
		return func(unread string) (string, int, bool) {
			idx := strings.Index(unread, m)
			if idx < 0 {
				return "", 0, false
			}
			return m, idx + len(m), true
		}, fmt.Sprintf("%q", m), nil
	case *regexp.Regexp:
		if m == nil {
			return nil, "", fmt.Errorf("%w: nil regexp", ErrInvalidMatcher)
		}
		return func(unread string) (string, int, bool) {
			loc := m.FindStringIndex(unread)
			if loc == nil {
				return "", 0, false
			}
			return unread[loc[0]:loc[1]], loc[1], true
		}, fmt.Sprintf("/%s/", m.String()), nil
	case MatcherFunc:
		if m == nil {
			return nil, "", fmt.Errorf("%w: nil MatcherFunc", ErrInvalidMatcher)
		}
		return m, "custom matcher", nil
	case func(string) (string, int, bool):
		if m == nil {
			return nil, "", fmt.Errorf("%w: nil MatcherFunc", ErrInvalidMatcher)
		}
		return MatcherFunc(m), "custom matcher", nil
	default:
		return nil, "", fmt.Errorf("%w: got %T", ErrInvalidMatcher, matcher)
	}
}

func copyEnvMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func mergeEnvMaps(base []string, extra map[string]string) map[string]string {
	m := make(map[string]string, len(base)+len(extra))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	for k, v := range extra {
		m[k] = v
	}
	return m
}
