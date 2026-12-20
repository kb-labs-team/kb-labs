// Package pty provides a pure-Go POSIX pseudo-terminal harness for driving
// interactive CLIs with deadline-driven expectations and redacted transcripts.
package pty

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"

	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// DefaultRows is the default terminal row count when Options.Rows is 0.
	DefaultRows uint16 = 24
	// DefaultCols is the default terminal column count when Options.Cols is 0.
	DefaultCols uint16 = 80
	// DefaultTailBytes bounds the redacted buffer excerpt included in Expect errors.
	DefaultTailBytes = 512
)

var (
	// ErrUnsupported is returned on platforms without POSIX PTY support.
	ErrUnsupported = errors.New("pty is not supported on this platform")
	// ErrClosed indicates the PTY session has already been closed.
	ErrClosed = errors.New("pty session is closed")
	// ErrInvalidMatcher indicates Expect received an unsupported matcher type.
	ErrInvalidMatcher = errors.New("matcher must be string, *regexp.Regexp, or MatcherFunc")
)

// MatcherFunc inspects unread output starting at the current expect cursor.
// It returns the matched substring, the byte offset immediately after the match
// (relative to the input slice), and whether a match occurred.
type MatcherFunc func(unread string) (match string, end int, ok bool)

// Options configures a PTY session.
type Options struct {
	Dir          string
	Env          map[string]string
	ExtraSecrets []string
	Rows         uint16
	Cols         uint16
	// LineEnding overrides the newline sequence used by SendLine (defaults to "\r").
	LineEnding string
}

// Session manages an interactive child process (or a pipe-backed test stream)
// with concurrent buffered reading, deadline-driven Expect, and redacted transcripts.
type Session struct {
	cmd        *exec.Cmd
	master     io.ReadWriteCloser
	reader     io.ReadCloser
	writer     io.WriteCloser
	opts       Options
	processGrp bool
	lineEnding string

	mu        sync.Mutex
	rawBuf    strings.Builder
	cursor    int
	notify    chan struct{}
	readErr   error
	eof       bool
	closed    bool
	waitOnce  sync.Once
	waitErr   error
	waitDone  chan struct{}
	readDone  chan struct{}
	closeOnce sync.Once
	cancel    context.CancelFunc
}

// Start spawns cmd with args attached to a new POSIX pseudo-terminal.
// On platforms without PTY support it returns ErrUnsupported.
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

	master, slave, err := openPTY(opts.Rows, opts.Cols)
	if err != nil {
		return nil, err
	}

	runCtx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(runCtx, name, args...)
	if opts.Dir != "" {
		cmd.Dir = opts.Dir
	}
	if len(opts.Env) > 0 {
		cmd.Env = mergeEnv(os.Environ(), opts.Env)
	}
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = sysProcAttr()

	if err := cmd.Start(); err != nil {
		cancel()
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("start pty command %q: %s", name, diag.RedactText(err.Error(), opts.Env, opts.ExtraSecrets...))
	}
	// Close slave in parent so master reads observe EOF/EIO when the child exits.
	_ = slave.Close()

	s := newSession(cmd, master, master, master, opts, true, cancel)
	return s, nil
}

// NewPipeSession constructs a Session backed by caller-provided reader/writer
// streams (and an optional *exec.Cmd). It uses the exact same matcher, broadcast,
// transcript redaction, and cleanup logic as a real PTY session.
func NewPipeSession(reader io.ReadCloser, writer io.WriteCloser, opts Options) *Session {
	if opts.LineEnding == "" {
		opts.LineEnding = "\n"
	}
	_, cancel := context.WithCancel(context.Background())
	return newSession(nil, nil, reader, writer, opts, false, cancel)
}

func newSession(
	cmd *exec.Cmd,
	master io.ReadWriteCloser,
	reader io.ReadCloser,
	writer io.WriteCloser,
	opts Options,
	processGrp bool,
	cancel context.CancelFunc,
) *Session {
	s := &Session{
		cmd:        cmd,
		master:     master,
		reader:     reader,
		writer:     writer,
		opts:       opts,
		processGrp: processGrp,
		lineEnding: opts.LineEnding,
		notify:     make(chan struct{}),
		waitDone:   make(chan struct{}),
		readDone:   make(chan struct{}),
		cancel:     cancel,
	}
	if cmd == nil {
		close(s.waitDone)
	}
	if reader != nil {
		go s.readLoop()
	} else {
		s.eof = true
		close(s.readDone)
	}
	return s
}

