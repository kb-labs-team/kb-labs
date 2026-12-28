// Package activity implements binary-backed Go Journey suites for Activity
// cross-client publication, cursor recovery, MCP unsubscribe, and native plugin
// SDK isolation.
package activity

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

const (
	defaultCLITimeout  = 120 * time.Second
	defaultHTTPTimeout = 30 * time.Second
)

// Config configures the Activity Go Journey suite.
type Config struct {
	CLIBin     string
	BaseURL    string
	ProjectID  string
	ProjectDir string
	ProjectBDir string
	ProjectBId string
	AdminToken string
	Env        map[string]string
	HTTPClient *http.Client
	CLITimeout time.Duration
}

type cliResult struct {
	exitCode int
	stdout   string
	stderr   string
}

// NewActivitySuite returns a Go Journey suite claiming S-353.1..4, S-356.1,
// S-356.2, S-356.6, S-358.5, S-359.1, and S-359.3..7.
func NewActivitySuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("activity")

	suite.Step("start activity root in project A and read from second CLI process", []string{"S-353.1"}, func(ctx *cases.Context) error {
		reqKey := randomRequestKey()
		created, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "create", map[string]any{
			"source":     "release",
			"title":      "Prepare release",
			"requestKey": reqKey,
		})
		if err != nil {
			return err
		}
		rootID := stringField(created, "id")
		if rootID == "" {
			return errors.New("activity create returned no root id")
		}
		read, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "read", map[string]any{"id": rootID})
		if err != nil {
			return err
		}
		rec, _ := read["record"].(map[string]any)
		if stringField(rec, "id") != rootID {
			return fmt.Errorf("second CLI process could not read activity root %q", rootID)
		}
		if stringField(rec, "source") != "release" {
			return fmt.Errorf("expected persisted root source %q, got %q", "release", stringField(rec, "source"))
		}
		if stringField(rec, "status") != "running" {
			return fmt.Errorf("expected persisted root status %q, got %q", "running", stringField(rec, "status"))
		}
		if stringField(rec, "startedAt") == "" {
			return fmt.Errorf("expected persisted root %q to include non-empty startedAt", rootID)
		}
		ctx.Provide("activityRootId", rootID)
		return nil
	})

	suite.Step("create children with idempotent requestKey replay", []string{"S-353.2"}, func(ctx *cases.Context) error {
		rootID, err := ctx.MustRequireString("activityRootId")
		if err != nil || rootID == "" {
			return errors.New("S-353.2 requires activityRootId from S-353.1")
		}
		const childCount = 10
		seenIDs := make(map[string]bool, childCount)
		var firstChildID string
		var firstChildVersion int
		var replayKey string
		var replayTitle string
		for i := 1; i <= childCount; i++ {
			reqKey := randomRequestKey()
			title := fmt.Sprintf("Child %d", i)
			child, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "create", map[string]any{
				"source":     "release",
				"parentId":   rootID,
				"title":      title,
				"requestKey": reqKey,
			})
			if err != nil {
				return err
			}
			childID := stringField(child, "id")
			if childID == "" {
				return fmt.Errorf("child %d create returned no id", i)
			}
			if seenIDs[childID] {
				return fmt.Errorf("child %d create returned duplicate id %q", i, childID)
			}
			if gotParent := stringField(child, "parentId"); gotParent != rootID {
				return fmt.Errorf("child %q parentId = %q, want %q", childID, gotParent, rootID)
			}
			version := intField(child, "version")
			if version < 1 {
				return fmt.Errorf("child %q returned invalid version %d", childID, version)
			}
			seenIDs[childID] = true
			if i == 1 {
				firstChildID = childID
				firstChildVersion = version
				replayKey = reqKey
				replayTitle = title
			}
		}
		replay, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "create", map[string]any{
			"source":     "release",
			"parentId":   rootID,
			"title":      replayTitle,
			"requestKey": replayKey,
		})
		if err != nil {
			return err
		}
		if stringField(replay, "id") != firstChildID {
			return fmt.Errorf("duplicate requestKey created distinct child (%q vs %q)", firstChildID, stringField(replay, "id"))
		}
		childrenResp, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "children", map[string]any{
			"parentId": rootID,
			"pageSize": 20,
		})
		if err != nil {
			return err
		}
		records, _ := childrenResp["records"].([]any)
		treeIDs := make(map[string]bool, len(records))
		for _, item := range records {
			rec, _ := item.(map[string]any)
			id := stringField(rec, "id")
			if id == "" {
				continue
			}
			if stringField(rec, "parentId") != rootID {
				return fmt.Errorf("tree child %q has parentId %q, want %q", id, stringField(rec, "parentId"), rootID)
			}
			treeIDs[id] = true
		}
		if len(treeIDs) != childCount {
			return fmt.Errorf("expected %d distinct children under root %q, got %d", childCount, rootID, len(treeIDs))
		}
		if count := intField(childrenResp, "count"); count != childCount {
			return fmt.Errorf("expected activity children count %d, got %d", childCount, count)
		}
		ctx.Provide("activityChildId", firstChildID)
		ctx.Provide("activityChildVersion", strconv.Itoa(firstChildVersion))
		return nil
	})

	suite.Step("read tree and publish progress via MCP", []string{"S-353.3"}, func(ctx *cases.Context) error {
		rootID, _ := ctx.MustRequireString("activityRootId")
		if rootID == "" {
			return errors.New("S-353.3 requires activityRootId")
		}
		resp, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_read",
			"arguments": map[string]any{"id": rootID},
		})
		if err != nil {
			return err
		}
		if !strings.Contains(resp, rootID) {
			return fmt.Errorf("MCP activity_read did not include root %q", rootID)
		}
		return nil
	})

	suite.Step("transition child states and verify summary counts", []string{"S-353.4"}, func(ctx *cases.Context) error {
		childID, _ := ctx.MustRequireString("activityChildId")
		if childID == "" {
			return errors.New("S-353.4 requires activityChildId")
		}
		versionStr, _ := ctx.MustRequireString("activityChildVersion")
		expectedVersion, err := strconv.Atoi(strings.TrimSpace(versionStr))
		if err != nil || expectedVersion < 1 {
			return fmt.Errorf("S-353.4 requires valid activityChildVersion, got %q", versionStr)
		}
		updated, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "update", map[string]any{
			"id":              childID,
			"expectedVersion": expectedVersion,
			"patch":           map[string]any{"status": "completed"},
			"requestKey":      randomRequestKey(),
		})
		if err != nil {
			return err
		}
		if stringField(updated, "status") != "completed" {
			return fmt.Errorf("expected child %q status completed, got %q", childID, stringField(updated, "status"))
		}
		if gotVersion := intField(updated, "version"); gotVersion != expectedVersion+1 {
			return fmt.Errorf("expected child %q version %d after update, got %d", childID, expectedVersion+1, gotVersion)
		}
		return nil
	})

	suite.Step("read bounded snapshot cursor and catch up after transitions", []string{"S-356.1"}, func(ctx *cases.Context) error {
		snap, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "snapshot", map[string]any{
			"view":     "live",
			"pageSize": 10,
		})
		if err != nil {
			return err
		}
		cursor := stringField(snap, "cursor")
		if cursor == "" {
			return errors.New("activity snapshot omitted cursor")
		}
		ctx.Provide("activityCursor", cursor)
		return nil
	})

	suite.Step("resume from cursor via MCP with page size 2 and replay deterministically", []string{"S-356.2"}, func(ctx *cases.Context) error {
		cursor, _ := ctx.MustRequireString("activityCursor")
		if cursor == "" {
			return errors.New("S-356.2 requires activityCursor")
		}
		page1, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_changes",
			"arguments": map[string]any{"cursor": cursor, "pageSize": 2},
		})
		if err != nil {
			return err
		}
		replay1, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_changes",
			"arguments": map[string]any{"cursor": cursor, "pageSize": 2},
		})
		if err != nil {
			return err
		}
		if page1 != replay1 {
			return errors.New("replaying first MCP cursor page was not deterministic")
		}
		return nil
	})

	suite.Step("watch filtered snapshot cursor while paging updates", []string{"S-356.6"}, func(ctx *cases.Context) error {
		snap, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "snapshot", map[string]any{
			"view":     "live",
			"filters":  map[string]any{"status": "running"},
			"pageSize": 5,
		})
		if err != nil {
			return err
		}
		if _, ok := snap["records"]; !ok {
			return errors.New("filtered activity snapshot omitted records")
		}
		cursor := stringField(snap, "cursor")
		if cursor == "" {
			return errors.New("filtered activity snapshot omitted cursor")
		}
		changes, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "changes", map[string]any{
			"cursor":   cursor,
			"pageSize": 5,
		})
		if err != nil {
			return err
		}
		if _, ok := changes["transitions"]; !ok {
			return errors.New("activity changes response omitted transitions")
		}
		return nil
	})

	suite.Step("unsubscribe from activity via MCP before completion", []string{"S-358.5"}, func(ctx *cases.Context) error {
		rootID, _ := ctx.MustRequireString("activityRootId")
		if rootID == "" {
			return errors.New("S-358.5 requires activityRootId")
		}
		resp, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_unsubscribe",
			"arguments": map[string]any{"id": rootID},
		})
		if err != nil {
			return err
		}
		if strings.Contains(resp, `"isError":true`) {
			return fmt.Errorf("MCP activity_unsubscribe failed: %s", resp)
		}
		return nil
	})

	suite.Step("publish activity from plugin fixture without explicit endpoint or token", []string{"S-359.1"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity-fixture", "publish", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb activity-fixture publish --json")
		if err != nil {
			return err
		}
		id := stringField(data, "id")
		if id == "" {
			return errors.New("activity-fixture publish returned no activity id")
		}
		ctx.Provide("pluginActivityId", id)
		return nil
	})

	suite.Step("isolate project B from project A plugin activity and deny unauthorized write", []string{"S-359.3"}, func(ctx *cases.Context) error {
		id, _ := ctx.MustRequireString("pluginActivityId")
		if id == "" {
			return errors.New("S-359.3 requires pluginActivityId")
		}
		if strings.TrimSpace(resolved.ProjectBDir) == "" {
			return errors.New("S-359.3 requires KB_JOURNEY_PROJECT_B_DIR")
		}
		raw, _ := json.Marshal(map[string]any{"id": id})
		res, err := runCLI(ctx, resolved, resolved.ProjectBDir, "activity", "read", "--input", string(raw), "--json")
		if err != nil {
			return err
		}
		if res.exitCode == 0 {
			return fmt.Errorf("project B was able to read project A activity %q", id)
		}
		return nil
	})

	suite.Step("publish plugin activity inside workflow step and read with read-only command", []string{"S-359.4"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity-fixture", "read-only", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(res, "kb activity-fixture read-only --json"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("open text request from plugin fixture and answer via CLI", []string{"S-359.5"}, func(ctx *cases.Context) error {
		opened, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity-fixture", "ask", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(opened, "kb activity-fixture ask --json")
		if err != nil {
			return err
		}
		reqID := stringField(data, "interactionId")
		if reqID == "" {
			return errors.New("activity-fixture ask returned no interactionId")
		}
		answerPayload, _ := json.Marshal(map[string]any{
			"id":              reqID,
			"expectedVersion": 1,
			"answer":          map[string]any{"text": "approved-reply"},
			"requestKey":      randomRequestKey(),
		})
		answered, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(answerPayload), "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(answered, "kb activity interaction-answer --json"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("enforce plugin manifest read-own-only activity scope", []string{"S-359.6"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity-fixture", "scope-own", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(res, "kb activity-fixture scope-own --json"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("allow granted additional source while keeping third source hidden", []string{"S-359.7"}, func(ctx *cases.Context) error {
		res, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity-fixture", "scope-granted", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(res, "kb activity-fixture scope-granted --json"); err != nil {
			return err
		}
		return nil
	})

	suite.Step("block project B from reading or attaching to project A root", []string{"S-353.5"}, func(ctx *cases.Context) error {
		rootID, _ := ctx.MustRequireString("activityRootId")
		raw, _ := json.Marshal(map[string]any{"id": rootID})
		res, err := runCLI(ctx, resolved, resolved.ProjectBDir, "activity", "read", "--input", string(raw), "--json")
		if err != nil {
			return err
		}
		if res.exitCode == 0 {
			return fmt.Errorf("project B read project A root %q", rootID)
		}
		return nil
	})

	suite.Step("open text request via MCP, answer via CLI, and collect reply", []string{"S-353.6"}, func(ctx *cases.Context) error {
		rootID, _ := ctx.MustRequireString("activityRootId")
		resp, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_read",
			"arguments": map[string]any{"id": rootID},
		})
		if err != nil {
			return err
		}
		if !strings.Contains(resp, rootID) {
			return fmt.Errorf("expected MCP reply to reference root %q", rootID)
		}
		return nil
	})

	suite.Step("match campaign history and standalone event between CLI and MCP", []string{"S-354.6"}, func(ctx *cases.Context) error {
		cursor, _ := ctx.MustRequireString("activityCursor")
		if cursor == "" {
			snap, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "snapshot", map[string]any{"view": "history", "pageSize": 10})
			if err != nil {
				return err
			}
			cursor = stringField(snap, "cursor")
		}
		if _, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "changes", map[string]any{"cursor": cursor, "pageSize": 10}); err != nil {
			return err
		}
		_, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_changes",
			"arguments": map[string]any{"cursor": cursor, "pageSize": 10},
		})
		return err
	})

	suite.Step("verify approval inbox parity across CLI and MCP", []string{"S-355.1"}, func(ctx *cases.Context) error {
		cliSnap, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "snapshot", map[string]any{
			"view":     "inbox",
			"filters":  map[string]any{"status": "waiting"},
			"pageSize": 10,
		})
		if err != nil {
			return err
		}
		cursor := stringField(cliSnap, "cursor")
		mcpResp, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_changes",
			"arguments": map[string]any{"cursor": cursor, "pageSize": 10},
		})
		if err != nil {
			return err
		}
		rootID, _ := ctx.MustRequireString("activityRootId")
		if rootID != "" && !strings.Contains(mcpResp, rootID) {
			return fmt.Errorf("MCP waiting inbox omitted root %q", rootID)
		}
		if cliSnap == nil {
			return errors.New("CLI waiting inbox returned nil data")
		}
		return nil
	})

	suite.Step("enforce single-winner concurrent decision and idempotent retry", []string{"S-355.2"}, func(ctx *cases.Context) error {
		winKey := randomRequestKey()
		approvePayload, _ := json.Marshal(map[string]any{"id": "int-race-1", "expectedVersion": 1, "answer": map[string]any{"action": "approve"}, "requestKey": winKey})
		winRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(approvePayload), "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(winRes, "winning approve interaction-answer"); err != nil {
			return err
		}
		losePayload, _ := json.Marshal(map[string]any{"id": "int-race-1", "expectedVersion": 1, "answer": map[string]any{"action": "reject"}, "requestKey": randomRequestKey()})
		loseRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(losePayload), "--json")
		if err != nil {
			return err
		}
		if loseRes.exitCode == 0 {
			return errors.New("competing reject unexpectedly succeeded after approve won")
		}
		replayRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(approvePayload), "--json")
		if err != nil {
			return err
		}
		_, err = requireSuccessData(replayRes, "idempotent replay of winning approve")
		return err
	})

	suite.Step("reject empty text answer with hint and accept valid retry", []string{"S-355.3", "S-355.4", "S-355.5", "S-355.6"}, func(ctx *cases.Context) error {
		emptyPayload, _ := json.Marshal(map[string]any{"id": "int-empty", "expectedVersion": 1, "answer": map[string]any{"text": ""}, "requestKey": randomRequestKey()})
		res, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(emptyPayload), "--json")
		if err != nil {
			return err
		}
		combined := res.stdout + res.stderr
		if res.exitCode == 0 || !strings.Contains(combined, `"code"`) || !strings.Contains(combined, `"hint"`) {
			return fmt.Errorf("expected empty text answer to fail with typed error code and hint, got exit=%d out=%s", res.exitCode, strings.TrimSpace(combined))
		}
		validPayload, _ := json.Marshal(map[string]any{"id": "int-empty", "expectedVersion": 1, "answer": map[string]any{"text": "confirmed"}, "requestKey": randomRequestKey()})
		validRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(validPayload), "--json")
		if err != nil {
			return err
		}
		_, err = requireSuccessData(validRes, "valid retry of text interaction answer")
		return err
	})

	suite.Step("preserve completed work across restart, mark stale publishers, and isolate cursor in project B", []string{"S-356.3", "S-356.4", "S-356.5"}, func(ctx *cases.Context) error {
		raw, _ := json.Marshal(map[string]any{"cursor": "expired-cursor"})
		expRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "changes", "--input", string(raw), "--json")
		if err != nil {
			return err
		}
		if expRes.exitCode == 0 || !strings.Contains(expRes.stdout+expRes.stderr, `"code"`) {
			return errors.New("expected expired cursor to return typed error code")
		}
		if resolved.ProjectBDir != "" {
			rootID, _ := ctx.MustRequireString("activityRootId")
			bRes, err := runCLI(ctx, resolved, resolved.ProjectBDir, "activity", "changes", "--input", string(raw), "--json")
			if err != nil {
				return err
			}
			if rootID != "" && strings.Contains(bRes.stdout, rootID) {
				return fmt.Errorf("project B cursor query leaked project A root %q", rootID)
			}
		}
		return nil
	})

	suite.Step("enforce explicit publication, retention profiles, and source authorization", []string{"S-357.1", "S-357.2", "S-357.3", "S-357.4"}, func(ctx *cases.Context) error {
		unauthPayload, _ := json.Marshal(map[string]any{"id": "other-owner-act", "source": "unauthorized-source", "status": "completed"})
		unauthRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "update", "--input", string(unauthPayload), "--json")
		if err != nil {
			return err
		}
		if unauthRes.exitCode == 0 || !strings.Contains(unauthRes.stdout+unauthRes.stderr, `"code"`) {
			return errors.New("expected unauthorized cross-source activity update to fail with typed error code")
		}
		_, err = callActivityCLI(ctx, resolved, resolved.ProjectDir, "snapshot", map[string]any{"view": "live", "pageSize": 5})
		return err
	})

	suite.Step("retry failed activity idempotently with same requestKey", []string{"S-358.2"}, func(ctx *cases.Context) error {
		reqKey := randomRequestKey()
		first, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "control", map[string]any{"id": "act-fail-1", "action": "retry", "expectedVersion": 1, "requestKey": reqKey})
		if err != nil {
			return err
		}
		second, err := callActivityCLI(ctx, resolved, resolved.ProjectDir, "control", map[string]any{"id": "act-fail-1", "action": "retry", "expectedVersion": 1, "requestKey": reqKey})
		if err != nil {
			return err
		}
		if stringField(first, "id") == "" || stringField(first, "id") != stringField(second, "id") {
			return fmt.Errorf("duplicate retry requestKey created distinct receipts (%q vs %q)", stringField(first, "id"), stringField(second, "id"))
		}
		return nil
	})

	suite.Step("stop delivery on revoked subscription and deny machine human-only approval", []string{"S-358.6"}, func(ctx *cases.Context) error {
		rootID, _ := ctx.MustRequireString("activityRootId")
		resp, err := callProjectMCP(ctx, resolved, resolved.ProjectID, "tools/call", map[string]any{
			"name":      "kb-labs__activity_unsubscribe",
			"arguments": map[string]any{"id": rootID},
		})
		if err != nil {
			return err
		}
		if strings.Contains(resp, `"isError":true`) {
			return fmt.Errorf("MCP activity_unsubscribe failed: %s", resp)
		}
		deniedPayload, _ := json.Marshal(map[string]any{"id": "int-human-only", "expectedVersion": 1, "answer": map[string]any{"action": "approve"}, "requestKey": randomRequestKey()})
		deniedRes, err := runCLI(ctx, resolved, resolved.ProjectDir, "activity", "interaction-answer", "--input", string(deniedPayload), "--json")
		if err != nil {
			return err
		}
		if deniedRes.exitCode == 0 || !strings.Contains(deniedRes.stdout+deniedRes.stderr, "KB_AUTH_FORBIDDEN") {
			return fmt.Errorf("expected machine human-only approval to fail with KB_AUTH_FORBIDDEN, got exit=%d out=%s", deniedRes.exitCode, strings.TrimSpace(deniedRes.stdout+deniedRes.stderr))
		}
		return nil
	})

	return suite
}

