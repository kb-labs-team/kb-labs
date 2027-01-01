package primitives

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

var (
	// ErrPathTraversal indicates a requested path escapes its allowed root.
	ErrPathTraversal = errors.New("path escapes allowed root")
)

// ResolveSafePath resolves relPath strictly inside root, rejecting absolute
// paths, ".." traversal, and symlink escapes through existing ancestors.
func ResolveSafePath(root, relPath string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("workspace root is required")
	}
	if strings.ContainsRune(root, 0) || strings.ContainsRune(relPath, 0) {
		return "", fmt.Errorf("%w: null byte in path is not allowed", ErrPathTraversal)
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve workspace root: %w", err)
	}
	resolvedRoot := absRoot
	if eval, err := filepath.EvalSymlinks(absRoot); err == nil {
		resolvedRoot = eval
	}

	cleaned := filepath.Clean(relPath)
	if filepath.IsAbs(cleaned) {
		return "", fmt.Errorf("%w: absolute path %q is not allowed", ErrPathTraversal, relPath)
	}
	candidate := filepath.Join(absRoot, cleaned)
	if !isWithin(absRoot, candidate) {
		return "", fmt.Errorf("%w: %q", ErrPathTraversal, relPath)
	}

	// Walk up to the deepest existing ancestor and resolve symlinks so creating
	// a new file through a symlinked directory cannot escape resolvedRoot.
	cur := candidate
	var missing []string
	for {
		eval, err := filepath.EvalSymlinks(cur)
		if err == nil {
			target := eval
			for i := len(missing) - 1; i >= 0; i-- {
				target = filepath.Join(target, missing[i])
			}
			if !isWithin(resolvedRoot, target) {
				return "", fmt.Errorf("%w: symlink target escapes root for %q", ErrPathTraversal, relPath)
			}
			return target, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("resolve path %q: %w", relPath, err)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
	return candidate, nil
}

// ResolveSafePathWithAllowed resolves rawPath strictly inside root (for relative
// paths) or inside one of allowedRoots (for absolute paths), rejecting traversal
// and symlink escapes outside the matched root.
func ResolveSafePathWithAllowed(root string, allowedRoots []string, rawPath string) (string, error) {
	if strings.ContainsRune(rawPath, 0) {
		return "", fmt.Errorf("%w: null byte in path is not allowed", ErrPathTraversal)
	}
	cleaned := filepath.Clean(rawPath)
	if filepath.IsAbs(cleaned) {
		for _, allowed := range allowedRoots {
			if strings.TrimSpace(allowed) == "" {
				continue
			}
			absAllowed, err := filepath.Abs(allowed)
			if err != nil {
				continue
			}
			if isWithin(absAllowed, cleaned) {
				if rel, relErr := filepath.Rel(absAllowed, cleaned); relErr == nil {
					return ResolveSafePath(absAllowed, rel)
				}
			}
			if evalAllowed, err := filepath.EvalSymlinks(absAllowed); err == nil && evalAllowed != absAllowed {
				if isWithin(evalAllowed, cleaned) {
					if rel, relErr := filepath.Rel(evalAllowed, cleaned); relErr == nil {
						return ResolveSafePath(evalAllowed, rel)
					}
				}
			}
		}
		return "", fmt.Errorf("%w: absolute path %q is not allowed", ErrPathTraversal, rawPath)
	}
	return ResolveSafePath(root, rawPath)
}

func isWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

// FSParams defines parameters for the canonical `fs` primitive.
type FSParams struct {
	Action  string `json:"action"` // write | read | exists | mkdir | assert-contains | assert-absent
	Path    string `json:"path"`
	Content string `json:"content,omitempty"`
	Text    string `json:"text,omitempty"` // alias for Content in assert-* actions
	Mode    uint32 `json:"mode,omitempty"`
}

// FSResult returns the outcome of an `fs` operation.
type FSResult struct {
	Action  string `json:"action"`
	Path    string `json:"path"`
	Exists  bool   `json:"exists,omitempty"`
	Content string `json:"content,omitempty"`
	Matched bool   `json:"matched,omitempty"`
}

// RunFS performs workspace-confined filesystem operations and assertions.
func RunFS(p FSParams, state *State) (*FSResult, error) {
	if state == nil || strings.TrimSpace(state.WorkspaceRoot) == "" {
		return nil, errors.New("fs primitive requires State.WorkspaceRoot")
	}
	action := strings.ToLower(strings.TrimSpace(p.Action))
	if action == "" {
		return nil, errors.New("fs primitive requires action")
	}
	fullPath, err := ResolveSafePathWithAllowed(state.WorkspaceRoot, state.AllowedRoots, p.Path)
	if err != nil {
		return nil, err
	}

	res := &FSResult{Action: action, Path: p.Path}
	needle := p.Content
	if needle == "" {
		needle = p.Text
	}

	switch action {
	case "mkdir":
		perm := os.FileMode(p.Mode)
		if perm == 0 {
			perm = 0o755
		}
		if err := os.MkdirAll(fullPath, perm); err != nil {
			return nil, fmt.Errorf("fs mkdir %q: %w", p.Path, err)
		}
		res.Exists = true
		return res, nil
	case "write":
		perm := os.FileMode(p.Mode)
		if perm == 0 {
			perm = 0o644
		}
		if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
			return nil, fmt.Errorf("fs write mkdir parent %q: %w", p.Path, err)
		}
		if err := os.WriteFile(fullPath, []byte(p.Content), perm); err != nil {
			return nil, fmt.Errorf("fs write %q: %w", p.Path, err)
		}
		res.Exists = true
		return res, nil
	case "read":
		data, err := os.ReadFile(fullPath)
		if err != nil {
			return nil, fmt.Errorf("fs read %q: %w", p.Path, err)
		}
		res.Exists = true
		res.Content = string(data)
		return res, nil
	case "exists":
		_, err := os.Stat(fullPath)
		if err == nil {
			res.Exists = true
			return res, nil
		}
		if errors.Is(err, os.ErrNotExist) {
			res.Exists = false
			return res, nil
		}
		return nil, fmt.Errorf("fs exists %q: %w", p.Path, err)
	case "assert-contains":
		if needle == "" {
			return nil, errors.New("fs assert-contains requires content or text")
		}
		data, err := os.ReadFile(fullPath)
		if err != nil {
			return nil, fmt.Errorf("fs assert-contains read %q: %w", p.Path, err)
		}
		if !strings.Contains(string(data), needle) {
			return nil, fmt.Errorf("fs assert-contains failed: %q does not contain expected text", p.Path)
		}
		res.Exists = true
		res.Matched = true
		return res, nil
	case "assert-absent":
		info, err := os.Stat(fullPath)
		if errors.Is(err, os.ErrNotExist) {
			res.Exists = false
			res.Matched = true
			return res, nil
		}
		if err != nil {
			return nil, fmt.Errorf("fs assert-absent stat %q: %w", p.Path, err)
		}
		if needle == "" {
			return nil, fmt.Errorf("fs assert-absent failed: %q exists", p.Path)
		}
		if info.IsDir() {
			return nil, fmt.Errorf("fs assert-absent failed: %q is a directory", p.Path)
		}
		data, err := os.ReadFile(fullPath)
		if err != nil {
			return nil, fmt.Errorf("fs assert-absent read %q: %w", p.Path, err)
		}
		if strings.Contains(string(data), needle) {
			return nil, fmt.Errorf("fs assert-absent failed: %q contains forbidden text", p.Path)
		}
		res.Exists = true
		res.Matched = true
		return res, nil
	default:
		return nil, fmt.Errorf("unsupported fs action %q", p.Action)
	}
}

