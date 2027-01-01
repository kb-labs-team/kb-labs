// Package primitives provides the shared, typed, reusable Journey testing
// primitives and central dispatcher across cli, http, mcp, pty, auth, host,
// git, fs, logs, and playwright.
package primitives

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/playwright"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
	"github.com/kb-labs/kb-journey/internal/primitives/pty"
)

// Canonical primitive names exposed by the central dispatcher.
const (
	NameCLI        = "cli"
	NameHTTP       = "http"
	NameMCP        = "mcp"
	NamePTY        = "pty"
	NameAuth       = "auth"
	NameHost       = "host"
	NameGit        = "git"
	NameFS         = "fs"
	NameLogs       = "logs"
	NamePlaywright = "playwright"
)

// CanonicalNames returns all supported canonical primitive names in stable order.
func CanonicalNames() []string {
	return []string{
		NameCLI,
		NameHTTP,
		NameMCP,
		NamePTY,
		NameAuth,
		NameHost,
		NameGit,
		NameFS,
		NameLogs,
		NamePlaywright,
	}
}

// ErrUnknownPrimitive indicates Dispatch was called with an unregistered name.
var ErrUnknownPrimitive = errors.New("unknown primitive")

// PlaywrightRunner executes Playwright specs and returns a parsed report.
type PlaywrightRunner func(ctx context.Context, cfg playwright.RunConfig) (*playwright.ParsedReport, error)

// State holds shared runtime handles and isolation boundaries for primitive calls.
type State struct {
	WorkspaceRoot    string
	AllowedRoots     []string
	LogDir           string
	PTYArtifactDir   string
	BaseURL          string
	Host             *host.Session
	Auth             *auth.Manager
	ActiveAuth       *auth.Session
	HTTPClient       *http.Client
	Env              map[string]string
	ExtraSecrets     []string
	LoginDirect      func(ctx context.Context, origin, email, password string, role auth.Role, mode auth.Mode) (*auth.Session, error)
	PlaywrightRunner PlaywrightRunner

	mu          sync.Mutex
	ptySessions map[string]*pty.Session
}

