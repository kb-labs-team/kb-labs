//go:build darwin || linux

package clitest

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/clikit/clitest/internal/record"
	"github.com/kb-labs/clikit/clitest/internal/screen"
	"github.com/kb-labs/clikit/proc"
	"github.com/kb-labs/clikit/proc/child"
)

const (
	defaultTailBytes = 512
	drainTimeout     = 2 * time.Second
	closeWaitTimeout = 3 * time.Second
	echoPollInterval = 5 * time.Millisecond
)

// Session owns a running interactive CLI process attached to a POSIX PTY,
// its VT100 screen buffer, raw secret-leak scanner, and optional redacted
// asciinema v2 recorder.
type Session struct {
	started  *child.Started
	runCtx   context.Context
	cancel   context.CancelFunc
	secrets  *secretTracker
	screen   *screen.Buffer
	recorder *record.Recorder

	masterMu     sync.Mutex
	master       *os.File
	masterClosed bool

	slaveMu         sync.Mutex
	slave           *os.File
	slaveClosed     bool
	initialTerm     termState
	finalTerm       termState
	finalTermSet    bool
	finalTermErr    error
	initialTermRead bool

	mu         sync.Mutex
	rawBuf     bytes.Buffer
	cursor     int
	outputSeq  uint64
	requireSeq uint64
	notify     chan struct{}
	eof        bool
	readErr    error
	closed     bool

	reaped   chan struct{}
	readDone chan struct{}
	waitDone chan struct{}
	exit     Exit
	waitErr  error

	closeOnce sync.Once
}

// Start launches cmd attached to a newly allocated PTY via child.StartManagedPTY.
func Start(ctx context.Context, cmd Command, opts Options) (*Session, error) {
	secrets := newSecretTracker(opts.Secrets, opts.Redact)
	resolved, err := resolveCommandPath(cmd)
	if err != nil {
		return nil, fmt.Errorf("clitest Start: %s", secrets.redact(err.Error()))
	}

	rows := opts.Rows
	if rows == 0 {
		rows = DefaultRows
	}
	cols := opts.Cols
	if cols == 0 {
		cols = DefaultCols
	}

	master, slave, err := openPTY(rows, cols)
	if err != nil {
		return nil, fmt.Errorf("clitest Start: %w", err)
	}

	initialTerm, termErr := readTermState(slave.Fd())
	rec, err := record.New(opts.ArtifactDir, int(cols), int(rows), record.Policy{
		Redact:       secrets.redact,
		MaxSecretLen: secrets.maxSecretLen,
	})
	if err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("clitest Start recorder: %s", secrets.redact(err.Error()))
	}

	execCmd := exec.Command(resolved, cmd.Args...)
	if cmd.Dir != "" {
		execCmd.Dir = cmd.Dir
	}
	if cmd.Env != nil {
		execCmd.Env = envSlice(cmd.Env)
	}

	started, err := child.StartManagedPTY(execCmd, slave, proc.ChildProcessObserver())
	if err != nil {
		_ = rec.Close()
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("clitest Start spawn: %s", secrets.redact(err.Error()))
	}

	runCtx, cancel := context.WithCancel(ctx)
	s := &Session{
		started:         started,
		runCtx:          runCtx,
		cancel:          cancel,
		secrets:         secrets,
		screen:          screen.New(int(rows), int(cols)),
		recorder:        rec,
		master:          master,
		slave:           slave,
		initialTerm:     initialTerm,
		initialTermRead: termErr == nil,
		notify:          make(chan struct{}),
		reaped:          make(chan struct{}),
		readDone:        make(chan struct{}),
		waitDone:        make(chan struct{}),
	}

	go s.readLoop()
	go s.reapLoop()
	return s, nil
}

