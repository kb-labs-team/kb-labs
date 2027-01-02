package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/primitives"
	"github.com/kb-labs/kb-journey/internal/primitives/auth"
	"github.com/kb-labs/kb-journey/internal/spec"
)

// primitivesAdapterConfig configures the runtime bridge from spec.Executor to
// internal/primitives.Dispatch.
type primitivesAdapterConfig struct {
	WorkspaceRoot    string
	AllowedRoots     []string
	LogDir           string
	BaseURL          string
	InstallRoot      string
	Host             *host.Session
	Auth             *auth.Manager
	HTTPClient       *http.Client
	Env              map[string]string
	ExtraSecrets     []string
	LoginDirect      func(ctx context.Context, origin, email, password string, role auth.Role, mode auth.Mode) (*auth.Session, error)
	PlaywrightRunner primitives.PlaywrightRunner
}

// primitivesAdapter implements spec.PrimitiveExecutor by delegating every
// canonical primitive action to internal/primitives.Dispatch while managing the
// lifecycle of primitives.State and any auto-created temporary workspace root.
type primitivesAdapter struct {
	state            *primitives.State
	ownWorkspaceRoot bool
}

func newPrimitivesAdapter(cfg primitivesAdapterConfig) (*primitivesAdapter, error) {
	wsRoot := strings.TrimSpace(cfg.WorkspaceRoot)
	ownWS := false
	if wsRoot == "" {
		tmp, err := os.MkdirTemp("", "kb-journey-ws-*")
		if err != nil {
			return nil, fmt.Errorf("create temp workspace root: %w", err)
		}
		wsRoot = tmp
		ownWS = true
	} else {
		absWS, err := filepath.Abs(wsRoot)
		if err != nil {
			if ownWS {
				_ = os.RemoveAll(wsRoot)
			}
			return nil, fmt.Errorf("resolve workspace root: %w", err)
		}
		wsRoot = absWS
	}

	hostSess := cfg.Host
	if hostSess == nil && strings.TrimSpace(cfg.InstallRoot) != "" {
		var err error
		hostSess, err = host.NewSession(host.Config{
			InstallRoot: cfg.InstallRoot,
			Env:         cfg.Env,
			HTTPClient:  cfg.HTTPClient,
		})
		if err != nil {
			if ownWS {
				_ = os.RemoveAll(wsRoot)
			}
			return nil, err
		}
	}

	envCopy := make(map[string]string, len(cfg.Env))
	for k, v := range cfg.Env {
		envCopy[k] = v
	}

	var allowedRoots []string
	seenRoots := make(map[string]bool)
	addAllowed := func(r string) {
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			return
		}
		if absRoot, err := filepath.Abs(trimmed); err == nil {
			trimmed = absRoot
		}
		if !seenRoots[trimmed] {
			seenRoots[trimmed] = true
			allowedRoots = append(allowedRoots, trimmed)
		}
	}
	addAllowed(cfg.InstallRoot)
	for _, r := range cfg.AllowedRoots {
		addAllowed(r)
	}

	st := &primitives.State{
		WorkspaceRoot:    wsRoot,
		AllowedRoots:     allowedRoots,
		LogDir:           strings.TrimSpace(cfg.LogDir),
		BaseURL:          strings.TrimSpace(cfg.BaseURL),
		Host:             hostSess,
		Auth:             cfg.Auth,
		HTTPClient:       cfg.HTTPClient,
		Env:              envCopy,
		ExtraSecrets:     append([]string(nil), cfg.ExtraSecrets...),
		LoginDirect:      cfg.LoginDirect,
		PlaywrightRunner: cfg.PlaywrightRunner,
	}
	return &primitivesAdapter{
		state:            st,
		ownWorkspaceRoot: ownWS,
	}, nil
}

// State exposes the underlying primitives.State (read-only wiring helper).
func (a *primitivesAdapter) State() *primitives.State {
	if a == nil {
		return nil
	}
	return a.state
}