// GitParams defines parameters for the canonical `git` primitive.
// It always executes `git` via an argv slice (never a shell string).
type GitParams struct {
	Action  string   `json:"action"` // init | add | commit | status | diff | rev-parse
	Dir     string   `json:"dir,omitempty"`
	Args    []string `json:"args,omitempty"`
	Message string   `json:"message,omitempty"`
	Paths   []string `json:"paths,omitempty"`
	Ref     string   `json:"ref,omitempty"`
}

// GitResult captures the outcome of a `git` invocation.
type GitResult struct {
	Action   string   `json:"action"`
	Argv     []string `json:"argv"`
	ExitCode int      `json:"exitCode"`
	Stdout   string   `json:"stdout"`
	Stderr   string   `json:"stderr"`
}

// RunGit runs an isolated git command (no system/global config, deterministic
// author/committer identity defaults, argv slice only).
func RunGit(ctx context.Context, p GitParams, state *State) (*GitResult, error) {
	action := strings.ToLower(strings.TrimSpace(p.Action))
	var args []string
	switch action {
	case "init":
		args = append([]string{"init"}, p.Args...)
	case "add":
		args = []string{"add"}
		if len(p.Paths) > 0 {
			args = append(args, p.Paths...)
		} else if len(p.Args) > 0 {
			args = append(args, p.Args...)
		} else {
			args = append(args, "-A")
		}
	case "commit":
		args = []string{"commit"}
		if p.Message != "" {
			args = append(args, "-m", p.Message)
		}
		args = append(args, p.Args...)
	case "status":
		args = []string{"status"}
		if len(p.Args) == 0 {
			args = append(args, "--short")
		} else {
			args = append(args, p.Args...)
		}
	case "diff":
		args = append([]string{"diff"}, p.Args...)
	case "rev-parse":
		args = []string{"rev-parse"}
		if p.Ref != "" {
			args = append(args, p.Ref)
		} else if len(p.Args) > 0 {
			args = append(args, p.Args...)
		} else {
			args = append(args, "HEAD")
		}
	default:
		return nil, fmt.Errorf("unsupported git action %q", p.Action)
	}

	dir := ""
	if state != nil && strings.TrimSpace(state.WorkspaceRoot) != "" {
		rel := strings.TrimSpace(p.Dir)
		if rel == "" {
			rel = "."
		}
		resolved, err := ResolveSafePathWithAllowed(state.WorkspaceRoot, state.AllowedRoots, rel)
		if err != nil {
			return nil, err
		}
		dir = resolved
	} else if p.Dir != "" {
		dir = p.Dir
	}

	cmd := exec.CommandContext(ctx, "git", args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = isolatedGitEnv(state.env())

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	runErr := cmd.Run()

	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}

	secrets := state.allSecrets()
	res := &GitResult{
		Action:   action,
		Argv:     diag.RedactArgv(append([]string{"git"}, args...), state.env(), secrets...),
		ExitCode: exitCode,
		Stdout:   diag.RedactText(stdout.String(), state.env(), secrets...),
		Stderr:   diag.RedactText(stderr.String(), state.env(), secrets...),
	}
	if runErr != nil {
		return res, fmt.Errorf("git %s failed (exit %d): %s", action, exitCode, strings.TrimSpace(res.Stderr))
	}
	if action == "init" && dir != "" {
		// Persist repo-local author/committer identity so subsequent CLI subprocesses
		// (for example `kb commit commit`) can create commits without global gitconfig.
		for _, kv := range [][2]string{
			{"user.name", "KB Journey"},
			{"user.email", "journey@kb-labs.local"},
		} {
			cfgCmd := exec.CommandContext(ctx, "git", "config", kv[0], kv[1])
			cfgCmd.Dir = dir
			cfgCmd.Env = isolatedGitEnv(state.env())
			_ = cfgCmd.Run()
		}
	}
	return res, nil
}

