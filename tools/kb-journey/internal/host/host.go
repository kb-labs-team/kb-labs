// Package host is a thin Journey wrapper over kb-create/v2/{host,control,
// versionroot,receipt,contracts} with isolated KB_HOME/XDG_DATA_HOME/PATH,
// CLI execution recording, health polling, and clean teardown.
package host

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/control"
	createhost "github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/versionroot"

	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	// DefaultReadyTimeout bounds WaitHealthy when no explicit timeout is set.
	DefaultReadyTimeout = 30 * time.Second

	// DefaultPollInterval controls health probe frequency.
	DefaultPollInterval = 150 * time.Millisecond
)

// Config configures an isolated Journey host session.
type Config struct {
	InstallRoot  string
	KBHome       string
	XDGDataHome  string
	ExtraPATH    []string
	Env          map[string]string
	HealthURL    string
	ReadyTimeout time.Duration
	PollInterval time.Duration
	HTTPClient   *http.Client
}

// ExecResult captures the outcome of an isolated CLI invocation.
type ExecResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
	Record   diag.InvocationRecord
}

// Session manages one isolated installation container, its host lifecycle,
// and redacted CLI invocation records.
type Session struct {
	cfg    Config
	layout versionroot.Layout
	state  createhost.State
	runner *createhost.ProcessRunner

	mu          sync.Mutex
	invocations []diag.InvocationRecord
}

// NewSession resolves the installation layout and host state directory without
// mutating the caller process environment. If an active receipt is present, a
// kb-create ProcessRunner is also prepared.
func NewSession(cfg Config) (*Session, error) {
	if strings.TrimSpace(cfg.InstallRoot) == "" {
		return nil, errors.New("host session requires InstallRoot")
	}
	layout, err := versionroot.ForPlatformPath(cfg.InstallRoot)
	if err != nil {
		return nil, fmt.Errorf("resolve installation layout: %w", err)
	}
	state, err := createhost.StateForRoot(layout.InstallRoot())
	if err != nil {
		return nil, fmt.Errorf("resolve host state: %w", err)
	}
	if cfg.KBHome == "" {
		cfg.KBHome = contracts.KBHomeDirectory(layout.InstallRoot())
	}
	if cfg.XDGDataHome == "" {
		cfg.XDGDataHome = filepath.Join(layout.SharedStateDir(), "xdg-data")
	}
	if cfg.ReadyTimeout <= 0 {
		cfg.ReadyTimeout = DefaultReadyTimeout
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = DefaultPollInterval
	}

	s := &Session{
		cfg:    cfg,
		layout: layout,
		state:  state,
	}
	if runner, err := createhost.NewRunner(layout.InstallRoot()); err == nil {
		if cfg.HTTPClient != nil {
			runner.HTTP = cfg.HTTPClient
		}
		s.runner = runner
		if s.cfg.HealthURL == "" {
			s.cfg.HealthURL = runner.Spec.HealthURL
		}
	}
	return s, nil
}

// Layout returns the underlying kb-create versionroot.Layout.
func (s *Session) Layout() versionroot.Layout { return s.layout }

// State returns the underlying kb-create host.State.
func (s *Session) State() createhost.State { return s.state }

// HostLogJSONLPath returns the expected path to the session's structured
// host.jsonl log inside host state storage.
func (s *Session) HostLogJSONLPath() string {
	return filepath.Join(s.state.Dir, "host.jsonl")
}

// AssertHostLogClean validates the session's structured host.jsonl log via
// diag.AssertHostLogClean, defaulting Env to the session's configured env map
// for secret redaction when opts.Env is nil.
func (s *Session) AssertHostLogClean(opts diag.HostLogCheckOptions) error {
	if opts.Env == nil && len(s.cfg.Env) > 0 {
		opts.Env = s.cfg.Env
	}
	return diag.AssertHostLogClean(s.HostLogJSONLPath(), opts)
}

// ReadReceipt loads the active installation receipt.
func (s *Session) ReadReceipt() (contracts.InstallReceipt, error) {
	return receipt.Read(s.layout.PlatformRoot())
}

// Control connects to the running launcher control channel via control.json.
func (s *Session) Control() (*control.Client, error) {
	return control.Connect(s.state)
}

// IsolatedEnv returns a deterministic environment slice isolating KB_HOME,
// XDG_DATA_HOME, and PATH without modifying os.Environ().
func (s *Session) IsolatedEnv() []string {
	return BuildIsolatedEnv(s.cfg)
}