// SetPTYArtifactDir configures the directory under which clitest stores
// redacted session.cast recordings and screen snapshots for PTY steps.
func (a *primitivesAdapter) SetPTYArtifactDir(dir string) {
	if a == nil || a.state == nil {
		return
	}
	a.state.PTYArtifactDir = strings.TrimSpace(dir)
}

// Close closes tracked PTY sessions and deletes any auto-created temp workspace.
func (a *primitivesAdapter) Close() error {
	if a == nil {
		return nil
	}
	var firstErr error
	if a.state != nil {
		if err := a.state.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
		if a.ownWorkspaceRoot && a.state.WorkspaceRoot != "" {
			if err := os.RemoveAll(a.state.WorkspaceRoot); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// Execute adapts a declarative YAML step action to internal/primitives.Dispatch.
func (a *primitivesAdapter) Execute(ctx context.Context, primitive string, input map[string]any, authCfg *spec.AuthSpec) (map[string]any, error) {
	if a == nil || a.state == nil {
		return nil, errors.New("primitives adapter is not initialized")
	}
	name := strings.ToLower(strings.TrimSpace(primitive))
	params := cloneMap(input)

	switch name {
	case primitives.NameFS:
		return a.execFS(ctx, params)
	case primitives.NameGit:
		return a.execGit(ctx, params)
	case primitives.NameAuth:
		return a.execAuth(ctx, params)
	case primitives.NameCLI:
		return a.execCLI(ctx, params)
	case primitives.NameHTTP, primitives.NameMCP:
		return a.execHTTPOrMCP(ctx, name, params, authCfg)
	default:
		res, err := primitives.Dispatch(ctx, name, params, a.state)
		out, convErr := toOutputMap(res)
		if err != nil {
			return out, err
		}
		return out, convErr
	}
}

func (a *primitivesAdapter) execFS(ctx context.Context, params map[string]any) (map[string]any, error) {
	if act, ok := params["action"].(string); ok {
		if strings.EqualFold(strings.TrimSpace(act), "writeFile") {
			params["action"] = "write"
		}
	}
	if p, ok := params["path"].(string); ok && p != "" {
		params["path"] = relativizeIfWithinRoot(a.state.WorkspaceRoot, p)
	}
	res, err := primitives.Dispatch(ctx, primitives.NameFS, params, a.state)
	out, convErr := toOutputMap(res)
	if err != nil {
		return out, err
	}
	return out, convErr
}

func (a *primitivesAdapter) execGit(ctx context.Context, params map[string]any) (map[string]any, error) {
	origPath := ""
	if p, ok := params["path"].(string); ok && p != "" {
		origPath = p
		if _, hasDir := params["dir"]; !hasDir {
			params["dir"] = relativizeIfWithinRoot(a.state.WorkspaceRoot, p)
		}
		delete(params, "path")
	} else if d, ok := params["dir"].(string); ok && d != "" {
		origPath = d
		params["dir"] = relativizeIfWithinRoot(a.state.WorkspaceRoot, d)
	}

	action := ""
	if act, ok := params["action"].(string); ok {
		action = strings.ToLower(strings.TrimSpace(act))
	}

	switch action {
	case "init":
		if branch, ok := params["branch"].(string); ok {
			trimmed := strings.TrimSpace(branch)
			if trimmed != "" {
				args := toStringSlice(params["args"])
				args = append(args, "-b", trimmed)
				params["args"] = args
			}
			delete(params, "branch")
		}
		res, err := primitives.Dispatch(ctx, primitives.NameGit, params, a.state)
		out, convErr := toOutputMap(res)
		if out == nil {
			out = make(map[string]any)
		}
		if origPath != "" {
			out["path"] = origPath
		}
		if err != nil {
			return out, err
		}
		return out, convErr

	case "commitall":
		dir, _ := params["dir"].(string)
		msg, _ := params["message"].(string)

		addParams := map[string]any{"action": "add"}
		if dir != "" {
			addParams["dir"] = dir
		}
		if _, err := primitives.Dispatch(ctx, primitives.NameGit, addParams, a.state); err != nil {
			return nil, err
		}

		commitParams := map[string]any{"action": "commit"}
		if dir != "" {
			commitParams["dir"] = dir
		}
		if msg != "" {
			commitParams["message"] = msg
		}
		commitRes, err := primitives.Dispatch(ctx, primitives.NameGit, commitParams, a.state)
		out, convErr := toOutputMap(commitRes)
		if out == nil {
			out = make(map[string]any)
		}
		out["action"] = "commitAll"
		if origPath != "" {
			out["path"] = origPath
		}
		if err != nil {
			return out, err
		}
		if convErr != nil {
			return out, convErr
		}
		if sha, revErr := a.gitRevParseHEAD(ctx, dir); revErr == nil && sha != "" {
			out["commit"] = sha
		}
		return out, nil

	case "commit":
		dir, _ := params["dir"].(string)
		res, err := primitives.Dispatch(ctx, primitives.NameGit, params, a.state)
		out, convErr := toOutputMap(res)
		if out == nil {
			out = make(map[string]any)
		}
		if origPath != "" {
			out["path"] = origPath
		}
		if err != nil {
			return out, err
		}
		if convErr != nil {
			return out, convErr
		}
		if sha, revErr := a.gitRevParseHEAD(ctx, dir); revErr == nil && sha != "" {
			out["commit"] = sha
		}
		return out, nil

	default:
		res, err := primitives.Dispatch(ctx, primitives.NameGit, params, a.state)
		out, convErr := toOutputMap(res)
		if origPath != "" && out != nil {
			out["path"] = origPath
		}
		if err != nil {
			return out, err
		}
		return out, convErr
	}
}

func (a *primitivesAdapter) gitRevParseHEAD(ctx context.Context, dir string) (string, error) {
	revParams := map[string]any{"action": "rev-parse", "ref": "HEAD"}
	if dir != "" {
		revParams["dir"] = dir
	}
	res, err := primitives.Dispatch(ctx, primitives.NameGit, revParams, a.state)
	if err != nil {
		return "", err
	}
	if gr, ok := res.(*primitives.GitResult); ok && gr != nil {
		return strings.TrimSpace(gr.Stdout), nil
	}
	return "", nil
}

func (a *primitivesAdapter) execAuth(ctx context.Context, params map[string]any) (map[string]any, error) {
	origAction := ""
	if act, ok := params["action"].(string); ok {
		origAction = strings.ToLower(strings.TrimSpace(act))
	}
	isLoginAlias := origAction == "login"
	if isLoginAlias {
		params["action"] = "session"
	}
	if mode, ok := params["mode"].(string); ok {
		if normMode, keep := normalizeAuthMode(mode); keep {
			params["mode"] = normMode
		} else {
			delete(params, "mode")
		}
	}
	if isLoginAlias {
		if role, ok := params["role"].(string); !ok || strings.TrimSpace(role) == "" {
			params["role"] = string(auth.RoleAdmin)
		}
		if mode, ok := params["mode"].(string); !ok || strings.TrimSpace(mode) == "" {
			params["mode"] = string(auth.ModeBearer)
		}
	}

	res, err := primitives.Dispatch(ctx, primitives.NameAuth, params, a.state)
	out, convErr := toOutputMap(res)
	if err != nil {
		return out, err
	}
	if convErr != nil {
		return out, convErr
	}
	if out == nil {
		out = make(map[string]any)
	}
	if isLoginAlias || origAction == "session" {
		out["status"] = 200
		out["token"] = ""
		out["cookie"] = ""
		out["cookieHeader"] = ""
		out["csrfToken"] = ""
		out["tenantId"] = ""
		out["storageStatePath"] = ""
		if sess := a.state.ActiveAuth; sess != nil {
			if tok := firstNonEmpty(sess.AccessToken, sess.Token); tok != "" {
				out["token"] = tok
			}
			if sess.CookieValue != "" {
				cookieName := sess.CookieName
				if cookieName == "" {
					cookieName = auth.DefaultCookieName
				}
				out["cookie"] = cookieName + "=" + sess.CookieValue
			}
			if sess.Mode == auth.ModeCookie {
				if len(sess.Cookies) > 0 {
					parts := make([]string, 0, len(sess.Cookies))
					for _, c := range sess.Cookies {
						if c.Name != "" && c.Value != "" {
							parts = append(parts, c.Name+"="+c.Value)
						}
					}
					if len(parts) > 0 {
						out["cookieHeader"] = strings.Join(parts, "; ")
					}
				} else if cookieStr, ok := out["cookie"].(string); ok && cookieStr != "" {
					out["cookieHeader"] = cookieStr
				}
			}
			if sess.Metadata != nil {
				if csrf := sess.Metadata["csrfToken"]; csrf != "" {
					out["csrfToken"] = csrf
				}
				if tenantID := sess.Metadata["tenantId"]; tenantID != "" {
					out["tenantId"] = tenantID
				}
				if storagePath := sess.Metadata["storageStatePath"]; storagePath != "" {
					out["storageStatePath"] = storagePath
				}
			}
			if csrfStr, _ := out["csrfToken"].(string); csrfStr == "" {
				for _, c := range sess.Cookies {
					if c.Name == auth.GatewayCookieCSRF && c.Value != "" {
						out["csrfToken"] = c.Value
						break
					}
				}
			}
		}
	}
	return out, nil
}

func (a *primitivesAdapter) execCLI(ctx context.Context, params map[string]any) (map[string]any, error) {
	if _, hasCmd := params["command"]; !hasCmd {
		if rawArgv, hasArgv := params["argv"]; hasArgv {
			argv := toStringSlice(rawArgv)
			if len(argv) > 0 {
				params["command"] = argv[0]
				if len(argv) > 1 {
					params["args"] = argv[1:]
				}
			}
			delete(params, "argv")
		}
	}
	if cwd, ok := params["cwd"].(string); ok && cwd != "" {
		params["cwd"] = relativizeIfWithinRoot(a.state.WorkspaceRoot, cwd)
	}
	res, err := primitives.Dispatch(ctx, primitives.NameCLI, params, a.state)
	out, convErr := toOutputMap(res)
	if out != nil {
		if stdout, ok := out["stdout"].(string); ok {
			exportJSONScalars(out, stdout)
		}
	}
	if err != nil {
		return out, err
	}
	return out, convErr
}

// reservedOutputKeys protects canonical primitive output fields and envelope
// metadata from being overwritten when scalar JSON fields are promoted.
var reservedOutputKeys = map[string]bool{
	"stdout":        true,
	"stderr":        true,
	"exitCode":      true,
	"record":        true,
	"status":        true,
	"statusCode":    true,
	"body":          true,
	"headers":       true,
	"method":        true,
	"url":           true,
	"json":          true,
	"errorEnvelope": true,
	"durationMs":    true,
	"jsonrpc":       true,
	"result":        true,
	"error":         true,
	"ok":            true,
}

func isScalarJSONValue(v any) bool {
	switch v.(type) {
	case string, bool, float64, float32, int, int64, uint64, json.Number:
		return true
	default:
		return false
	}
}

// exportJSONScalars parses raw as a JSON object and promotes scalar fields from
// the top level and nested `data` object into out without overwriting existing
// or reserved output keys. Nested `project.id`/`data.project.id` and
// `error.correlationId` fallbacks are also preserved.
func exportJSONScalars(out map[string]any, raw string) {
	if out == nil {
		return
	}
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") {
		return
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
		return
	}
	exportMapScalars(out, doc)
}

func exportMapScalars(out map[string]any, doc map[string]any) {
	if out == nil || doc == nil {
		return
	}
	setIfAllowed := func(k string, v any) {
		if k == "" || reservedOutputKeys[k] || !isScalarJSONValue(v) {
			return
		}
		if _, exists := out[k]; exists {
			return
		}
		out[k] = v
	}
	for k, v := range doc {
		setIfAllowed(k, v)
	}
	if data, ok := doc["data"].(map[string]any); ok {
		for k, v := range data {
			setIfAllowed(k, v)
		}
		if logs, ok := data["logs"].([]any); ok && len(logs) > 0 {
			if firstLog, ok := logs[0].(map[string]any); ok {
				if execID, ok := firstLog["executionId"].(string); ok && strings.TrimSpace(execID) != "" {
					setIfAllowed("executionId", strings.TrimSpace(execID))
				}
			}
		}
		if nested, ok := data["data"].(map[string]any); ok {
			if logs, ok := nested["logs"].([]any); ok && len(logs) > 0 {
				if firstLog, ok := logs[0].(map[string]any); ok {
					if execID, ok := firstLog["executionId"].(string); ok && strings.TrimSpace(execID) != "" {
						setIfAllowed("executionId", strings.TrimSpace(execID))
					}
				}
			}
		}
	}
	if projectID := extractProjectIDFromDoc(doc); projectID != "" {
		setIfAllowed("projectId", projectID)
	}
	if errObj, ok := doc["error"].(map[string]any); ok {
		if cid, ok := errObj["correlationId"].(string); ok && strings.TrimSpace(cid) != "" {
			setIfAllowed("correlationId", strings.TrimSpace(cid))
		}
	}
}

// extractProjectIDFromJSON pulls `project.id` or `data.project.id` from a CLI
// JSON stdout payload so composite steps like `steps/register-project` expose
// the dynamic registered project ID cleanly.
func extractProjectIDFromJSON(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "{") {
		return ""
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(trimmed), &doc); err != nil {
		return ""
	}
	return extractProjectIDFromDoc(doc)
}

func extractProjectIDFromDoc(doc map[string]any) string {
	if proj, ok := doc["project"].(map[string]any); ok {
		if id, ok := proj["id"].(string); ok && strings.TrimSpace(id) != "" {
			return strings.TrimSpace(id)
		}
	}
	if data, ok := doc["data"].(map[string]any); ok {
		if proj, ok := data["project"].(map[string]any); ok {
			if id, ok := proj["id"].(string); ok && strings.TrimSpace(id) != "" {
				return strings.TrimSpace(id)
			}
		}
	}
	return ""
}

func (a *primitivesAdapter) execHTTPOrMCP(ctx context.Context, name string, params map[string]any, authCfg *spec.AuthSpec) (map[string]any, error) {
	effectiveRawMode := ""
	if raw, hasMode := params["mode"]; hasMode {
		if s, ok := raw.(string); ok {
			effectiveRawMode = s
		}
	} else if authCfg != nil {
		effectiveRawMode = authCfg.Mode
	}
	if normMode, keep := normalizeAuthMode(effectiveRawMode); keep {
		params["mode"] = normMode
		if authCfg != nil {
			if _, hasRole := params["role"]; !hasRole && strings.TrimSpace(authCfg.Role) != "" {
				params["role"] = strings.TrimSpace(authCfg.Role)
			}
		}
	} else {
		delete(params, "mode")
		delete(params, "role")
	}
	if name == primitives.NameHTTP {
		if rawBody, hasBody := params["body"]; hasBody && rawBody != nil {
			if _, isStr := rawBody.(string); !isStr {
				if _, hasJSON := params["json"]; !hasJSON {
					params["json"] = rawBody
					delete(params, "body")
				}
			}
		}
	}
	res, err := primitives.Dispatch(ctx, name, params, a.state)
	out, convErr := toOutputMap(res)
	if out != nil {
		if mcpRes, ok := res.(*primitives.MCPResult); ok && mcpRes != nil && mcpRes.ID != nil {
			// Preserve exact json.Number IDs without float64 rounding from toOutputMap.
			out["id"] = mcpRes.ID
		}
		if _, hasStatus := out["status"]; !hasStatus {
			if code, hasCode := out["statusCode"]; hasCode {
				out["status"] = code
			}
		}
		// Promote non-persisted extracted secret scalars before reading the
		// redacted body/result so steps.<id>.out.* receives the real in-memory
		// value while HTTPResult.Body/JSON and logs stay redacted.
		exportExtractedSecrets(out, res)
		if body, ok := out["body"].(string); ok {
			exportJSONScalars(out, body)
		} else if resultMap, ok := out["result"].(map[string]any); ok {
			exportMapScalars(out, resultMap)
		}
	}
	if err != nil {
		return out, err
	}
	return out, convErr
}

func exportExtractedSecrets(out map[string]any, res any) {
	if out == nil {
		return
	}
	var extracted map[string]string
	switch r := res.(type) {
	case *primitives.HTTPResult:
		if r != nil {
			extracted = r.ExtractedSecrets
			if len(r.ExtractedCookies) > 0 || r.NoFollowRedirects {
				cookies := make(map[string]any, len(r.ExtractedCookies))
				for k, v := range r.ExtractedCookies {
					cookies[k] = v
				}
				out["cookies"] = cookies
				out["cookieHeader"] = r.ExtractedCookieHeader
			}
			if r.NoFollowRedirects {
				out["location"] = r.ExtractedLocation
				rq := make(map[string]any, len(r.ExtractedRedirectQuery))
				for k, v := range r.ExtractedRedirectQuery {
					rq[k] = v
				}
				out["redirectQuery"] = rq
			}
		}
	case *primitives.MCPResult:
		if r != nil {
			extracted = r.ExtractedSecrets
		}
	}
	for k, v := range extracted {
		if k == "" || v == "" || reservedOutputKeys[k] {
			continue
		}
		if _, exists := out[k]; exists {
			continue
		}
		out[k] = v
	}
}

// normalizeAuthMode maps runtime mode labels to primitives/auth.Mode values.
// "secured" maps to "bearer"; "local" and "" omit the mode override.
func normalizeAuthMode(mode string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "", "local":
		return "", false
	case "secured":
		return string(auth.ModeBearer), true
	default:
		return strings.TrimSpace(mode), true
	}
}