func isolatedGitEnv(extra map[string]string) []string {
	envMap := map[string]string{
		"PATH":                os.Getenv("PATH"),
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   os.DevNull,
		"GIT_TERMINAL_PROMPT": "0",
		"GIT_AUTHOR_NAME":     "KB Journey",
		"GIT_AUTHOR_EMAIL":    "journey@kb-labs.local",
		"GIT_COMMITTER_NAME":  "KB Journey",
		"GIT_COMMITTER_EMAIL": "journey@kb-labs.local",
		"LC_ALL":              "C",
	}
	if tmp, ok := os.LookupEnv("TMPDIR"); ok {
		envMap["TMPDIR"] = tmp
	}
	for k, v := range extra {
		if strings.HasPrefix(k, "GIT_") {
			envMap[k] = v
		}
	}
	out := make([]string, 0, len(envMap))
	for k, v := range envMap {
		out = append(out, k+"="+v)
	}
	return out
}

// LogsParams defines parameters for the canonical `logs` primitive.
type LogsParams struct {
	Action string `json:"action"` // read | assert-contains | assert-absent | window
	Path   string `json:"path"`
	Text   string `json:"text,omitempty"`
	Since  string `json:"since,omitempty"` // RFC3339/RFC3339Nano
	Until  string `json:"until,omitempty"` // RFC3339/RFC3339Nano
	SkewMs int    `json:"skewMs,omitempty"`
}

// LogsResult returns redacted log text or filtered lines.
type LogsResult struct {
	Action  string   `json:"action"`
	Path    string   `json:"path"`
	Content string   `json:"content,omitempty"`
	Lines   []string `json:"lines,omitempty"`
	Matched bool     `json:"matched,omitempty"`
}