// BuildIsolatedEnv constructs an isolated process environment map and converts
// it to KEY=VALUE entries.
func BuildIsolatedEnv(cfg Config) []string {
	env := make(map[string]string)
	for _, key := range []string{"HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TERM", "SYSTEMROOT"} {
		if v, ok := os.LookupEnv(key); ok {
			env[key] = v
		}
	}
	for _, key := range []string{"PLAYWRIGHT_BROWSERS_PATH", "NODE_PATH"} {
		if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
			env[key] = v
		}
	}
	if cfg.InstallRoot != "" {
		env["KB_PLATFORM_ROOT"] = cfg.InstallRoot
	}
	if cfg.KBHome != "" {
		env[contracts.KBHomeEnv] = cfg.KBHome
	}
	if cfg.XDGDataHome != "" {
		env["XDG_DATA_HOME"] = cfg.XDGDataHome
	}
	pathParts := make([]string, 0, len(cfg.ExtraPATH)+2)
	for _, p := range cfg.ExtraPATH {
		if strings.TrimSpace(p) != "" {
			pathParts = append(pathParts, p)
		}
	}
	if cfg.InstallRoot != "" {
		binDir := filepath.Join(cfg.InstallRoot, "current", ".kb", "v2", "bin")
		pathParts = append(pathParts, binDir)
	}
	if sysPath := os.Getenv("PATH"); sysPath != "" {
		pathParts = append(pathParts, sysPath)
	}
	if len(pathParts) > 0 {
		env["PATH"] = strings.Join(pathParts, string(os.PathListSeparator))
	}
	for k, v := range cfg.Env {
		env[k] = v
	}
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

// Start launches the supervised platform host via kb-create/v2/host.
func (s *Session) Start(ctx context.Context) (createhost.Info, error) {
	if s.runner == nil {
		runner, err := createhost.NewRunner(s.layout.InstallRoot())
		if err != nil {
			return createhost.Info{}, fmt.Errorf("create host runner: %w", err)
		}
		if s.cfg.HTTPClient != nil {
			runner.HTTP = s.cfg.HTTPClient
		}
		s.runner = runner
		if s.cfg.HealthURL == "" {
			s.cfg.HealthURL = runner.Spec.HealthURL
		}
	}
	return s.runner.Start(ctx)
}

// Stop gracefully stops the supervised host via kb-create/v2/host.
func (s *Session) Stop(ctx context.Context) (createhost.StopResult, error) {
	runner := s.runner
	if runner == nil {
		recorded, err := createhost.NewRecordedRunner(s.layout.InstallRoot())
		if err != nil {
			// Nothing recorded / never installed — treat as cleanly stopped.
			return createhost.StopResult{Runner: "process", WasRunning: false}, nil
		}
		runner = recorded
	}
	return runner.Stop(ctx)
}

// Status returns the current host status from kb-create/v2/host.
func (s *Session) Status(ctx context.Context) (createhost.Status, error) {
	runner := s.runner
	if runner == nil {
		recorded, err := createhost.NewRecordedRunner(s.layout.InstallRoot())
		if err != nil {
			return createhost.Status{Runner: "process", State: createhost.StateStopped}, nil
		}
		runner = recorded
	}
	return runner.Status(ctx)
}

// WaitHealthy polls healthURL until it returns HTTP 2xx or timeout/ctx expires.
func (s *Session) WaitHealthy(ctx context.Context, healthURL string, timeout time.Duration) error {
	target := healthURL
	if target == "" {
		target = s.cfg.HealthURL
	}
	if timeout <= 0 {
		timeout = s.cfg.ReadyTimeout
	}
	return WaitHealthy(ctx, target, timeout, s.cfg.PollInterval, s.cfg.HTTPClient)
}

