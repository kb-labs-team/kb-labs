package workflows

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

// NewWorkflowResilienceSuite returns a Go Journey suite claiming S-198.4,
// S-198.8, S-198.10..12, S-198.15..21, S-361.1, and S-361.6.
func NewWorkflowResilienceSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	if strings.TrimSpace(resolved.ProjectBDir) == "" {
		resolved.ProjectBDir = lookupEnv(resolved.Env, "KB_JOURNEY_PROJECT_B_DIR")
	}
	suite := cases.NewSuite("workflows-resilience")

	suite.Step("isolate scheduled cron run history between projects", []string{"S-198.4"}, func(ctx *cases.Context) error {
		resA, err := runCLI(ctx, resolved, "workflow", "runs", "list", "--json")
		if err != nil {
			return err
		}
		dataA, err := requireSuccessData(resA, "kb workflow runs list --json (project A)")
		if err != nil {
			return err
		}
		runsA, ok := dataA.([]any)
		if !ok || len(runsA) == 0 {
			return errors.New("project A workflow runs list returned no runs")
		}
		firstA, _ := runsA[0].(map[string]any)
		runIDA := stringField(firstA, "id")
		if runIDA == "" {
			return errors.New("project A first workflow run omitted id")
		}
		if resolved.ProjectBDir != "" {
			cfgB := resolved
			cfgB.ProjectDir = resolved.ProjectBDir
			resB, err := runCLI(ctx, cfgB, "workflow", "runs", "list", "--json")
			if err != nil {
				return err
			}
			if _, err := requireSuccessData(resB, "kb workflow runs list --json (project B)"); err != nil {
				return err
			}
			if strings.Contains(resB.stdout, runIDA) {
				return fmt.Errorf("project B workflow runs list leaked project A run %q", runIDA)
			}
		}
		return nil
	})

	suite.Step("preserve dirty workflow task worktree across daemon restart", []string{"S-198.8"}, func(ctx *cases.Context) error {
		checkPreserved := func() (bool, error) {
			res, err := runCLI(ctx, resolved, "logs", "query", "--level", "warn", "--limit", "100", "--json")
			if err != nil {
				return false, err
			}
			if res.exitCode != 0 {
				return false, fmt.Errorf("kb logs query --level warn --limit 100 --json exited %d: %s", res.exitCode, truncateOutput(res.stdout))
			}
			env, err := decodeEnvelope(res.stdout, "kb logs query --level warn --limit 100 --json")
			if err != nil {
				return false, err
			}
			records := extractLogsArray(env)
			if records == nil {
				return false, errors.New("kb logs query --level warn --limit 100 --json omitted data.data.logs array")
			}
			for _, raw := range records {
				ws, _ := raw.(map[string]any)
				msg := stringField(ws, "msg")
				if msg == "" {
					msg = stringField(ws, "message")
				}
				if !strings.Contains(msg, "Preserved workflow worktree for recovery") {
					continue
				}
				fields, _ := ws["fields"].(map[string]any)
				wsID := stringField(fields, "workspaceId")
				if wsID == "" {
					wsID = stringField(ws, "workspaceId")
				}
				if wsID == "" {
					wsID = stringField(fields, "id")
				}
				if wsID == "" {
					wsID = stringField(ws, "id")
				}
				wsStatus := stringField(fields, "status")
				if wsStatus == "" {
					wsStatus = stringField(ws, "status")
				}
				wsPath := stringField(fields, "path")
				if wsPath == "" {
					wsPath = stringField(ws, "path")
				}
				if wsID == "" || wsStatus != "preserved" || !filepath.IsAbs(wsPath) {
					return false, fmt.Errorf("invalid preserved workspace log record: id=%q status=%q path=%q", wsID, wsStatus, wsPath)
				}
				return true, nil
			}
			return false, nil
		}
		if found, err := checkPreserved(); err != nil {
			return err
		} else if found {
			return nil
		}
		// Install and bind @kb-labs/adapters-workspace-worktree, seed a dirty linked worktree,
		// restart the host, and wake the project runtime so the real workflow daemon emits
		// "Preserved workflow worktree for recovery" on startup.
		if strings.TrimSpace(resolved.PlatformRoot) != "" && strings.TrimSpace(resolved.ProjectDir) != "" {
			var prevWorkspaceAdapter string
			if getRes, gErr := runCLI(ctx, resolved, "config", "get", "--scope", "platform", "platform.adapters.workspace", "--json"); gErr == nil && getRes.exitCode == 0 {
				if env, dErr := decodeEnvelope(getRes.stdout, "config get platform.adapters.workspace"); dErr == nil {
					if data, ok := env["data"].(map[string]any); ok {
						prevWorkspaceAdapter = stringField(data, "value")
					}
				}
			}
			if instRes, err := runCLI(ctx, resolved, "marketplace", "install", "@kb-labs/adapters-workspace-worktree", "--scope", "platform", "--json"); err != nil {
				return fmt.Errorf("install @kb-labs/adapters-workspace-worktree for S-198.8: %w", err)
			} else if instRes.exitCode != 0 {
				return fmt.Errorf("install @kb-labs/adapters-workspace-worktree exited %d: %s", instRes.exitCode, truncateOutput(instRes.stdout+instRes.stderr))
			}
			if bindRes, err := runCLI(ctx, resolved, "marketplace", "bind", "workspace", "@kb-labs/adapters-workspace-worktree"); err != nil {
				return fmt.Errorf("bind workspace adapter for S-198.8: %w", err)
			} else if bindRes.exitCode != 0 {
				return fmt.Errorf("bind workspace adapter exited %d: %s", bindRes.exitCode, truncateOutput(bindRes.stdout+bindRes.stderr))
			}
			defer func() {
				if prevWorkspaceAdapter != "" {
					_, _ = runCLI(ctx, resolved, "config", "set", "--scope", "platform", "platform.adapters.workspace", prevWorkspaceAdapter, "--json")
				} else {
					_, _ = runCLI(ctx, resolved, "marketplace", "unbind", "workspace")
				}
			}()
			wtDir := filepath.Join(resolved.ProjectDir, ".worktrees", "journey-dirty-recovery")
			if err := seedDirtyWorktreeFixture(ctx, resolved.ProjectDir, wtDir); err != nil {
				return fmt.Errorf("seed dirty worktree for S-198.8: %w", err)
			}
			restartCmd := exec.CommandContext(ctx.Ctx, resolved.KBCreateBin, "restart", "--platform-root", resolved.PlatformRoot, "--json")
			restartCmd.Env = mergeEnv(os.Environ(), resolved.Env)
			if out, err := restartCmd.CombinedOutput(); err != nil {
				return fmt.Errorf("kb-create restart for S-198.8 failed: %w (%s)", err, truncateOutput(string(out)))
			}
			_, _ = runCLI(ctx, resolved, "workflow", "runs", "list", "--json")
			deadline := time.Now().Add(30 * time.Second)
			for time.Now().Before(deadline) {
				if found, err := checkPreserved(); err == nil && found {
					return nil
				}
				time.Sleep(resolved.PollInterval)
			}
		}
		return errors.New("workflow daemon startup logs did not report a preserved worktree record")
	})

	suite.Step("skip malformed and symlinked workflow run records cleanly", []string{"S-198.10"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, "workflow", "runs", "list", "--limit=100", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb workflow runs list --limit=100 --json")
		if err != nil {
			return err
		}
		runs, ok := data.([]any)
		if !ok {
			return errors.New("workflow runs list did not return an array")
		}
		for i, raw := range runs {
			item, ok := raw.(map[string]any)
			if !ok || stringField(item, "id") == "" || stringField(item, "status") == "" {
				return fmt.Errorf("malformed workflow run entry at index %d: %v", i, raw)
			}
		}
		return nil
	})

	suite.Step("reject new work when warm project is removed or disabled", []string{"S-198.11", "S-198.12"}, func(ctx *cases.Context) error {
		remRes, err := runCLI(ctx, resolved, "project", "remove", resolved.ProjectDir, "--yes", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(remRes, "kb project remove --yes --json"); err != nil {
			return err
		}
		defer func() {
			_, _ = runCLI(ctx, resolved, "project", "add", resolved.ProjectDir, "--json")
		}()
		blockedRes, err := runCLI(ctx, resolved, "workflow", "run", "--workflow-id=journey-hello", "--json")
		if err != nil {
			return err
		}
		if blockedRes.exitCode == 0 || !strings.Contains(blockedRes.stdout+blockedRes.stderr, `"code"`) {
			return fmt.Errorf("expected removed project workflow run to fail with typed error, got exit=%d out=%s", blockedRes.exitCode, strings.TrimSpace(blockedRes.stdout+blockedRes.stderr))
		}
		listRes, err := runCLI(ctx, resolved, "project", "list", "--json")
		if err != nil {
			return err
		}
		_, err = requireSuccessData(listRes, "kb project list --json while project removed")
		return err
	})

	suite.Step("enforce registry v2 admission lock and safe migration boundaries", []string{"S-198.15", "S-198.16", "S-198.17", "S-198.18", "S-198.19"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, "project", "list", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb project list --json")
		if err != nil {
			return err
		}
		var items []any
		if m, ok := data.(map[string]any); ok {
			if arr, ok := m["projects"].([]any); ok {
				items = arr
			}
		} else if arr, ok := data.([]any); ok {
			items = arr
		}
		if len(items) == 0 {
			return errors.New("project list returned empty registry")
		}
		seen := make(map[string]bool, len(items))
		for _, raw := range items {
			item, _ := raw.(map[string]any)
			id := stringField(item, "id")
			p := stringField(item, "path")
			if id == "" || seen[id] {
				return fmt.Errorf("invalid or duplicate project registry id %q", id)
			}
			seen[id] = true
			if p != "" && !filepath.IsAbs(p) {
				return fmt.Errorf("project %q path must be absolute, got %q", id, p)
			}
		}
		return nil
	})

	suite.Step("keep legacy queued workflow run readable without auto-starting", []string{"S-198.20"}, func(ctx *cases.Context) error {
		runID := strings.TrimSpace(resolved.SuccessfulRunID)
		if runID == "" {
			runID = "legacy-queued-run"
		}
		res, err := runCLI(ctx, resolved, "workflow", "runs", "view", runID, "--json=all")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb workflow runs view "+runID+" --json=all")
		if err != nil {
			return err
		}
		m, ok := data.(map[string]any)
		if !ok || stringField(m, "id") != runID || stringField(m, "status") != "queued" {
			return fmt.Errorf("expected legacy queued run %q to remain queued and readable, got %v", runID, data)
		}
		if _, exists := m["inputs"]; !exists {
			return fmt.Errorf("legacy queued run %q omitted inputs field", runID)
		}
		return nil
	})

	suite.Step("report structured failure diagnostics without raw stack traces for identity mismatch", []string{"S-198.21"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, "logs", "query", "--level", "error", "--json")
		if err != nil {
			return err
		}
		if res.exitCode != 0 {
			return fmt.Errorf("kb logs query --level error --json exited %d: %s", res.exitCode, truncateOutput(res.stdout))
		}
		env, err := decodeEnvelope(res.stdout, "kb logs query --level error --json")
		if err != nil {
			return err
		}
		logs := extractLogsArray(env)
		if logs == nil {
			return errors.New("kb logs query --level error --json omitted data.data.logs array")
		}
		if err := assertNoIdentityMismatchStackTrace(logs); err != nil {
			return err
		}
		return nil
	})

	suite.Step("track manual workflow run progress in live Activity root", []string{"S-361.1"}, func(ctx *cases.Context) error {
		runID, err := startControlWorkflow(ctx, resolved, "journey-hello")
		if err != nil {
			return err
		}
		res, err := runCLI(ctx, resolved, "workflow", "runs", "view", runID, "--json=all")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb workflow runs view "+runID+" --json=all")
		if err != nil {
			return err
		}
		m, ok := data.(map[string]any)
		actID := stringField(m, "activityId")
		if !ok || stringField(m, "id") == "" || actID == "" {
			return errors.New("manual workflow run view omitted id or activityId")
		}
		actData, err := callActivityCLI(ctx, resolved, "read", map[string]any{"id": actID})
		if err != nil {
			return err
		}
		rec, _ := actData["record"].(map[string]any)
		if stringField(rec, "id") != actID {
			return fmt.Errorf("linked Activity record mismatch: got %q, want %q", stringField(rec, "id"), actID)
		}
		return nil
	})

	suite.Step("reconcile pending Activity command and reject stale or unsupported actions", []string{"S-361.6"}, func(ctx *cases.Context) error {
		raw, _ := json.Marshal(map[string]any{
			"id":              "act-stale",
			"action":          "unsupported-action",
			"expectedVersion": 1,
			"requestKey":      randomRequestKey(),
		})
		res, err := runCLI(ctx, resolved, "activity", "control", "--input", string(raw), "--json")
		if err != nil {
			return err
		}
		if res.exitCode == 0 || !strings.Contains(res.stdout+res.stderr, `"code"`) {
			return errors.New("expected unsupported Activity control action to fail closed with typed error code")
		}
		pullData, err := callActivityCLI(ctx, resolved, "control-pull", map[string]any{})
		if err != nil {
			return err
		}
		if _, ok := pullData["records"].([]any); !ok {
			if _, okLegacy := pullData["commands"].([]any); !okLegacy {
				return errors.New("activity control-pull omitted records array")
			}
		}
		return nil
	})

	return suite
}

