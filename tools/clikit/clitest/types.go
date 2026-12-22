// Package clitest provides a shared CLI and PTY test harness built on top of
// github.com/kb-labs/clikit/proc/child. It owns pseudo-terminal lifecycle,
// screen-buffer matching, secret leak detection, sandbox isolation, and
// pipe-mode execution without importing testing, Journey, or product code.
package clitest

import "errors"

const (
	// DefaultRows is the default PTY height when Options.Rows is 0.
	DefaultRows uint16 = 24
	// DefaultCols is the default PTY width when Options.Cols is 0.
	DefaultCols uint16 = 80
)

var (
	// ErrUnsupported indicates PTY sessions are unsupported on this platform.
	ErrUnsupported = errors.New("clitest: pty is not supported on this platform")
	// ErrClosed indicates the session has already been closed.
	ErrClosed = errors.New("clitest: session is closed")
	// ErrInvalidKey indicates Press received an unsupported Key value.
	ErrInvalidKey = errors.New("clitest: invalid key")
	// ErrSecretLeaked indicates a registered secret appeared in raw output.
	ErrSecretLeaked = errors.New("clitest: secret leaked in output")
	// ErrTTYNotRestored indicates slave terminal flags changed between start and exit.
	ErrTTYNotRestored = errors.New("clitest: terminal state was not restored")
	// ErrEchoStillEnabled indicates TypeSecret timed out waiting for echo-off.
	ErrEchoStillEnabled = errors.New("clitest: timed out waiting for terminal echo to be disabled")
)

// Command describes an executable invocation for Start or RunPipes.
// When Env is non-nil, it represents the complete child environment.
type Command struct {
	Path string
	Args []string
	Dir  string
	Env  map[string]string
}

// Options configures a PTY session or pipe invocation.
type Options struct {
	Rows        uint16
	Cols        uint16
	Secrets     []string
	Redact      func(string) string
	ArtifactDir string
}

// Exit captures the termination status of a child process.
type Exit struct {
	Code   int
	Signal string
}

// Output captures the result of a non-interactive RunPipes invocation.
type Output struct {
	Exit   Exit
	Stdout string
	Stderr string
}

// Key represents a named terminal key press sent through the PTY master.
type Key string

const (
	KeyEnter  Key = "Enter"
	KeyEscape Key = "Escape"
	KeyUp     Key = "Up"
	KeyDown   Key = "Down"
	KeySpace  Key = "Space"
	KeyTab    Key = "Tab"
	KeyCtrlC  Key = "CtrlC"
)

func keySequence(k Key) (string, error) {
	switch k {
	case KeyEnter:
		return "\r", nil
	case KeyEscape:
		return "\x1b", nil
	case KeyUp:
		return "\x1b[A", nil
	case KeyDown:
		return "\x1b[B", nil
	case KeySpace:
		return " ", nil
	case KeyTab:
		return "\t", nil
	case KeyCtrlC:
		return "\x03", nil
	default:
		return "", ErrInvalidKey
	}
}