func (s *Session) readLoop() {
	defer close(s.readDone)
	buf := make([]byte, 4096)
	for {
		n, err := s.master.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			_, _ = s.screen.Write(chunk)
			_ = s.recorder.RecordOutput(string(chunk))
			s.mu.Lock()
			s.rawBuf.Write(chunk)
			s.outputSeq++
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

func (s *Session) reapLoop() {
	defer close(s.waitDone)
	rawWaitErr := s.started.Wait(s.runCtx)

	// Capture final slave termios immediately after the child and its owned
	// process group exit, then close the retained inspection descriptor so
	// master reads observe natural EOF/EIO and drain remaining output.
	s.captureFinalTermAndCloseSlave()
	close(s.reaped)

	// Bounded drain so an escaped setsid descendant holding the slave open
	// cannot deadlock session teardown.
	drainTimer := time.NewTimer(drainTimeout)
	select {
	case <-s.readDone:
		drainTimer.Stop()
	case <-drainTimer.C:
		s.closeMaster()
		<-s.readDone
	}

	_ = s.recorder.Flush()
	exit, infraErr := extractExit(rawWaitErr)
	s.exit = exit
	s.waitErr = infraErr
}

func readTermStateFile(f *os.File) (termState, error) {
	raw, err := f.SyscallConn()
	if err != nil {
		return termState{}, err
	}
	var (
		state   termState
		readErr error
	)
	if err := raw.Control(func(fd uintptr) {
		state, readErr = readTermState(fd)
	}); err != nil {
		return termState{}, err
	}
	return state, readErr
}

func (s *Session) readFinalTermState() (termState, error) {
	state, err := readTermStateFile(s.slave)
	if err == nil {
		return state, nil
	}
	// On Darwin (XNU), the kernel revokes the slave vnode once the session
	// leader exits (ENOTTY), while TIOCGETA on the master fd still reports
	// the final terminal flags.
	s.masterMu.Lock()
	var mState termState
	var mErr error
	if s.master != nil && !s.masterClosed {
		mState, mErr = readTermStateFile(s.master)
	} else {
		mErr = ErrClosed
	}
	s.masterMu.Unlock()
	if mErr == nil {
		return mState, nil
	}
	return termState{}, err
}

func (s *Session) captureFinalTermAndCloseSlave() {
	s.slaveMu.Lock()
	defer s.slaveMu.Unlock()
	if s.slave == nil || s.slaveClosed {
		return
	}
	if !s.finalTermSet {
		state, err := s.readFinalTermState()
		s.finalTerm = state
		s.finalTermErr = err
		s.finalTermSet = true
	}
	_ = s.slave.Close()
	s.slaveClosed = true
}

func (s *Session) closeSlave() {
	s.slaveMu.Lock()
	defer s.slaveMu.Unlock()
	if s.slave == nil || s.slaveClosed {
		return
	}
	_ = s.slave.Close()
	s.slaveClosed = true
}

func (s *Session) closeMaster() {
	s.masterMu.Lock()
	defer s.masterMu.Unlock()
	if s.master == nil || s.masterClosed {
		return
	}
	_ = s.master.Close()
	s.masterClosed = true
}

func (s *Session) currentTermState() (termState, error) {
	s.slaveMu.Lock()
	defer s.slaveMu.Unlock()
	if s.slave == nil || s.slaveClosed {
		if s.finalTermSet {
			return s.finalTerm, s.finalTermErr
		}
		return termState{}, ErrClosed
	}
	if state, err := readTermStateFile(s.slave); err == nil {
		return state, nil
	} else {
		s.masterMu.Lock()
		var mState termState
		var mErr error
		if s.master != nil && !s.masterClosed {
			mState, mErr = readTermStateFile(s.master)
		} else {
			mErr = ErrClosed
		}
		s.masterMu.Unlock()
		if mErr == nil {
			return mState, nil
		}
		return termState{}, err
	}
}

// WaitFor waits until pattern appears in the normalized visible screen buffer.
// After any input call (Type, TypeSecret, Press), WaitFor requires at least one
// fresh output chunk before matching.
func (s *Session) WaitFor(ctx context.Context, pattern string) error {
	if pattern == "" {
		return errors.New("clitest WaitFor: pattern must not be empty")
	}
	for {
		s.mu.Lock()
		seq := s.outputSeq
		req := s.requireSeq
		eof := s.eof
		readErr := s.readErr
		ch := s.notify
		s.mu.Unlock()

		text := s.screen.Text()
		if seq >= req && strings.Contains(text, pattern) {
			return nil
		}
		if eof {
			tail := s.redactedTail(text)
			if readErr != nil {
				return fmt.Errorf("clitest WaitFor %q failed on read error (%s); screen=%q", pattern, s.secrets.redact(readErr.Error()), tail)
			}
			return fmt.Errorf("clitest WaitFor %q reached EOF; screen=%q", pattern, tail)
		}

		select {
		case <-ch:
		case <-ctx.Done():
			tail := s.redactedTail(s.screen.Text())
			return fmt.Errorf("clitest WaitFor %q timed out (%w); screen=%q", pattern, ctx.Err(), tail)
		}
	}
}

// Type writes public text to the PTY master and requires fresh output before
// the next WaitFor match.
func (s *Session) Type(text string) error {
	return s.writeInput([]byte(text))
}

// TypeSecret registers secret before writing, waits until slave ECHO is
// disabled (bounded by ctx), and writes secret without appending Enter.
// If echo remains enabled when ctx expires or the child exits, secret is not
// written and an error is returned without revealing the secret value.
func (s *Session) TypeSecret(ctx context.Context, secret []byte) error {
	if len(secret) == 0 {
		return errors.New("clitest TypeSecret: secret must not be empty")
	}
	s.secrets.add(string(secret))

	ticker := time.NewTicker(echoPollInterval)
	defer ticker.Stop()

	for {
		state, err := s.currentTermState()
		if err == nil && !state.echo {
			break
		}
		if errors.Is(err, ErrClosed) {
			return ErrClosed
		}
		select {
		case <-s.reaped:
			return fmt.Errorf("%w: process exited before disabling echo", ErrEchoStillEnabled)
		case <-ctx.Done():
			return fmt.Errorf("%w: %v", ErrEchoStillEnabled, ctx.Err())
		case <-ticker.C:
		}
	}

	s.recorder.SetSuppressed(true)
	defer s.recorder.SetSuppressed(false)
	return s.writeInput(secret)
}

// Press sends a named control or navigation key sequence through the PTY master.
func (s *Session) Press(key Key) error {
	seq, err := keySequence(key)
	if err != nil {
		return fmt.Errorf("%w: %q", err, key)
	}
	return s.writeInput([]byte(seq))
}

func (s *Session) writeInput(data []byte) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return ErrClosed
	}
	// Advance requireSeq before writing so fast replies arriving immediately
	// after Write satisfy WaitFor without racing.
	s.requireSeq = s.outputSeq + 1
	s.mu.Unlock()

	s.masterMu.Lock()
	defer s.masterMu.Unlock()
	if s.master == nil || s.masterClosed {
		return ErrClosed
	}
	if _, err := s.master.Write(data); err != nil {
		return fmt.Errorf("clitest write input: %s", s.secrets.redact(err.Error()))
	}
	return nil
}