// Close terminates and cleans up any active PTY sessions tracked by State.
func (s *State) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	sessions := make([]*pty.Session, 0, len(s.ptySessions))
	for id, sess := range s.ptySessions {
		sessions = append(sessions, sess)
		delete(s.ptySessions, id)
	}
	s.mu.Unlock()

	var firstErr error
	for _, sess := range sessions {
		if err := sess.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// SetPTYSession registers a PTY session under id (closing any previous session with that id).
func (s *State) SetPTYSession(id string, sess *pty.Session) {
	if id == "" {
		id = "default"
	}
	s.mu.Lock()
	if s.ptySessions == nil {
		s.ptySessions = make(map[string]*pty.Session)
	}
	prev := s.ptySessions[id]
	if sess == nil {
		delete(s.ptySessions, id)
	} else {
		s.ptySessions[id] = sess
	}
	s.mu.Unlock()
	if prev != nil && prev != sess {
		_ = prev.Close()
	}
}

// PTYSession retrieves the registered PTY session for id.
func (s *State) PTYSession(id string) *pty.Session {
	if s == nil {
		return nil
	}
	if id == "" {
		id = "default"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ptySessions[id]
}

func (s *State) env() map[string]string {
	if s == nil {
		return nil
	}
	return s.Env
}

func (s *State) httpClient() *http.Client {
	if s != nil && s.HTTPClient != nil {
		return s.HTTPClient
	}
	return http.DefaultClient
}

func (s *State) allSecrets() []string {
	if s == nil {
		return nil
	}
	out := append([]string(nil), s.ExtraSecrets...)
	if s.ActiveAuth != nil {
		out = append(out, s.ActiveAuth.Secrets()...)
	}
	if s.Auth != nil {
		out = append(out, s.Auth.Secrets()...)
	}
	return out
}

func (s *State) resolveAuthSession(ctx context.Context, role auth.Role, mode auth.Mode) (*auth.Session, error) {
	if s == nil {
		return nil, nil
	}
	if role != "" || mode != "" {
		if s.Auth == nil {
			return nil, errors.New("auth role/mode requested but State.Auth is nil")
		}
		if mode == "" {
			mode = auth.ModeBearer
		}
		if role == "" {
			role = auth.RoleAdmin
		}
		return s.Auth.Session(ctx, role, mode)
	}
	return s.ActiveAuth, nil
}

// CLIParams defines an argv-based CLI invocation routed through internal/host.
// Shell strings are never supported.
type CLIParams struct {
	ClaimID      string            `json:"claimId,omitempty"`
	Cwd          string            `json:"cwd,omitempty"`
	Command      string            `json:"command"`
	Args         []string          `json:"args,omitempty"`
	Env          map[string]string `json:"env,omitempty"`
	UnsetEnv     []string          `json:"unsetEnv,omitempty"`
	AllowNonZero bool              `json:"allowNonZero,omitempty"`
}

// CLIResult holds the redacted outcome of a CLI invocation.
type CLIResult struct {
	ExitCode int                   `json:"exitCode"`
	Stdout   string                `json:"stdout"`
	Stderr   string                `json:"stderr"`
	Record   diag.InvocationRecord `json:"record"`
}

// RunCLI executes an argv-based command via State.Host.
func RunCLI(ctx context.Context, p CLIParams, state *State) (*CLIResult, error) {
	if state == nil || state.Host == nil {
		return nil, errors.New("cli primitive requires State.Host")
	}
	if strings.TrimSpace(p.Command) == "" {
		return nil, errors.New("cli primitive requires non-empty command")
	}
	cwd := p.Cwd
	if cwd != "" && state.WorkspaceRoot != "" {
		resolved, err := ResolveSafePathWithAllowed(state.WorkspaceRoot, state.AllowedRoots, cwd)
		if err != nil {
			return nil, err
		}
		cwd = resolved
	}
	res, err := state.Host.ExecWithOptions(ctx, host.ExecOptions{
		ClaimID:      p.ClaimID,
		Cwd:          cwd,
		Env:          p.Env,
		UnsetEnv:     p.UnsetEnv,
		AllowNonZero: p.AllowNonZero,
	}, p.Command, p.Args...)
	redactEnv := state.env()
	if len(p.Env) > 0 {
		merged := make(map[string]string, len(redactEnv)+len(p.Env))
		for k, v := range redactEnv {
			merged[k] = v
		}
		for k, v := range p.Env {
			merged[k] = v
		}
		redactEnv = merged
	}
	secrets := state.allSecrets()
	out := &CLIResult{
		ExitCode: res.ExitCode,
		Stdout:   diag.RedactText(res.Stdout, redactEnv, secrets...),
		Stderr:   diag.RedactText(res.Stderr, redactEnv, secrets...),
		Record:   res.Record,
	}
	if err != nil {
		return out, fmt.Errorf("cli %q failed (exit %d): %s", p.Command, res.ExitCode, diag.RedactText(err.Error(), redactEnv, secrets...))
	}
	return out, nil
}

// HostParams defines lifecycle operations delegated to internal/host.
type HostParams struct {
	Action    string `json:"action"` // start | stop | status | wait-healthy
	HealthURL string `json:"healthUrl,omitempty"`
	TimeoutMs int    `json:"timeoutMs,omitempty"`
}

// RunHost delegates host lifecycle management to State.Host.
func RunHost(ctx context.Context, p HostParams, state *State) (any, error) {
	if state == nil || state.Host == nil {
		return nil, errors.New("host primitive requires State.Host")
	}
	switch strings.ToLower(strings.TrimSpace(p.Action)) {
	case "start":
		return state.Host.Start(ctx)
	case "stop":
		return state.Host.Stop(ctx)
	case "status":
		return state.Host.Status(ctx)
	case "wait-healthy":
		timeout := time.Duration(p.TimeoutMs) * time.Millisecond
		return map[string]any{"healthy": true}, state.Host.WaitHealthy(ctx, p.HealthURL, timeout)
	default:
		return nil, fmt.Errorf("unsupported host action %q", p.Action)
	}
}

// AuthParams defines declarative operations over State.Auth.
type AuthParams struct {
	Action           string    `json:"action"` // session | invalidate | clear | storage-state
	Role             auth.Role `json:"role,omitempty"`
	Mode             auth.Mode `json:"mode,omitempty"`
	Origin           string    `json:"origin,omitempty"`
	Email            string    `json:"email,omitempty"`
	PasswordEnv      string    `json:"passwordEnv,omitempty"`
	StorageStatePath string    `json:"storageStatePath,omitempty"`
}

// RunAuth performs session lookup, explicit login, cache invalidation, or storageState export.
func RunAuth(ctx context.Context, p AuthParams, state *State) (any, error) {
	if state == nil || state.Auth == nil {
		return nil, errors.New("auth primitive requires State.Auth")
	}
	action := strings.ToLower(strings.TrimSpace(p.Action))
	switch action {
	case "session":
		var (
			sess *auth.Session
			err  error
		)
		if (p.Email != "" || p.PasswordEnv != "") && state.LoginDirect != nil {
			password := ""
			if envName := strings.TrimSpace(p.PasswordEnv); envName != "" {
				var ok bool
				if state.Env != nil {
					password, ok = state.Env[envName]
				}
				if !ok {
					password, ok = os.LookupEnv(envName)
				}
				if !ok || password == "" {
					return nil, fmt.Errorf("auth password environment variable %q is not set", envName)
				}
				state.ExtraSecrets = append(state.ExtraSecrets, password)
			}
			origin := strings.TrimSpace(p.Origin)
			if origin == "" {
				origin = strings.TrimSpace(state.BaseURL)
			}
			role := p.Role
			if role == "" {
				role = auth.RoleAdmin
			}
			mode := p.Mode
			if mode == "" {
				mode = auth.ModeBearer
			}
			sess, err = state.LoginDirect(ctx, origin, strings.TrimSpace(p.Email), password, role, mode)
			if err != nil {
				return nil, fmt.Errorf("auth login failed: %s", diag.RedactText(err.Error(), state.env(), state.allSecrets()...))
			}
			if err := state.Auth.Put(sess); err != nil {
				return nil, err
			}
		} else {
			sess, err = state.Auth.Session(ctx, p.Role, p.Mode)
			if err != nil {
				return nil, err
			}
		}
		if p.StorageStatePath != "" {
			origin := strings.TrimSpace(p.Origin)
			if origin == "" {
				origin = strings.TrimSpace(state.BaseURL)
			}
			rawState, expErr := sess.ExportPlaywrightStorageState(origin)
			if expErr != nil {
				return nil, expErr
			}
			if mkErr := os.MkdirAll(filepath.Dir(p.StorageStatePath), 0o750); mkErr != nil {
				return nil, fmt.Errorf("create storageState directory: %w", mkErr)
			}
			if wErr := os.WriteFile(p.StorageStatePath, rawState, 0o600); wErr != nil {
				return nil, fmt.Errorf("write storageState file: %w", wErr)
			}
			if sess.Metadata == nil {
				sess.Metadata = make(map[string]string, 1)
			}
			sess.Metadata["storageStatePath"] = p.StorageStatePath
			_ = state.Auth.Put(sess)
		}
		state.ActiveAuth = sess
		out := map[string]any{
			"role":      sess.Role,
			"mode":      sess.Mode,
			"expiresAt": sess.EffectiveExpiryString(),
			"summary":   sess.String(),
		}
		if sess.Metadata != nil {
			if sp := sess.Metadata["storageStatePath"]; sp != "" {
				out["storageStatePath"] = sp
			}
		}
		return out, nil
	case "invalidate":
		state.Auth.Invalidate(p.Role, p.Mode)
		return map[string]any{"invalidated": true, "role": p.Role, "mode": p.Mode}, nil
	case "clear":
		state.Auth.Clear()
		state.ActiveAuth = nil
		return map[string]any{"cleared": true}, nil
	case "storage-state":
		sess, err := state.resolveAuthSession(ctx, p.Role, p.Mode)
		if err != nil {
			return nil, err
		}
		if sess == nil {
			return nil, errors.New("no active auth session for storage-state export")
		}
		data, err := sess.ExportPlaywrightStorageState(p.Origin)
		if err != nil {
			return nil, err
		}
		var parsed any
		if err := json.Unmarshal(data, &parsed); err != nil {
			return nil, err
		}
		return parsed, nil
	default:
		return nil, fmt.Errorf("unsupported auth action %q", p.Action)
	}
}

// PTYParams defines interactive pseudo-terminal operations managed in State.
type PTYParams struct {
	SessionID    string   `json:"sessionId,omitempty"`
	Action       string   `json:"action"` // start | wait-for | expect | send | send-line | type-secret | press | wait | close | transcript | assert-no-secret
	Command      string   `json:"command,omitempty"`
	Args         []string `json:"args,omitempty"`
	Dir          string   `json:"dir,omitempty"`
	Rows         uint16   `json:"rows,omitempty"`
	Cols         uint16   `json:"cols,omitempty"`
	Pattern      string   `json:"pattern,omitempty"`
	Regex        bool     `json:"regex,omitempty"`
	Text         string   `json:"text,omitempty"`
	SecretEnv    string   `json:"secretEnv,omitempty"`
	Key          string   `json:"key,omitempty"`
	Secrets      []string `json:"secrets,omitempty"`
	TimeoutMs    int      `json:"timeoutMs,omitempty"`
	AllowNonZero bool     `json:"allowNonZero,omitempty"`
}

// RunPTY dispatches interactive PTY actions against sessions stored in State.
func RunPTY(ctx context.Context, p PTYParams, state *State) (any, error) {
	if state == nil {
		return nil, errors.New("pty primitive requires State")
	}
	action := strings.ToLower(strings.TrimSpace(p.Action))
	id := p.SessionID
	if id == "" {
		id = "default"
	}

	if action == "start" {
		if strings.TrimSpace(p.Command) == "" {
			return nil, errors.New("pty start requires command")
		}
		dir := p.Dir
		if dir != "" && state.WorkspaceRoot != "" {
			resolved, err := ResolveSafePathWithAllowed(state.WorkspaceRoot, state.AllowedRoots, dir)
			if err != nil {
				return nil, err
			}
			dir = resolved
		}
		artifactDir := ""
		if strings.TrimSpace(state.PTYArtifactDir) != "" {
			artifactDir = filepath.Join(state.PTYArtifactDir, fmt.Sprintf("pty-%s-%d", diag.SanitizeSlug(id), time.Now().UTC().UnixNano()))
		}
		sess, err := pty.Start(ctx, p.Command, p.Args, pty.Options{
			Dir:          dir,
			Env:          state.Env,
			ExtraSecrets: state.allSecrets(),
			Rows:         p.Rows,
			Cols:         p.Cols,
			ArtifactDir:  artifactDir,
		})
		if err != nil {
			return nil, err
		}
		state.SetPTYSession(id, sess)
		return map[string]any{"sessionId": id, "started": true}, nil
	}

	sess := state.PTYSession(id)
	if sess == nil {
		return nil, fmt.Errorf("pty session %q not found", id)
	}

	snapshotName := func(suffix string) string {
		return fmt.Sprintf("%s-%s-%d", diag.SanitizeSlug(id), diag.SanitizeSlug(suffix), time.Now().UTC().UnixNano())
	}
	attachFailureSidecars := func(out map[string]any, err error) (map[string]any, error) {
		if out == nil {
			out = map[string]any{}
		}
		if snap, snapErr := sess.Snapshot(snapshotName(action + "-error")); snapErr == nil && snap != "" {
			out["snapshotPath"] = snap
		}
		return out, err
	}

	switch action {
	case "wait-for":
		waitCtx := ctx
		var cancel context.CancelFunc
		if p.TimeoutMs > 0 {
			waitCtx, cancel = context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
			defer cancel()
		}
		if err := sess.WaitFor(waitCtx, p.Pattern); err != nil {
			return attachFailureSidecars(nil, err)
		}
		out := map[string]any{"matched": true, "pattern": p.Pattern}
		if snap, snapErr := sess.Snapshot(snapshotName("wait-for")); snapErr == nil && snap != "" {
			out["snapshotPath"] = snap
		}
		return out, nil
	case "expect":
		expectCtx := ctx
		var cancel context.CancelFunc
		if p.TimeoutMs > 0 {
			expectCtx, cancel = context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
			defer cancel()
		}
		var matcher any = p.Pattern
		if p.Regex {
			re, err := regexp.Compile(p.Pattern)
			if err != nil {
				return attachFailureSidecars(nil, fmt.Errorf("compile pty regex: %w", err))
			}
			matcher = re
		}
		match, err := sess.Expect(expectCtx, matcher)
		if err != nil {
			return attachFailureSidecars(nil, err)
		}
		out := map[string]any{"match": diag.RedactText(match, state.env(), state.allSecrets()...)}
		if snap, snapErr := sess.Snapshot(snapshotName("expect")); snapErr == nil && snap != "" {
			out["snapshotPath"] = snap
		}
		return out, nil
	case "send":
		if err := sess.Send(p.Text); err != nil {
			return attachFailureSidecars(nil, err)
		}
		return map[string]any{"sent": true}, nil
	case "send-line":
		if err := sess.SendLine(p.Text); err != nil {
			return attachFailureSidecars(nil, err)
		}
		return map[string]any{"sent": true}, nil
	case "type-secret":
		envName := strings.TrimSpace(p.SecretEnv)
		if envName == "" {
			return attachFailureSidecars(nil, errors.New("pty type-secret requires secretEnv"))
		}
		var (
			secretVal string
			ok        bool
		)
		if state.Env != nil {
			secretVal, ok = state.Env[envName]
		}
		if !ok {
			secretVal, ok = os.LookupEnv(envName)
		}
		if !ok || secretVal == "" {
			return attachFailureSidecars(nil, fmt.Errorf("pty type-secret environment variable %q is not set or empty", envName))
		}
		typeCtx := ctx
		var cancel context.CancelFunc
		if p.TimeoutMs > 0 {
			typeCtx, cancel = context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
			defer cancel()
		}
		if err := sess.TypeSecret(typeCtx, []byte(secretVal)); err != nil {
			return attachFailureSidecars(nil, err)
		}
		return map[string]any{"typed": true, "secretEnv": envName}, nil
	case "press":
		if err := sess.Press(p.Key); err != nil {
			return attachFailureSidecars(nil, err)
		}
		return map[string]any{"pressed": true, "key": p.Key}, nil
	case "wait":
		waitCtx := ctx
		var cancel context.CancelFunc
		if p.TimeoutMs > 0 {
			waitCtx, cancel = context.WithTimeout(ctx, time.Duration(p.TimeoutMs)*time.Millisecond)
			defer cancel()
		}
		res, err := sess.WaitContext(waitCtx)
		out := map[string]any{
			"exited":      true,
			"exitCode":    res.ExitCode,
			"signal":      res.Signal,
			"ttyRestored": res.TTYRestored,
		}
		if snap, snapErr := sess.Snapshot(snapshotName("wait")); snapErr == nil && snap != "" {
			out["snapshotPath"] = snap
		}
		if err != nil {
			return out, err
		}
		if !p.AllowNonZero && (res.ExitCode != 0 || res.Signal != "") {
			if res.Signal != "" {
				return out, fmt.Errorf("pty process terminated by signal %s (exitCode=%d)", res.Signal, res.ExitCode)
			}
			return out, fmt.Errorf("pty process exited with code %d", res.ExitCode)
		}
		return out, nil
	case "close":
		snap, _ := sess.Snapshot(snapshotName("close"))
		cast := sess.CastPath()
		state.SetPTYSession(id, nil)
		out := map[string]any{"closed": true}
		if snap != "" {
			out["snapshotPath"] = snap
		}
		if cast != "" {
			if _, statErr := os.Stat(cast); statErr == nil {
				out["castPath"] = cast
			}
		}
		return out, nil
	case "transcript":
		return map[string]any{"transcript": sess.Transcript()}, nil
	case "assert-no-secret":
		if err := sess.AssertNoSecret(p.Secrets...); err != nil {
			return attachFailureSidecars(nil, err)
		}
		return map[string]any{"clean": true}, nil
	default:
		return nil, fmt.Errorf("unsupported pty action %q", p.Action)
	}
}

// PlaywrightParams wraps playwright.RunConfig for dispatch through the registry.
type PlaywrightParams struct {
	Command       string            `json:"command,omitempty"`
	Args          []string          `json:"args,omitempty"`
	Cwd           string            `json:"cwd,omitempty"`
	RunID         string            `json:"runId,omitempty"`
	Mode          string            `json:"mode,omitempty"`
	ReportDir     string            `json:"reportDir,omitempty"`
	AllowFlaky    bool              `json:"allowFlaky,omitempty"`
	CandidateID   string            `json:"candidateId,omitempty"`
	Profile       map[string]string `json:"profile,omitempty"`
	ExpectedCases []string          `json:"expectedCases,omitempty"`
	Env           map[string]string `json:"env,omitempty"`
}

// RunPlaywright runs Playwright via State.PlaywrightRunner (defaulting to internal/playwright.Run).
func RunPlaywright(ctx context.Context, p PlaywrightParams, state *State) (*playwright.ParsedReport, error) {
	cwd := p.Cwd
	if cwd != "" && state != nil && state.WorkspaceRoot != "" {
		resolved, err := ResolveSafePathWithAllowed(state.WorkspaceRoot, state.AllowedRoots, cwd)
		if err != nil {
			return nil, err
		}
		cwd = resolved
	}
	var envSlice []string
	var envMap map[string]string
	var secrets []string
	runner := playwright.Run
	mergedEnv := make(map[string]string)
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			mergedEnv[k] = v
		}
	}
	if state != nil {
		envMap = state.Env
		secrets = state.allSecrets()
		if state.PlaywrightRunner != nil {
			runner = state.PlaywrightRunner
		}
		if state.Host != nil {
			for _, entry := range state.Host.IsolatedEnv() {
				if k, v, ok := strings.Cut(entry, "="); ok {
					mergedEnv[k] = v
				}
			}
		}
		for k, v := range state.Env {
			mergedEnv[k] = v
		}
		if state.ActiveAuth != nil {
			for _, entry := range state.ActiveAuth.EnvForCLI() {
				if k, v, ok := strings.Cut(entry, "="); ok {
					mergedEnv[k] = v
				}
			}
		}
	}
	if len(p.Env) > 0 {
		redactEnv := make(map[string]string, len(envMap)+len(p.Env))
		for k, v := range envMap {
			redactEnv[k] = v
		}
		for k, v := range p.Env {
			mergedEnv[k] = v
			redactEnv[k] = v
		}
		envMap = redactEnv
	}
	if gw := strings.TrimSpace(mergedEnv["GATEWAY_URL"]); gw == "" {
		if kbGW := strings.TrimSpace(mergedEnv["KB_GATEWAY_URL"]); kbGW != "" {
			mergedEnv["GATEWAY_URL"] = kbGW
		} else if state != nil && strings.TrimSpace(state.BaseURL) != "" {
			mergedEnv["GATEWAY_URL"] = strings.TrimSpace(state.BaseURL)
		}
	}
	if strings.TrimSpace(mergedEnv["STUDIO_URL"]) == "" {
		if kbStudio := strings.TrimSpace(mergedEnv["KB_STUDIO_URL"]); kbStudio != "" {
			mergedEnv["STUDIO_URL"] = kbStudio
		} else if gw := strings.TrimSpace(mergedEnv["GATEWAY_URL"]); gw != "" {
			mergedEnv["STUDIO_URL"] = gw
		}
	}
	if gw := strings.TrimRight(strings.TrimSpace(mergedEnv["GATEWAY_URL"]), "/"); gw != "" {
		projID := strings.TrimSpace(mergedEnv["KB_STUDIO_PROJECT_ID"])
		if projID == "" {
			projID = strings.TrimSpace(mergedEnv["KB_PROJECT_ID"])
		}
		if strings.TrimSpace(mergedEnv["REST_URL"]) == "" {
			if projID != "" {
				mergedEnv["REST_URL"] = gw + "/api/v1/projects/" + url.PathEscape(projID) + "/rest"
			} else {
				mergedEnv["REST_URL"] = gw + "/api/v1"
			}
		}
		if strings.TrimSpace(mergedEnv["WORKFLOW_URL"]) == "" {
			if projID != "" {
				mergedEnv["WORKFLOW_URL"] = gw + "/api/v1/projects/" + url.PathEscape(projID) + "/workflow"
			} else {
				mergedEnv["WORKFLOW_URL"] = gw + "/api/v1"
			}
		}
	}
	keys := make([]string, 0, len(mergedEnv))
	for k := range mergedEnv {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	envSlice = make([]string, 0, len(keys))
	for _, k := range keys {
		envSlice = append(envSlice, k+"="+mergedEnv[k])
	}
	parsed, runErr := runner(ctx, playwright.RunConfig{
		Command: p.Command,
		Args:    p.Args,
		Cwd:     cwd,
		Env:     envSlice,
		ParseOptions: playwright.ParseOptions{
			RunID:        p.RunID,
			Mode:         p.Mode,
			ReportDir:    p.ReportDir,
			AllowFlaky:   false,
			CandidateID:  p.CandidateID,
			Profile:      p.Profile,
			Env:          envMap,
			ExtraSecrets: secrets,
		},
	})
	if err := verifyPlaywrightReport(parsed, p.ExpectedCases, runErr, envMap, secrets...); err != nil {
		return parsed, err
	}
	return parsed, nil
}

func sanitizeRunError(err error, env map[string]string, secrets ...string) error {
	if err == nil {
		return nil
	}
	raw := err.Error()
	redacted := diag.RedactText(raw, env, secrets...)
	if redacted != raw {
		return errors.New(redacted)
	}
	return err
}

func verifyPlaywrightReport(parsed *playwright.ParsedReport, expectedCases []string, runErr error, env map[string]string, secrets ...string) error {
	safeRunErr := sanitizeRunError(runErr, env, secrets...)
	if parsed == nil {
		if safeRunErr != nil {
			return safeRunErr
		}
		return errors.New("playwright verification failed: nil report")
	}

	var reasons []string
	if len(parsed.ReportErrors) > 0 {
		reasons = append(reasons, fmt.Sprintf("%d top-level report error(s): %s", len(parsed.ReportErrors), strings.Join(parsed.ReportErrors, "; ")))
	}
	if parsed.TotalSpecs == 0 {
		reasons = append(reasons, "report contained 0 specs")
	} else if parsed.ExecutedSpecs == 0 {
		reasons = append(reasons, fmt.Sprintf("executed 0 of %d specs (%d skipped)", parsed.TotalSpecs, parsed.SkippedCount))
	}
	if parsed.FailedCount > 0 {
		if len(parsed.FailedClaimIDs) > 0 {
			reasons = append(reasons, fmt.Sprintf("%d failed spec(s) (claims: %s)", parsed.FailedCount, strings.Join(parsed.FailedClaimIDs, ", ")))
		} else {
			var titles []string
			for _, f := range parsed.Failures {
				if f.Title != "" && len(titles) < 5 {
					titles = append(titles, f.Title)
				}
			}
			if len(titles) > 0 {
				reasons = append(reasons, fmt.Sprintf("%d failed spec(s) (%s)", parsed.FailedCount, strings.Join(titles, "; ")))
			} else {
				reasons = append(reasons, fmt.Sprintf("%d failed spec(s)", parsed.FailedCount))
			}
		}
	}
	if parsed.FlakyCount > 0 {
		if len(parsed.FlakyClaimIDs) > 0 {
			reasons = append(reasons, fmt.Sprintf("%d flaky spec(s) passed only on retry (claims: %s)", parsed.FlakyCount, strings.Join(parsed.FlakyClaimIDs, ", ")))
		} else {
			reasons = append(reasons, fmt.Sprintf("%d flaky spec(s) passed only on retry", parsed.FlakyCount))
		}
	}
	if parsed.SkippedCount > 0 {
		if len(parsed.SkippedClaimIDs) > 0 {
			reasons = append(reasons, fmt.Sprintf("%d skipped spec/project result(s) (claims: %s)", parsed.SkippedCount, strings.Join(parsed.SkippedClaimIDs, ", ")))
		} else {
			reasons = append(reasons, fmt.Sprintf("%d skipped spec/project result(s)", parsed.SkippedCount))
		}
	}

	passClaims := make(map[string]bool)
	failClaims := make(map[string]bool)
	var failClaimList []string
	if parsed.CaseRun != nil {
		for _, c := range parsed.CaseRun.Claims {
			if c.Status == "PASS" {
				passClaims[c.ClaimID] = true
			} else {
				if !failClaims[c.ClaimID] {
					failClaims[c.ClaimID] = true
					failClaimList = append(failClaimList, c.ClaimID)
				}
			}
		}
	}
	if len(failClaimList) > 0 && parsed.FailedCount == 0 && parsed.FlakyCount == 0 {
		reasons = append(reasons, fmt.Sprintf("failed claim(s) in report: %s", strings.Join(failClaimList, ", ")))
	}

	if len(expectedCases) > 0 {
		tainted := make(map[string]bool)
		for _, id := range parsed.FailedClaimIDs {
			tainted[id] = true
		}
		for _, id := range parsed.FlakyClaimIDs {
			tainted[id] = true
		}
		for _, id := range parsed.SkippedClaimIDs {
			tainted[id] = true
		}
		for id := range failClaims {
			tainted[id] = true
		}
		var missing []string
		seen := make(map[string]bool, len(expectedCases))
		for _, raw := range expectedCases {
			cid := strings.TrimSpace(raw)
			if cid == "" || seen[cid] {
				continue
			}
			seen[cid] = true
			if !passClaims[cid] || tainted[cid] {
				missing = append(missing, cid)
			}
		}
		if len(missing) > 0 {
			reasons = append(reasons, fmt.Sprintf("missing or unverified expected case claim(s): %s", strings.Join(missing, ", ")))
		}
	}

	if len(reasons) > 0 {
		verdictErr := fmt.Errorf("playwright verification failed: %s", diag.RedactText(strings.Join(reasons, "; "), env, secrets...))
		if safeRunErr != nil {
			return errors.Join(safeRunErr, verdictErr)
		}
		return verdictErr
	}
	if safeRunErr != nil {
		return fmt.Errorf("playwright verification failed: %w", safeRunErr)
	}
	return nil
}

// Dispatch invokes a canonical primitive by name with strictly typed parameter decoding.
func Dispatch(ctx context.Context, name string, params any, state *State) (any, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case NameCLI:
		p, err := decodeParams[CLIParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameCLI, err)
		}
		return RunCLI(ctx, p, state)
	case NameHTTP:
		p, err := decodeParams[HTTPParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameHTTP, err)
		}
		return DoHTTP(ctx, p, state)
	case NameMCP:
		p, err := decodeParams[MCPParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameMCP, err)
		}
		return DoMCP(ctx, p, state)
	case NamePTY:
		p, err := decodeParams[PTYParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NamePTY, err)
		}
		return RunPTY(ctx, p, state)
	case NameAuth:
		p, err := decodeParams[AuthParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameAuth, err)
		}
		return RunAuth(ctx, p, state)
	case NameHost:
		p, err := decodeParams[HostParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameHost, err)
		}
		return RunHost(ctx, p, state)
	case NameGit:
		p, err := decodeParams[GitParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameGit, err)
		}
		return RunGit(ctx, p, state)
	case NameFS:
		p, err := decodeParams[FSParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameFS, err)
		}
		return RunFS(p, state)
	case NameLogs:
		p, err := decodeParams[LogsParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NameLogs, err)
		}
		return RunLogs(p, state)
	case NamePlaywright:
		p, err := decodeParams[PlaywrightParams](params)
		if err != nil {
			return nil, fmt.Errorf("primitive %q invalid params: %w", NamePlaywright, err)
		}
		return RunPlaywright(ctx, p, state)
	default:
		return nil, fmt.Errorf("%w: %q", ErrUnknownPrimitive, name)
	}
}

func decodeParams[T any](raw any) (T, error) {
	var zero T
	if raw == nil {
		return zero, errors.New("params must not be nil")
	}
	if typed, ok := raw.(T); ok {
		return typed, nil
	}
	if ptr, ok := raw.(*T); ok {
		if ptr == nil {
			return zero, errors.New("params pointer must not be nil")
		}
		return *ptr, nil
	}
	var data []byte
	switch v := raw.(type) {
	case json.RawMessage:
		data = v
	case []byte:
		data = v
	default:
		var err error
		data, err = json.Marshal(raw)
		if err != nil {
			return zero, err
		}
	}
	var out T
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return zero, err
	}
	return out, nil
}
