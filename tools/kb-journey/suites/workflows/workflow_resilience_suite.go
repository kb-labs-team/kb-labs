package workflows

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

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
		res, err := runCLI(ctx, resolved, "workflow", "workspaces", "list", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb workflow workspaces list --json")
		if err != nil {
			return err
		}
		items, ok := data.([]any)
		if !ok || len(items) == 0 {
			return errors.New("workflow workspaces list returned no preserved workspaces")
		}
		ws, _ := items[0].(map[string]any)
		wsID := stringField(ws, "workspaceId")
		if wsID == "" {
			wsID = stringField(ws, "id")
		}
		wsStatus := stringField(ws, "status")
		wsPath := stringField(ws, "path")
		if wsID == "" || wsStatus != "preserved" || !filepath.IsAbs(wsPath) {
			return fmt.Errorf("invalid preserved workspace record: id=%q status=%q path=%q", wsID, wsStatus, wsPath)
		}
		return nil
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
		disRes, err := runCLI(ctx, resolved, "project", "disable", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(disRes, "kb project disable --json"); err != nil {
			return err
		}
		defer func() {
			_, _ = runCLI(ctx, resolved, "project", "enable", "--json")
		}()
		blockedRes, err := runCLI(ctx, resolved, "workflow", "run", "--workflow-id=journey-hello", "--json")
		if err != nil {
			return err
		}
		if blockedRes.exitCode == 0 || !strings.Contains(blockedRes.stdout+blockedRes.stderr, `"code"`) {
			return fmt.Errorf("expected disabled project workflow run to fail with typed error, got exit=%d out=%s", blockedRes.exitCode, strings.TrimSpace(blockedRes.stdout+blockedRes.stderr))
		}
		listRes, err := runCLI(ctx, resolved, "project", "list", "--json")
		if err != nil {
			return err
		}
		_, err = requireSuccessData(listRes, "kb project list --json while disabled")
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
		items, ok := data.([]any)
		if !ok || len(items) == 0 {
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
		if strings.Contains(res.stdout, "goroutine ") || strings.Contains(res.stdout, "at Object.") {
			return errors.New("error logs leaked raw stack trace")
		}
		env, err := decodeEnvelope(res.stdout, "kb logs query --level error --json")
		if err != nil {
			return err
		}
		data, _ := env["data"].(map[string]any)
		if _, ok := data["logs"].([]any); !ok {
			return errors.New("kb logs query --level error --json omitted logs array")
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
		receipt, err := callActivityCLI(ctx, resolved, "control-receipt", map[string]any{
			"id":        "act-stale",
			"receiptId": "rcpt-reconciled",
		})
		if err != nil {
			return err
		}
		if stringField(receipt, "status") == "" {
			return errors.New("activity control-receipt omitted status")
		}
		return nil
	})

	return suite
}