// WaitHealthy polls healthURL until it returns 2xx or the deadline expires.
func WaitHealthy(ctx context.Context, healthURL string, timeout, interval time.Duration, client *http.Client) error {
	if strings.TrimSpace(healthURL) == "" {
		return errors.New("health URL is required")
	}
	if timeout <= 0 {
		timeout = DefaultReadyTimeout
	}
	if interval <= 0 {
		interval = DefaultPollInterval
	}
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	deadlineCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var lastErr error
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		req, err := http.NewRequestWithContext(deadlineCtx, http.MethodGet, healthURL, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil
			}
			lastErr = fmt.Errorf("health endpoint returned HTTP %d", resp.StatusCode)
		} else {
			lastErr = err
		}

		select {
		case <-deadlineCtx.Done():
			if lastErr != nil {
				return fmt.Errorf("host did not become healthy at %s within %s: %w", healthURL, timeout, lastErr)
			}
			return fmt.Errorf("host did not become healthy at %s within %s: %w", healthURL, timeout, deadlineCtx.Err())
		case <-ticker.C:
		}
	}
}

// ExecOptions customizes a single CLI invocation without mutating the session environment.
type ExecOptions struct {
	ClaimID      string
	Cwd          string
	Env          map[string]string
	UnsetEnv     []string
	AllowNonZero bool
}

// Exec runs a CLI command inside the isolated environment and records a
// redacted invocation record for diagnostics and case evidence.
func (s *Session) Exec(ctx context.Context, claimID, cwd, name string, args ...string) (ExecResult, error) {
	return s.ExecWithOptions(ctx, ExecOptions{
		ClaimID: claimID,
		Cwd:     cwd,
	}, name, args...)
}

// ExecWithOptions runs a CLI command inside a copy of the isolated environment
// with per-invocation Env overrides and UnsetEnv removals applied without
// mutating s.cfg.Env. When AllowNonZero is true, non-zero exit codes captured
// via *exec.ExitError return a nil error while launch, timeout, and cancellation
// errors still fail.
func (s *Session) ExecWithOptions(ctx context.Context, opts ExecOptions, name string, args ...string) (ExecResult, error) {
	started := time.Now().UTC()
	cmdEnv := mergeEnvSlice(s.IsolatedEnv(), opts.Env, opts.UnsetEnv)
	resolvedName := resolveCommandInEnv(name, cmdEnv)
	cmd := exec.CommandContext(ctx, resolvedName, args...)
	if opts.Cwd != "" {
		cmd.Dir = opts.Cwd
	}
	cmd.Env = cmdEnv
	redactEnv := mergeEnvMaps(s.cfg.Env, opts.Env)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	finished := time.Now().UTC()

	exitCode := 0
	errMsg := ""
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
			if opts.AllowNonZero && ctx.Err() == nil {
				runErr = nil
			}
		} else {
			exitCode = -1
		}
		if runErr != nil {
			errMsg = runErr.Error()
		}
	}

	argv := append([]string{name}, args...)
	rec := diag.InvocationRecord{
		Command:    name,
		Argv:       diag.RedactArgv(argv, redactEnv),
		Cwd:        opts.Cwd,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     diag.RedactText(stdout.String(), redactEnv),
		Stderr:     diag.RedactText(stderr.String(), redactEnv),
		ClaimID:    opts.ClaimID,
		Error:      diag.RedactText(errMsg, redactEnv),
	}

	s.mu.Lock()
	s.invocations = append(s.invocations, rec)
	s.mu.Unlock()

	return ExecResult{
		ExitCode: exitCode,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		Record:   rec,
	}, runErr
}

func resolveCommandInEnv(name string, env []string) string {
	if name == "" || strings.ContainsAny(name, `/\`) {
		return name
	}
	pathVal := ""
	for _, entry := range env {
		if k, v, ok := strings.Cut(entry, "="); ok && k == "PATH" {
			pathVal = v
		}
	}
	if pathVal == "" {
		return name
	}
	for _, dir := range filepath.SplitList(pathVal) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return name
}

func mergeEnvSlice(base []string, overrides map[string]string, unset []string) []string {
	if len(overrides) == 0 && len(unset) == 0 {
		return base
	}
	env := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			env[k] = v
		}
	}
	for _, rawKey := range unset {
		if k := strings.TrimSpace(rawKey); k != "" {
			delete(env, k)
		}
	}
	for k, v := range overrides {
		env[k] = v
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+env[k])
	}
	return out
}

func mergeEnvMaps(base, overrides map[string]string) map[string]string {
	if len(overrides) == 0 {
		return base
	}
	out := make(map[string]string, len(base)+len(overrides))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overrides {
		out[k] = v
	}
	return out
}

// Invocations returns a snapshot of recorded CLI invocations.
func (s *Session) Invocations() []diag.InvocationRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]diag.InvocationRecord, len(s.invocations))
	copy(out, s.invocations)
	return out
}
