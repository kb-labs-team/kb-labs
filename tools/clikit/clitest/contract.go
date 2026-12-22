package clitest

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const (
	// DefaultContractTimeout bounds each individual CLI contract check.
	DefaultContractTimeout = 10 * time.Second
	// DefaultUnknownFlag is an intentionally bogus flag used for negative CLI checks.
	DefaultUnknownFlag = "--definitely-not-a-real-flag"
	// defaultInterruptDelay is used by CheckPTYCtrlC when InterruptWaitFor is empty.
	defaultInterruptDelay = 100 * time.Millisecond
)

var (
	// ansiEscapeRE matches CSI, OSC, DCS/SOS/PM/APC, and two-byte ESC sequences.
	ansiEscapeRE = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])`)
	// stackTraceRE matches Go panics, fatal errors, and runtime stack traces.
	stackTraceRE = regexp.MustCompile(`(?m)(?:^|\s)(?:panic:|fatal error:|goroutine \d+ \[)|runtime/debug\.Stack\(`)
)

// ContractSpec configures reusable human and machine CLI UX contract checks.
// All fields except Binary have sensible defaults.
type ContractSpec struct {
	// Name is the CLI display name used in failure details (defaults to Binary).
	Name string
	// Binary is the path or PATH name of the CLI binary to verify.
	Binary string
	// Timeout bounds each individual check (defaults to DefaultContractTimeout).
	Timeout time.Duration
	// HelpArgs invokes help output (defaults to []string{"--help"}).
	HelpArgs []string
	// VersionArgs invokes version output (defaults to []string{"--version"}).
	VersionArgs []string
	// UnknownFlagArgs invokes an unknown flag failure (defaults to []string{DefaultUnknownFlag}).
	UnknownFlagArgs []string
	// NoColorArgs overrides invocations verified under NO_COLOR=1.
	// Defaults to help, version, and unknown-flag invocations.
	NoColorArgs [][]string
	// NonInteractiveArgs overrides invocations verified with closed stdin (/dev/null)
	// and TERM=dumb. Defaults to help and unknown-flag invocations.
	NonInteractiveArgs [][]string
	// InterruptArgs is launched in a real PTY before sending Ctrl-C (0x03).
	// Defaults to HelpArgs.
	InterruptArgs []string
	// InterruptWaitFor, when non-empty, waits for this screen substring before sending Ctrl-C.
	InterruptWaitFor string
	// InterruptDelay is the delay before sending Ctrl-C when InterruptWaitFor is empty.
	// Defaults to 100ms.
	InterruptDelay time.Duration
	// Env overrides or appends variables on top of the isolated Sandbox environment.
	Env map[string]string
	// Faults configures optional Sandbox fault injectors when RunContract creates a Sandbox.
	Faults []Fault
}

// ContractResult reports the outcome of a single contract check.
type ContractResult struct {
	Name   string
	Passed bool
	Err    error
	Detail string
}

func (s ContractSpec) normalized() ContractSpec {
	if s.Name == "" {
		s.Name = s.Binary
	}
	if s.Timeout <= 0 {
		s.Timeout = DefaultContractTimeout
	}
	if len(s.HelpArgs) == 0 {
		s.HelpArgs = []string{"--help"}
	}
	if len(s.VersionArgs) == 0 {
		s.VersionArgs = []string{"--version"}
	}
	if len(s.UnknownFlagArgs) == 0 {
		s.UnknownFlagArgs = []string{DefaultUnknownFlag}
	}
	if len(s.NoColorArgs) == 0 {
		s.NoColorArgs = [][]string{s.HelpArgs, s.VersionArgs, s.UnknownFlagArgs}
	}
	if len(s.NonInteractiveArgs) == 0 {
		s.NonInteractiveArgs = [][]string{s.HelpArgs, s.UnknownFlagArgs}
	}
	if len(s.InterruptArgs) == 0 {
		s.InterruptArgs = s.HelpArgs
	}
	if s.InterruptDelay <= 0 {
		s.InterruptDelay = defaultInterruptDelay
	}
	return s
}

func (s ContractSpec) command(sb *Sandbox, args []string, extraEnv map[string]string) Command {
	var cmd Command
	if sb != nil {
		cmd = sb.Command(s.Binary, args...)
	} else {
		cmd = Command{
			Path: s.Binary,
			Args: append([]string(nil), args...),
			Env:  map[string]string{},
		}
	}
	if cmd.Env == nil {
		cmd.Env = map[string]string{}
	}
	for k, v := range s.Env {
		cmd.Env[k] = v
	}
	for k, v := range extraEnv {
		cmd.Env[k] = v
	}
	return cmd
}

// ContainsANSI reports whether s contains any ANSI escape sequence or stray ESC byte.
func ContainsANSI(s string) bool {
	return ansiEscapeRE.MatchString(s) || strings.ContainsRune(s, '\x1b')
}

// ContainsStackTrace reports whether s contains a Go panic, fatal error, or stack trace.
func ContainsStackTrace(s string) bool {
	return stackTraceRE.MatchString(s)
}

// RunContract executes all 6 CLI UX contract checks inside a fresh isolated
// Sandbox and returns one ContractResult per check.
func RunContract(ctx context.Context, spec ContractSpec) []ContractResult {
	spec = spec.normalized()
	sb, err := NewSandbox("", spec.Faults...)
	if err != nil {
		return []ContractResult{{
			Name:   "sandbox",
			Passed: false,
			Err:    fmt.Errorf("clitest RunContract %s: %w", spec.Name, err),
		}}
	}
	defer func() { _ = sb.Close() }()

	return []ContractResult{
		CheckHelp(ctx, sb, spec),
		CheckVersion(ctx, sb, spec),
		CheckUnknownFlag(ctx, sb, spec),
		CheckNoColor(ctx, sb, spec),
		CheckClosedStdinDumbTerm(ctx, sb, spec),
		CheckPTYCtrlC(ctx, sb, spec),
	}
}

// CheckHelp verifies that help invocation exits 0 with non-empty readable usage output.
func CheckHelp(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "help"
	checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
	defer cancel()

	out, err := RunPipes(checkCtx, spec.command(sb, spec.HelpArgs, nil), nil, Options{})
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s: %w", spec.Name, strings.Join(spec.HelpArgs, " "), err), formatOutput(out))
	}
	combined := combineOutput(out)
	if out.Exit.Code != 0 {
		return failResult(name, fmt.Errorf("%s %s exited %d (signal=%q), want 0", spec.Name, strings.Join(spec.HelpArgs, " "), out.Exit.Code, out.Exit.Signal), combined)
	}
	if strings.TrimSpace(combined) == "" {
		return failResult(name, fmt.Errorf("%s %s produced empty output", spec.Name, strings.Join(spec.HelpArgs, " ")), combined)
	}
	if ContainsStackTrace(combined) {
		return failResult(name, fmt.Errorf("%s %s leaked panic or stack trace", spec.Name, strings.Join(spec.HelpArgs, " ")), combined)
	}
	lower := strings.ToLower(combined)
	if !strings.Contains(lower, "usage") && !strings.Contains(lower, "commands") && !strings.Contains(lower, "flags") {
		return failResult(name, fmt.Errorf("%s %s output lacks readable usage/commands/flags section", spec.Name, strings.Join(spec.HelpArgs, " ")), combined)
	}
	return passResult(name)
}

// CheckVersion verifies that version invocation exits 0 with non-empty readable output.
func CheckVersion(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "version"
	checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
	defer cancel()

	out, err := RunPipes(checkCtx, spec.command(sb, spec.VersionArgs, nil), nil, Options{})
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s: %w", spec.Name, strings.Join(spec.VersionArgs, " "), err), formatOutput(out))
	}
	combined := combineOutput(out)
	if out.Exit.Code != 0 {
		return failResult(name, fmt.Errorf("%s %s exited %d (signal=%q), want 0", spec.Name, strings.Join(spec.VersionArgs, " "), out.Exit.Code, out.Exit.Signal), combined)
	}
	if strings.TrimSpace(combined) == "" {
		return failResult(name, fmt.Errorf("%s %s produced empty output", spec.Name, strings.Join(spec.VersionArgs, " ")), combined)
	}
	if ContainsStackTrace(combined) {
		return failResult(name, fmt.Errorf("%s %s leaked panic or stack trace", spec.Name, strings.Join(spec.VersionArgs, " ")), combined)
	}
	return passResult(name)
}

// CheckUnknownFlag verifies that an unknown flag exits non-zero cleanly with a
// readable error/hint and zero Go panic or stack trace.
func CheckUnknownFlag(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "unknown-flag"
	checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
	defer cancel()

	out, err := RunPipes(checkCtx, spec.command(sb, spec.UnknownFlagArgs, nil), nil, Options{})
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s: %w", spec.Name, strings.Join(spec.UnknownFlagArgs, " "), err), formatOutput(out))
	}
	combined := combineOutput(out)
	if out.Exit.Code == 0 {
		return failResult(name, fmt.Errorf("%s %s exited 0, want non-zero", spec.Name, strings.Join(spec.UnknownFlagArgs, " ")), combined)
	}
	if out.Exit.Signal != "" {
		return failResult(name, fmt.Errorf("%s %s terminated by signal %s", spec.Name, strings.Join(spec.UnknownFlagArgs, " "), out.Exit.Signal), combined)
	}
	if ContainsStackTrace(combined) {
		return failResult(name, fmt.Errorf("%s %s leaked Go panic or stack trace", spec.Name, strings.Join(spec.UnknownFlagArgs, " ")), combined)
	}
	if strings.TrimSpace(combined) == "" {
		return failResult(name, fmt.Errorf("%s %s produced empty error output", spec.Name, strings.Join(spec.UnknownFlagArgs, " ")), combined)
	}
	lower := strings.ToLower(combined)
	if !strings.Contains(lower, "error") && !strings.Contains(lower, "err") && !strings.Contains(lower, "invalid") && !strings.Contains(lower, "unknown") && !strings.Contains(lower, "hint") && !strings.Contains(lower, "--help") {
		return failResult(name, fmt.Errorf("%s %s output lacks readable error or hint", spec.Name, strings.Join(spec.UnknownFlagArgs, " ")), combined)
	}
	return passResult(name)
}

// CheckNoColor verifies that NO_COLOR=1 suppresses all ANSI escape sequences on
// both stdout and stderr across pipe invocations, and in a real PTY for unknown flags.
func CheckNoColor(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "no-color"
	extraEnv := map[string]string{
		"NO_COLOR": "1",
		"TERM":     "xterm-256color",
	}
	for _, args := range spec.NoColorArgs {
		checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
		out, err := RunPipes(checkCtx, spec.command(sb, args, extraEnv), nil, Options{})
		cancel()
		if err != nil {
			return failResult(name, fmt.Errorf("%s %s (NO_COLOR=1 pipe): %w", spec.Name, strings.Join(args, " "), err), formatOutput(out))
		}
		if ContainsANSI(out.Stdout) {
			return failResult(name, fmt.Errorf("%s %s emitted ANSI escapes on stdout with NO_COLOR=1", spec.Name, strings.Join(args, " ")), out.Stdout)
		}
		if ContainsANSI(out.Stderr) {
			return failResult(name, fmt.Errorf("%s %s emitted ANSI escapes on stderr with NO_COLOR=1", spec.Name, strings.Join(args, " ")), out.Stderr)
		}
	}

	// Also exercise a real PTY with NO_COLOR=1 so terminal-gated styling paths are verified.
	ptyCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
	defer cancel()
	sess, err := Start(ptyCtx, spec.command(sb, spec.UnknownFlagArgs, extraEnv), Options{
		Rows: 24,
		Cols: 80,
	})
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s (NO_COLOR=1 pty start): %w", spec.Name, strings.Join(spec.UnknownFlagArgs, " "), err), "")
	}
	defer func() { _ = sess.Close() }()

	_, waitErr := sess.Wait(ptyCtx)
	transcript := sess.Transcript()
	if waitErr != nil {
		return failResult(name, fmt.Errorf("%s %s (NO_COLOR=1 pty wait): %w", spec.Name, strings.Join(spec.UnknownFlagArgs, " "), waitErr), transcript)
	}
	if ContainsANSI(transcript) {
		return failResult(name, fmt.Errorf("%s %s emitted ANSI escapes in PTY with NO_COLOR=1", spec.Name, strings.Join(spec.UnknownFlagArgs, " ")), transcript)
	}
	return passResult(name)
}

// CheckClosedStdinDumbTerm verifies that invocations with closed stdin (/dev/null)
// and TERM=dumb complete deterministically within Timeout without hanging.
func CheckClosedStdinDumbTerm(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "closed-stdin-dumb-term"
	extraEnv := map[string]string{
		"TERM": "dumb",
	}
	for _, args := range spec.NonInteractiveArgs {
		checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
		// Passing nil stdin causes exec.Cmd to connect child stdin to os.DevNull (/dev/null).
		out, err := RunPipes(checkCtx, spec.command(sb, args, extraEnv), nil, Options{})
		cancel()
		if err != nil {
			return failResult(name, fmt.Errorf("%s %s (stdin=/dev/null TERM=dumb): %w", spec.Name, strings.Join(args, " "), err), formatOutput(out))
		}
		combined := combineOutput(out)
		if ContainsStackTrace(combined) {
			return failResult(name, fmt.Errorf("%s %s (stdin=/dev/null TERM=dumb) leaked panic or stack trace", spec.Name, strings.Join(args, " ")), combined)
		}
	}
	return passResult(name)
}

// CheckPTYCtrlC launches the binary in a real PTY, sends Ctrl-C (0x03), and
// verifies clean bounded exit and restored terminal flags (ECHO, ICANON, ISIG).
func CheckPTYCtrlC(ctx context.Context, sb *Sandbox, spec ContractSpec) ContractResult {
	spec = spec.normalized()
	const name = "pty-ctrl-c"
	checkCtx, cancel := context.WithTimeout(ctx, spec.Timeout)
	defer cancel()

	sess, err := Start(checkCtx, spec.command(sb, spec.InterruptArgs, nil), Options{
		Rows: 24,
		Cols: 80,
	})
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s (pty start): %w", spec.Name, strings.Join(spec.InterruptArgs, " "), err), "")
	}
	defer func() { _ = sess.Close() }()

	if spec.InterruptWaitFor != "" {
		if err := sess.WaitFor(checkCtx, spec.InterruptWaitFor); err != nil {
			return failResult(name, fmt.Errorf("%s %s (waiting for %q before Ctrl-C): %w", spec.Name, strings.Join(spec.InterruptArgs, " "), spec.InterruptWaitFor, err), sess.Screen())
		}
	} else {
		select {
		case <-sess.reaped:
		case <-time.After(spec.InterruptDelay):
		case <-checkCtx.Done():
			return failResult(name, fmt.Errorf("%s %s (before Ctrl-C): %w", spec.Name, strings.Join(spec.InterruptArgs, " "), checkCtx.Err()), sess.Screen())
		}
	}

	if err := sess.Press(KeyCtrlC); err != nil && !errors.Is(err, ErrClosed) && !isBenignPTYReadErr(err) && !strings.Contains(err.Error(), "input/output error") && !strings.Contains(err.Error(), "broken pipe") {
		// If the process already exited before Ctrl-C landed, proceed to Wait and TTYRestored.
		select {
		case <-sess.reaped:
		default:
			return failResult(name, fmt.Errorf("%s %s (send Ctrl-C): %w", spec.Name, strings.Join(spec.InterruptArgs, " "), err), sess.Screen())
		}
	}

	exit, err := sess.Wait(checkCtx)
	transcript := sess.Transcript()
	if err != nil {
		return failResult(name, fmt.Errorf("%s %s (wait after Ctrl-C): %w", spec.Name, strings.Join(spec.InterruptArgs, " "), err), transcript)
	}
	if ContainsStackTrace(transcript) {
		return failResult(name, fmt.Errorf("%s %s leaked panic or stack trace on Ctrl-C (exit=%+v)", spec.Name, strings.Join(spec.InterruptArgs, " "), exit), transcript)
	}
	if err := sess.TTYRestored(); err != nil {
		return failResult(name, fmt.Errorf("%s %s left terminal state dirty after Ctrl-C: %w", spec.Name, strings.Join(spec.InterruptArgs, " "), err), transcript)
	}
	return passResult(name)
}

func combineOutput(out Output) string {
	switch {
	case out.Stdout != "" && out.Stderr != "":
		return out.Stdout + "\n" + out.Stderr
	case out.Stdout != "":
		return out.Stdout
	default:
		return out.Stderr
	}
}

func formatOutput(out Output) string {
	return fmt.Sprintf("exit=%d signal=%q stdout=%q stderr=%q", out.Exit.Code, out.Exit.Signal, out.Stdout, out.Stderr)
}

func passResult(name string) ContractResult {
	return ContractResult{Name: name, Passed: true}
}

func failResult(name string, err error, detail string) ContractResult {
	return ContractResult{Name: name, Passed: false, Err: err, Detail: detail}
}