// ExpectUnread waits until matcher matches unread raw terminal output starting
// at the previous unread cursor. It preserves legacy Journey expect semantics
// alongside screen-buffer WaitFor matching.
func (s *Session) ExpectUnread(ctx context.Context, matcher func(unread string) (match string, end int, ok bool), desc string) (string, error) {
	if matcher == nil {
		return "", errors.New("clitest ExpectUnread: matcher must not be nil")
	}
	if desc == "" {
		desc = "custom matcher"
	}
	for {
		s.mu.Lock()
		full := s.rawBuf.String()
		unread := ""
		if s.cursor < len(full) {
			unread = full[s.cursor:]
		}
		if match, end, ok := matcher(unread); ok {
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
				return "", fmt.Errorf("clitest expect %s failed on read error (%s); tail=%q", desc, s.secrets.redact(readErr.Error()), tail)
			}
			return "", fmt.Errorf("clitest expect %s reached EOF; tail=%q", desc, tail)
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
			return "", fmt.Errorf("clitest expect %s timed out (%w); tail=%q", desc, ctx.Err(), s.redactedTail(rem))
		}
	}
}

// Transcript returns the accumulated raw terminal output after secret redaction.
func (s *Session) Transcript() string {
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	return s.secrets.redact(raw)
}

// ArtifactDir returns Options.ArtifactDir when recording is enabled, or empty.
func (s *Session) ArtifactDir() string {
	if s.recorder == nil {
		return ""
	}
	return s.recorder.Dir()
}

// Snapshot saves a redacted copy of the current visible screen text inside
// Options.ArtifactDir. It is a no-op when ArtifactDir is empty.
func (s *Session) Snapshot(name string) error {
	_, err := s.WriteSnapshot(name)
	return err
}

// WriteSnapshot saves a redacted copy of the current visible screen text inside
// Options.ArtifactDir and returns the written relative filename.
func (s *Session) WriteSnapshot(name string) (string, error) {
	if s.recorder == nil {
		return "", nil
	}
	return s.recorder.WriteSnapshot(name, s.screen.Text())
}