// RunLogs reads, asserts on, and windows log files with diag.RedactText applied.
func RunLogs(p LogsParams, state *State) (*LogsResult, error) {
	action := strings.ToLower(strings.TrimSpace(p.Action))
	if action == "" {
		return nil, errors.New("logs primitive requires action")
	}
	baseDir := ""
	if state != nil {
		baseDir = strings.TrimSpace(state.LogDir)
		if baseDir == "" {
			baseDir = strings.TrimSpace(state.WorkspaceRoot)
		}
	}
	var fullPath string
	if baseDir != "" {
		resolved, err := ResolveSafePathWithAllowed(baseDir, state.AllowedRoots, p.Path)
		if err != nil {
			return nil, err
		}
		fullPath = resolved
	} else {
		return nil, errors.New("logs primitive requires State.LogDir or State.WorkspaceRoot")
	}

	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return nil, fmt.Errorf("logs %s read %q: %w", action, p.Path, err)
	}
	secrets := state.allSecrets()
	redacted := diag.RedactText(string(raw), state.env(), secrets...)

	res := &LogsResult{Action: action, Path: p.Path}
	switch action {
	case "read":
		res.Content = redacted
		return res, nil
	case "assert-contains":
		if p.Text == "" {
			return nil, errors.New("logs assert-contains requires text")
		}
		if !strings.Contains(string(raw), p.Text) {
			return nil, fmt.Errorf("logs assert-contains failed: %q does not contain expected text", p.Path)
		}
		res.Matched = true
		return res, nil
	case "assert-absent":
		if p.Text == "" {
			return nil, errors.New("logs assert-absent requires text")
		}
		if strings.Contains(string(raw), p.Text) {
			return nil, fmt.Errorf("logs assert-absent failed: %q contains forbidden text", p.Path)
		}
		res.Matched = true
		return res, nil
	case "window":
		var since, until time.Time
		if p.Since != "" {
			since, err = time.Parse(time.RFC3339Nano, p.Since)
			if err != nil {
				return nil, fmt.Errorf("parse logs since timestamp: %w", err)
			}
		}
		if p.Until != "" {
			until, err = time.Parse(time.RFC3339Nano, p.Until)
			if err != nil {
				return nil, fmt.Errorf("parse logs until timestamp: %w", err)
			}
		}
		skew := time.Duration(p.SkewMs) * time.Millisecond
		if !since.IsZero() && skew > 0 {
			since = since.Add(-skew)
		}
		if !until.IsZero() && skew > 0 {
			until = until.Add(skew)
		}
		lines := filterLogWindow(string(raw), since, until, state.env(), secrets)
		res.Lines = lines
		if len(lines) > 0 {
			res.Content = strings.Join(lines, "\n") + "\n"
		}
		res.Matched = len(lines) > 0
		return res, nil
	default:
		return nil, fmt.Errorf("unsupported logs action %q", p.Action)
	}
}

func filterLogWindow(content string, since, until time.Time, env map[string]string, extraSecrets []string) []string {
	scanner := bufio.NewScanner(strings.NewReader(content))
	scanner.Buffer(make([]byte, 0, 64*1024), diag.MaxLogLineBytes)
	var out []string
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		ts, ok := parseLogLineTimestamp(line)
		if !ok {
			continue
		}
		if !since.IsZero() && ts.Before(since) {
			continue
		}
		if !until.IsZero() && ts.After(until) {
			continue
		}
		out = append(out, diag.RedactText(line, env, extraSecrets...))
	}
	return out
}

func parseLogLineTimestamp(line string) (time.Time, bool) {
	var obj map[string]any
	if err := json.Unmarshal([]byte(line), &obj); err != nil {
		return time.Time{}, false
	}
	for _, key := range []string{"time", "ts", "timestamp", "@timestamp"} {
		raw, ok := obj[key]
		if !ok {
			continue
		}
		switch v := raw.(type) {
		case string:
			if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
				return t.UTC(), true
			}
			if n, err := strconv.ParseInt(v, 10, 64); err == nil {
				return epochToTime(n), true
			}
		case float64:
			return epochToTime(int64(v)), true
		}
	}
	return time.Time{}, false
}

func epochToTime(n int64) time.Time {
	if n > 1e12 {
		return time.UnixMilli(n).UTC()
	}
	return time.Unix(n, 0).UTC()
}