// relativizeIfWithinRoot converts an absolute path inside root into a relative
// path so primitives.ResolveSafePath can still perform full symlink validation.
// Paths outside root are left untouched so ResolveSafePath rejects them.
func relativizeIfWithinRoot(root, p string) string {
	if strings.TrimSpace(root) == "" || !filepath.IsAbs(p) {
		return p
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return p
	}
	absPath, err := filepath.Abs(p)
	if err != nil {
		return p
	}
	rel, err := filepath.Rel(absRoot, absPath)
	if err != nil {
		return p
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return p
	}
	return rel
}

func cloneMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func toStringSlice(raw any) []string {
	switch v := raw.(type) {
	case []string:
		return append([]string(nil), v...)
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			out = append(out, fmt.Sprint(item))
		}
		return out
	default:
		return nil
	}
}

func toOutputMap(v any) (map[string]any, error) {
	if v == nil {
		return make(map[string]any), nil
	}
	if m, ok := v.(map[string]any); ok {
		return cloneMap(m), nil
	}
	data, err := json.Marshal(v)
	if err != nil {
		return nil, fmt.Errorf("encode primitive result: %w", err)
	}
	var out map[string]any
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&out); err != nil {
		return map[string]any{"value": v}, nil
	}
	if out == nil {
		out = make(map[string]any)
	}
	return out, nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