// Screen returns the current normalized visible screen text with registered
// secrets redacted.
func (s *Session) Screen() string {
	return s.secrets.redact(s.screen.Text())
}

// Wait waits for the child process to exit and returns its Exit status as data.
// Nonzero exit codes yield a nil error. If ctx expires first, the session
// cancels the managed process tree and waits boundedly for teardown.
func (s *Session) Wait(ctx context.Context) (Exit, error) {
	select {
	case <-s.waitDone:
		return s.exit, s.waitErr
	case <-ctx.Done():
		s.cancel()
		timer := time.NewTimer(closeWaitTimeout)
		defer timer.Stop()
		select {
		case <-s.waitDone:
			if s.waitErr != nil {
				return s.exit, s.waitErr
			}
			return s.exit, ctx.Err()
		case <-timer.C:
			s.closeSlave()
			s.closeMaster()
			return Exit{}, fmt.Errorf("clitest Wait timed out after cancellation (%w)", ctx.Err())
		}
	}
}

// TTYRestored verifies that slave termios ECHO, ICANON, and ISIG flags match
// their initial values captured before child startup.
func (s *Session) TTYRestored() error {
	s.slaveMu.Lock()
	initialRead := s.initialTermRead
	initial := s.initialTerm
	finalSet := s.finalTermSet
	final := s.finalTerm
	finalErr := s.finalTermErr
	slave := s.slave
	slaveClosed := s.slaveClosed
	s.slaveMu.Unlock()

	if !initialRead {
		return fmt.Errorf("%w: initial terminal state was unavailable", ErrTTYNotRestored)
	}
	if !finalSet {
		if slave == nil || slaveClosed {
			return fmt.Errorf("%w: final terminal state was unavailable", ErrTTYNotRestored)
		}
		final, finalErr = readTermStateFile(slave)
	}
	if finalErr != nil {
		return fmt.Errorf("%w: read final termios: %v", ErrTTYNotRestored, finalErr)
	}
	diff := diffTermState(initial, final)
	if len(diff) > 0 {
		return fmt.Errorf("%w: %s", ErrTTYNotRestored, strings.Join(diff, ", "))
	}
	return nil
}

// AssertNoSecret scans the full RAW output stream across chunk boundaries
// before redaction and returns ErrSecretLeaked if any registered secret appears.
// The error never includes the secret value.
func (s *Session) AssertNoSecret() error {
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	if idx, length, leaked := s.secrets.findLeak(raw); leaked {
		return fmt.Errorf("%w: secret #%d (len=%d)", ErrSecretLeaked, idx, length)
	}
	return nil
}

// AssertSecrets scans the full RAW output stream against both registered
// secrets and any additional secret values supplied by the caller.
// The error never includes any secret value.
func (s *Session) AssertSecrets(extra ...string) error {
	s.mu.Lock()
	raw := s.rawBuf.String()
	s.mu.Unlock()
	if idx, length, leaked := s.secrets.findLeak(raw); leaked {
		return fmt.Errorf("%w: secret #%d (len=%d)", ErrSecretLeaked, idx, length)
	}
	for i, secret := range extra {
		if secret == "" {
			continue
		}
		if strings.Contains(raw, secret) {
			return fmt.Errorf("%w: extra secret #%d (len=%d)", ErrSecretLeaked, i, len(secret))
		}
	}
	return nil
}

// Close cancels the managed process tree, releases PTY handles, waits boundedly
// for background goroutines, and closes the artifact recorder. It is idempotent.
func (s *Session) Close() error {
	var closeErr error
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		s.mu.Unlock()

		s.cancel()

		timer := time.NewTimer(closeWaitTimeout)
		select {
		case <-s.waitDone:
			timer.Stop()
		case <-timer.C:
			s.closeSlave()
			s.closeMaster()
			<-s.waitDone
		}

		s.closeSlave()
		s.closeMaster()
		<-s.readDone
		closeErr = s.recorder.Close()
	})
	return closeErr
}

func (s *Session) redactedTail(text string) string {
	if len(text) > defaultTailBytes {
		text = text[len(text)-defaultTailBytes:]
	}
	return s.secrets.redact(text)
}

func isBenignPTYReadErr(err error) bool {
	if err == nil {
		return true
	}
	if errors.Is(err, io.EOF) || errors.Is(err, os.ErrClosed) || errors.Is(err, io.ErrClosedPipe) {
		return true
	}
	return isPTYClosedErr(err)
}