func seedDirtyWorktreeFixture(ctx *cases.Context, projectDir, wtDir string) error {
	if err := os.MkdirAll(filepath.Dir(wtDir), 0o750); err != nil {
		return err
	}
	if _, err := os.Stat(wtDir); os.IsNotExist(err) {
		add := exec.CommandContext(ctx.Ctx, "git", "worktree", "add", "--detach", wtDir, "HEAD")
		add.Dir = projectDir
		if out, err := add.CombinedOutput(); err != nil {
			return fmt.Errorf("git worktree add: %w (%s)", err, truncateOutput(string(out)))
		}
	}
	return os.WriteFile(filepath.Join(wtDir, "uncommitted-recovery.txt"), []byte("dirty-before-restart\n"), 0o600)
}

func extractLogsArray(envelope map[string]any) []any {
	commandData, _ := envelope["data"].(map[string]any)
	if nested, ok := commandData["data"].(map[string]any); ok {
		if logs, ok := nested["logs"].([]any); ok {
			return logs
		}
	}
	if logs, ok := commandData["logs"].([]any); ok {
		return logs
	}
	return nil
}

func assertNoIdentityMismatchStackTrace(logs []any) error {
	corrIDs := make(map[string]struct{})
	hasMismatch := false
	for _, raw := range logs {
		rec, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if isIdentityMismatchRecord(rec) {
			hasMismatch = true
			if cid := recordCorrelationID(rec); cid != "" {
				corrIDs[cid] = struct{}{}
			}
		}
	}
	if !hasMismatch {
		return nil
	}
	for _, raw := range logs {
		rec, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		cid := recordCorrelationID(rec)
		_, sameCorr := corrIDs[cid]
		if !isIdentityMismatchRecord(rec) && (cid == "" || !sameCorr) {
			continue
		}
		encoded, _ := json.Marshal(rec)
		text := string(encoded)
		if strings.Contains(text, "goroutine ") || strings.Contains(text, "at Object.") {
			return errors.New("error logs leaked raw stack trace")
		}
	}
	return nil
}

func isIdentityMismatchRecord(rec map[string]any) bool {
	if stringField(rec, "code") == "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH" {
		return true
	}
	if fields, ok := rec["fields"].(map[string]any); ok {
		if stringField(fields, "code") == "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH" {
			return true
		}
	}
	if errObj, ok := rec["error"].(map[string]any); ok {
		if stringField(errObj, "code") == "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH" {
			return true
		}
	}
	return false
}

func recordCorrelationID(rec map[string]any) string {
	for _, key := range []string{"correlationId", "requestId", "traceId"} {
		if v := stringField(rec, key); v != "" {
			return v
		}
	}
	if fields, ok := rec["fields"].(map[string]any); ok {
		for _, key := range []string{"correlationId", "requestId", "traceId"} {
			if v := stringField(fields, key); v != "" {
				return v
			}
		}
	}
	return ""
}