func (s *Session) readLoop() {
	defer close(s.readDone)
	buf := make([]byte, 4096)
	for {
		n, err := s.reader.Read(buf)
		if n > 0 {
			s.mu.Lock()
			s.rawBuf.Write(buf[:n])
			ch := s.notify
			s.notify = make(chan struct{})
			close(ch)
			s.mu.Unlock()
		}
		if err != nil {
			s.mu.Lock()
			s.eof = true
			if !isBenignPTYReadErr(err) {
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

func isBenignPTYReadErr(err error) bool {
	if err == nil {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, os.ErrClosed) || errors.Is(err, io.ErrClosedPipe) {
		return true
	}
	// On Linux, reading from a PTY master after the slave closes yields EIO.
	return isPTYClosedErr(err)
}

// Expect waits until matcher matches unread output after the previous Expect
// cursor, or until ctx is cancelled / EOF is reached.
// matcher may be a literal string, *regexp.Regexp, or MatcherFunc.
// It is completely event-driven via channels and never sleeps.
func (s *Session) Expect(ctx context.Context, matcher any) (string, error) {
	fn, desc, err := compileMatcher(matcher)
	if err != nil {
		return "", err
	}
	for {
		s.mu.Lock()
		full := s.rawBuf.String()
		unread := ""
		if s.cursor < len(full) {
			unread = full[s.cursor:]
		}
		if match, end, ok := fn(unread); ok {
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

// Send writes raw text to the child stdin/PTY master.
func (s *Session) Send(text string) error {
	s.mu.Lock()
	closed := s.closed
	w := s.writer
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

// Signal delivers sig to the child process (or its process group when spawned on a PTY).
func (s *Session) Signal(sig os.Signal) error {
	if s.cmd == nil || s.cmd.Process == nil {
		return errors.New("pty session has no running process")
	}
	if s.processGrp {
		if err := killProcessGroup(s.cmd.Process.Pid, sig); err == nil {
			return nil
		}
	}
	return s.cmd.Process.Signal(sig)
}

// Wait waits for the child process to exit and returns its exit error, if any.
// Multiple calls return the same outcome safely.
func (s *Session) Wait() error {
	if s.cmd == nil {
		return nil
	}
	s.waitOnce.Do(func() {
		s.waitErr = s.cmd.Wait()
		close(s.waitDone)
	})
	<-s.waitDone
	return s.waitErr
}

// Close cancels the process context, closes PTY handles, terminates any running
// child process group, waits for exit, and waits for the reader goroutine.
func (s *Session) Close() error {
	var firstErr error
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()

		if s.cancel != nil {
			s.cancel()
		}
		if s.cmd != nil && s.cmd.Process != nil {
			if s.processGrp {
				_ = killProcessGroup(s.cmd.Process.Pid, os.Kill)
			}
			_ = s.cmd.Process.Kill()
		}
		if s.master != nil {
			if err := s.master.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
				firstErr = err
			}
		} else {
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
		}
		_ = s.Wait()
		<-s.readDone
	})
	return firstErr
}

// Transcript returns the accumulated terminal output redacted through diag.RedactText.
func (s *Session) Transcript() string {
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	return diag.RedactText(raw, s.opts.Env, s.opts.ExtraSecrets...)
}

// AssertNoSecret fails without echoing any secret value if any provided secret
// appears in the raw output captured from the PTY session.
func (s *Session) AssertNoSecret(secrets ...string) error {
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

func (s *Session) redactedTail(raw string) string {
	if len(raw) > DefaultTailBytes {
		raw = raw[len(raw)-DefaultTailBytes:]
	}
	return diag.RedactText(raw, s.opts.Env, s.opts.ExtraSecrets...)
}

func mergeEnv(base []string, extra map[string]string) []string {
	m := make(map[string]string, len(base)+len(extra))
	for _, entry := range base {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			m[k] = v
		}
	}
	for k, v := range extra {
		m[k] = v
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}