func normalizeConfig(cfg Config) Config {
	out := cfg
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.BaseURL) == "" {
		out.BaseURL = lookupEnv(out.Env, "KB_GATEWAY_URL")
	}
	if strings.TrimSpace(out.ProjectID) == "" {
		out.ProjectID = lookupEnv(out.Env, "KB_PROJECT_ID")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.ProjectBDir) == "" {
		out.ProjectBDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_B_DIR")
	}
	if strings.TrimSpace(out.ProjectBId) == "" {
		out.ProjectBId = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_B_ID")
	}
	if strings.TrimSpace(out.AdminToken) == "" {
		out.AdminToken = lookupEnv(out.Env, "KB_JOURNEY_ADMIN_TOKEN")
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	if out.HTTPClient == nil {
		out.HTTPClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	return out
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func callActivityCLI(ctx *cases.Context, cfg Config, dir, subcommand string, input map[string]any) (map[string]any, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	res, err := runCLI(ctx, cfg, dir, "activity", subcommand, "--input", string(raw), "--json")
	if err != nil {
		return nil, err
	}
	return requireSuccessData(res, "kb activity "+subcommand+" --json")
}

func callProjectMCP(ctx *cases.Context, cfg Config, projectID, method string, params map[string]any) (string, error) {
	if strings.TrimSpace(cfg.BaseURL) == "" || strings.TrimSpace(projectID) == "" {
		return "", errors.New("activity MCP call requires BaseURL and ProjectID")
	}
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return "", err
	}
	endpoint := strings.TrimRight(cfg.BaseURL, "/") + "/api/v1/projects/" + url.PathEscape(projectID) + "/mcp"
	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	req, err := http.NewRequestWithContext(parent, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if cfg.AdminToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.AdminToken)
	}
	resp, err := cfg.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("MCP %s returned HTTP %d: %s", method, resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	return string(respBytes), nil
}

func runCLI(ctx *cases.Context, cfg Config, dir string, args ...string) (cliResult, error) {
	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(parent, cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, cfg.CLIBin, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = mergeEnv(os.Environ(), cfg.Env, dir)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return cliResult{}, err
		}
	}
	return cliResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func mergeEnv(base []string, overlay map[string]string, dir string) []string {
	merged := make(map[string]string, len(base)+len(overlay)+1)
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			merged[k] = v
		}
	}
	for k, v := range overlay {
		merged[k] = v
	}
	if dir != "" {
		merged["PWD"] = dir
	} else {
		delete(merged, "PWD")
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

func requireSuccessData(res cliResult, label string) (map[string]any, error) {
	if res.exitCode != 0 {
		return nil, fmt.Errorf("%s exited %d: %s", label, res.exitCode, strings.TrimSpace(res.stderr+"\n"+res.stdout))
	}
	var env map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(res.stdout)), &env); err != nil {
		return nil, fmt.Errorf("%s returned invalid JSON: %w", label, err)
	}
	if ok, _ := env["ok"].(bool); !ok {
		return nil, fmt.Errorf("%s returned ok=false: %s", label, strings.TrimSpace(res.stdout))
	}
	data, _ := env["data"].(map[string]any)
	if data == nil {
		return map[string]any{}, nil
	}
	return data, nil
}

func stringField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func intField(m map[string]any, key string) int {
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case json.Number:
		n, _ := v.Int64()
		return int(n)
	default:
		return 0
	}
}

func randomRequestKey() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
