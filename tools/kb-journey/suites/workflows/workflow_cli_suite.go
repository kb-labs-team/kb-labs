// Package workflows implements binary-backed Go Journey suites for workflow
// CLI inspection, history, logs, structured failures, and signal termination.
package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	defaultCLITimeout      = 120 * time.Second
	defaultPollInterval    = 2 * time.Second
	defaultHelloTimeout    = 60 * time.Second
	defaultTerminalTimeout = 180 * time.Second
)

// Config configures the workflow CLI Go Journey suite.
type Config struct {
	CLIBin           string
	KBCreateBin      string
	PlatformRoot     string
	ProjectDir       string
	ProjectBDir      string
	Env              map[string]string
	HelloRunID       string
	SuccessfulRunID  string
	FailedRunID      string
	PollInterval     time.Duration
	HelloTimeout     time.Duration
	TerminalTimeout  time.Duration
	CLITimeout       time.Duration
	CommandPluginID  string
}

type cliResult struct {
	args     []string
	exitCode int
	stdout   string
	stderr   string
}

// NewWorkflowCLISuite returns a Go Journey suite claiming S-002.4, S-002.5,
// S-009.2, S-009.3, S-009.4, S-029.2, S-029.3, S-029.4, S-029.5, S-198.9,
// S-270.6, S-351.2, and S-351.3.
func NewWorkflowCLISuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("workflows-cli")

	suite.Step("inspect solo project workflow result", []string{"S-002.4"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "helloRunID", resolved.HelloRunID, "hello")
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.HelloTimeout)
		if err != nil {
			return err
		}
		if err := assertHelloRunDetail(detail); err != nil {
			return err
		}
		ctx.Provide("helloRunID", runID)
		return nil
	})

	suite.Step("find solo project workflow in history", []string{"S-002.5"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "helloRunID", resolved.HelloRunID, "hello")
		if err != nil {
			return err
		}
		res, err := runCLI(ctx, resolved, "workflow", "runs", "list", "--workflow=hello", "--json")
		if err != nil {
			return err
		}
		data, err := requireSuccessData(res, "kb workflow runs list --workflow=hello --json")
		if err != nil {
			return err
		}
		return assertHelloRunListed(data, runID)
	})

	suite.Step("inspect selected successful run", []string{"S-009.2"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "successfulRunID", resolved.SuccessfulRunID, "journey-hello")
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		if status, _ := detail["status"].(string); status != "success" {
			return fmt.Errorf("selected workflow run %q ended with status %q, want %q", runID, status, "success")
		}
		ctx.Provide("successfulRunID", runID)
		return nil
	})

	suite.Step("inspect selected successful run logs", []string{"S-009.3"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "successfulRunID", resolved.SuccessfulRunID, "journey-hello")
		if err != nil {
			return err
		}
		logs, err := fetchRunLogs(ctx, resolved, runID)
		if err != nil {
			return err
		}
		if !strings.Contains(strings.ToLower(logs), "hello") {
			return fmt.Errorf("selected workflow run %q logs did not contain expected hello output", runID)
		}
		return nil
	})

	suite.Step("inspect failed step and error", []string{"S-029.2"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "failedRunID", resolved.FailedRunID, "journey-fails")
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		if err := assertDeliberateFailureDetail(detail); err != nil {
			return err
		}
		ctx.Provide("failedRunID", runID)
		return nil
	})

	suite.Step("inspect failed run history details", []string{"S-009.4"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "failedRunID", resolved.FailedRunID, "journey-fails")
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		return assertFailedRunHistory(detail)
	})

	suite.Step("inspect failing command logs", []string{"S-029.3"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "failedRunID", resolved.FailedRunID, "journey-fails")
		if err != nil {
			return err
		}
		logs, err := fetchRunLogs(ctx, resolved, runID)
		if err != nil {
			return err
		}
		return assertFailingLogs(logs)
	})

	suite.Step("inspect persisted command diagnostics and outputs", []string{"S-029.4"}, func(ctx *cases.Context) error {
		startRes, err := runCLI(ctx, resolved, "workflow", "run", "--workflow-id=journey-command-fails", "--json")
		if err != nil {
			return err
		}
		startData, err := requireSuccessData(startRes, "kb workflow run --workflow-id=journey-command-fails --json")
		if err != nil {
			return err
		}
		runID, err := extractRunID(startData)
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		if err := assertStructuredCommandFailureDetail(detail); err != nil {
			return err
		}
		logRes, err := runCLI(
			ctx,
			resolved,
			"logs", "query",
			"--plugin-id", resolved.CommandPluginID,
			"--run-id", runID,
			"--level", "error",
			"--json",
		)
		if err != nil {
			return err
		}
		if logRes.exitCode != 0 {
			return fmt.Errorf("workflow run log query exited %d: %s", logRes.exitCode, truncateOutput(logRes.stdout))
		}
		envelope, err := decodeEnvelope(logRes.stdout, "kb logs query --json")
		if err != nil {
			return err
		}
		return assertWorkflowFailureLogRecords(envelope, resolved.CommandPluginID, runID)
	})

	suite.Step("run and inspect a signal-terminated workflow", []string{"S-029.5"}, func(ctx *cases.Context) error {
		startRes, err := runCLI(ctx, resolved, "workflow", "run", "--workflow-id=journey-signal-fails", "--json")
		if err != nil {
			return err
		}
		startData, err := requireSuccessData(startRes, "kb workflow run --workflow-id=journey-signal-fails --json")
		if err != nil {
			return err
		}
		runID, err := extractRunID(startData)
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		return assertSignalTerminatedDetail(detail)
	})

	suite.Step("view local workflow run with inputs", []string{"S-351.2"}, func(ctx *cases.Context) error {
		runID, err := ensureRunIDWithInput(ctx, resolved, "inputHelloRunID", "journey-hello", `{"message":"hello"}`)
		if err != nil {
			return err
		}
		detail, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout)
		if err != nil {
			return err
		}
		if status, _ := detail["status"].(string); status != "success" {
			return fmt.Errorf("input workflow run %q ended with status %q, want %q", runID, status, "success")
		}
		ctx.Provide("inputHelloRunID", runID)
		return nil
	})

	suite.Step("inspect local workflow run logs with inputs", []string{"S-351.3"}, func(ctx *cases.Context) error {
		runID, err := ensureRunIDWithInput(ctx, resolved, "inputHelloRunID", "journey-hello", `{"message":"hello"}`)
		if err != nil {
			return err
		}
		res, err := runCLI(ctx, resolved, "workflow", "runs", "logs", runID, "--json")
		if err != nil {
			return err
		}
		if res.exitCode != 0 {
			return fmt.Errorf("kb workflow runs logs %s exited %d: %s", runID, res.exitCode, truncateOutput(res.stdout))
		}
		if !strings.Contains(strings.ToLower(res.stdout), "hello") {
			return fmt.Errorf("input workflow run %q logs did not contain expected hello payload", runID)
		}
		return nil
	})

	suite.Step("query failing plugin workflow step logs", []string{"S-270.6"}, func(ctx *cases.Context) error {
		runID, err := ensureRunID(ctx, resolved, "commandFailureRunID", "", "journey-command-fails")
		if err != nil {
			return err
		}
		if _, err := pollTerminalRun(ctx, resolved, runID, resolved.TerminalTimeout); err != nil {
			return err
		}
		res, err := runCLI(ctx, resolved, "logs", "query",
			"--plugin-id", resolved.CommandPluginID,
			"--run-id", runID,
			"--level", "error",
			"--json",
		)
		if err != nil {
			return err
		}
		if res.exitCode != 0 {
			return fmt.Errorf("workflow run log query exited %d: %s", res.exitCode, truncateOutput(res.stdout))
		}
		envelope, err := decodeEnvelope(res.stdout, "kb logs query --json")
		if err != nil {
			return err
		}
		return assertWorkflowFailureLogRecords(envelope, resolved.CommandPluginID, runID)
	})

	suite.Step("verify platform storage adapter config persistence", []string{"S-198.9"}, func(ctx *cases.Context) error {
		adapterRes, err := runCLI(ctx, resolved, "config", "get", "--scope", "platform", "platform.adapters.storage", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(adapterRes, "kb config get --scope platform platform.adapters.storage --json"); err != nil {
			return err
		}
		optsRes, err := runCLI(ctx, resolved, "config", "get", "--scope", "platform", "platform.adapterOptions.storage", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(optsRes, "kb config get --scope platform platform.adapterOptions.storage --json"); err != nil {
			return err
		}
		runsRes, err := runCLI(ctx, resolved, "workflow", "runs", "list", "--limit=100", "--json")
		if err != nil {
			return err
		}
		if _, err := requireSuccessData(runsRes, "kb workflow runs list --limit=100 --json"); err != nil {
			return err
		}
		return nil
	})

	return suite
}

func ensureRunIDWithInput(ctx *cases.Context, cfg Config, key, workflowID, inputJSON string) (string, error) {
	if existing, err := ctx.MustRequireString(key); err == nil && strings.TrimSpace(existing) != "" {
		return strings.TrimSpace(existing), nil
	}
	res, err := runCLI(ctx, cfg, "workflow", "run", "--workflow-id="+workflowID, "--input="+inputJSON, "--json")
	if err != nil {
		return "", err
	}
	data, err := requireSuccessData(res, "kb workflow run --workflow-id="+workflowID+" --input=... --json")
	if err != nil {
		return "", err
	}
	runID, err := extractRunID(data)
	if err != nil {
		return "", err
	}
	ctx.Provide(key, runID)
	return runID, nil
}

func lookupEnv(env map[string]string, key string) string {
	if env != nil {
		if v := strings.TrimSpace(env[key]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(os.Getenv(key))
}

func normalizeConfig(cfg Config) Config {
	out := cfg
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = lookupEnv(out.Env, "KB_CREATE_BIN")
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = "kb-create"
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_JOURNEY_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_PROJECT_ROOT")
	}
	if strings.TrimSpace(out.HelloRunID) == "" {
		out.HelloRunID = lookupEnv(out.Env, "KB_JOURNEY_HELLO_RUN_ID")
	}
	if strings.TrimSpace(out.SuccessfulRunID) == "" {
		out.SuccessfulRunID = lookupEnv(out.Env, "KB_JOURNEY_SUCCESS_RUN_ID")
	}
	if strings.TrimSpace(out.FailedRunID) == "" {
		out.FailedRunID = lookupEnv(out.Env, "KB_JOURNEY_FAILED_RUN_ID")
	}
	if out.PollInterval <= 0 {
		out.PollInterval = defaultPollInterval
	}
	if out.HelloTimeout <= 0 {
		out.HelloTimeout = defaultHelloTimeout
	}
	if out.TerminalTimeout <= 0 {
		out.TerminalTimeout = defaultTerminalTimeout
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	if strings.TrimSpace(out.CommandPluginID) == "" {
		out.CommandPluginID = "@kb-labs/journey-workflow-command"
	}
	return out
}

func ensureRunID(ctx *cases.Context, cfg Config, ctxKey, configured, workflowID string) (string, error) {
	if val, ok := ctx.Require(ctxKey); ok {
		if id, ok := val.(string); ok && strings.TrimSpace(id) != "" {
			return strings.TrimSpace(id), nil
		}
	}
	if strings.TrimSpace(configured) != "" {
		return strings.TrimSpace(configured), nil
	}
	res, err := runCLI(ctx, cfg, "workflow", "run", "--workflow-id="+workflowID, "--json")
	if err != nil {
		return "", err
	}
	data, err := requireSuccessData(res, fmt.Sprintf("kb workflow run --workflow-id=%s --json", workflowID))
	if err != nil {
		return "", err
	}
	id, err := extractRunID(data)
	if err != nil {
		return "", err
	}
	ctx.Provide(ctxKey, id)
	return id, nil
}

func runCLI(ctx *cases.Context, cfg Config, args ...string) (cliResult, error) {
	if strings.TrimSpace(cfg.ProjectDir) == "" {
		return cliResult{}, errors.New("workflow project directory is not set (configure ProjectDir or KB_JOURNEY_PROJECT_DIR / KB_PROJECT_ROOT)")
	}
	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(parent, cfg.CLITimeout)
	defer cancel()

	var cmd *exec.Cmd
	if strings.HasSuffix(cfg.CLIBin, ".js") || strings.HasSuffix(cfg.CLIBin, ".mjs") || strings.HasSuffix(cfg.CLIBin, ".cjs") {
		nodeArgs := append([]string{cfg.CLIBin}, args...)
		cmd = exec.CommandContext(cmdCtx, "node", nodeArgs...)
	} else {
		cmd = exec.CommandContext(cmdCtx, cfg.CLIBin, args...)
	}
	cmd.Dir = cfg.ProjectDir
	cmd.Env = mergeEnv(os.Environ(), cfg.Env)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return cliResult{}, fmt.Errorf("execute %s %v: %w", cfg.CLIBin, args, err)
		}
	}
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    cfg.CLIBin,
		Argv:       append([]string(nil), args...),
		Cwd:        cfg.ProjectDir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     truncateOutput(stdout.String()),
		Stderr:     truncateOutput(stderr.String()),
	})
	return cliResult{
		args:     args,
		exitCode: exitCode,
		stdout:   stdout.String(),
		stderr:   stderr.String(),
	}, nil
}

func pollTerminalRun(ctx *cases.Context, cfg Config, runID string, timeout time.Duration) (map[string]any, error) {
	deadline := time.Now().Add(timeout)
	for {
		res, err := runCLI(ctx, cfg, "workflow", "runs", "view", runID, "--json=all")
		if err != nil {
			return nil, err
		}
		data, err := requireSuccessData(res, "kb workflow runs view --json=all")
		if err != nil {
			return nil, err
		}
		detail, err := validateRunDetail(data)
		if err != nil {
			return nil, err
		}
		status, _ := detail["status"].(string)
		if isTerminalStatus(status) {
			return detail, nil
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("workflow run %q did not reach a terminal status within %s (last status=%q)", runID, timeout, status)
		}
		timer := time.NewTimer(cfg.PollInterval)
		select {
		case <-timer.C:
		case <-ctxDone(ctx.Ctx):
			timer.Stop()
			return nil, fmt.Errorf("context cancelled while waiting for workflow run %q", runID)
		}
	}
}

func fetchRunLogs(ctx *cases.Context, cfg Config, runID string) (string, error) {
	res, err := runCLI(ctx, cfg, "workflow", "runs", "logs", runID, "--json")
	if err != nil {
		return "", err
	}
	data, err := requireSuccessData(res, "kb workflow runs logs --json")
	if err != nil {
		return "", err
	}
	entries, err := validateLogsData(data)
	if err != nil {
		return "", err
	}
	var b strings.Builder
	for _, entry := range entries {
		msg, _ := entry["message"].(string)
		b.WriteString(msg)
		b.WriteByte('\n')
	}
	return b.String(), nil
}

func decodeEnvelope(raw, command string) (map[string]any, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("`%s` returned empty stdout", command)
	}
	var env map[string]any
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		return nil, fmt.Errorf("`%s` did not return valid JSON: %w (%s)", command, err, truncateOutput(trimmed))
	}
	return env, nil
}

func requireSuccessData(res cliResult, command string) (any, error) {
	if res.exitCode != 0 {
		return nil, fmt.Errorf("`%s` exited %d: %s", command, res.exitCode, truncateOutput(res.stdout+" "+res.stderr))
	}
	env, err := decodeEnvelope(res.stdout, command)
	if err != nil {
		return nil, err
	}
	if ok, _ := env["ok"].(bool); !ok {
		return nil, fmt.Errorf("`%s` returned ok!=true: %s", command, truncateOutput(res.stdout))
	}
	data, hasData := env["data"]
	if !hasData {
		return nil, fmt.Errorf("`%s` JSON envelope is missing required `data` field", command)
	}
	return data, nil
}

func extractRunID(data any) (string, error) {
	obj, ok := data.(map[string]any)
	if !ok {
		return "", fmt.Errorf("`kb workflow run --json` expected `data` object, got %T", data)
	}
	id, err := requireString(obj, "runId", "kb workflow run --json")
	if err != nil {
		return "", err
	}
	if _, err := requireString(obj, "status", "kb workflow run --json"); err != nil {
		return "", err
	}
	return id, nil
}

func validateRunDetail(data any) (map[string]any, error) {
	const cmd = "kb workflow runs view --json=all"
	detail, ok := data.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("`%s` expected `data` object, got %T", cmd, data)
	}
	if _, err := requireString(detail, "id", cmd); err != nil {
		return nil, err
	}
	if _, err := requireString(detail, "name", cmd); err != nil {
		return nil, err
	}
	if _, err := requireStatus(detail, cmd); err != nil {
		return nil, err
	}
	return detail, nil
}

func validateRunJobs(detail map[string]any, cmd string) ([]map[string]any, error) {
	rawJobs, ok := detail["jobs"].([]any)
	if !ok {
		return nil, fmt.Errorf("`%s` requires `data.jobs` array", cmd)
	}
	jobs := make([]map[string]any, 0, len(rawJobs))
	for i, rawJob := range rawJobs {
		job, ok := rawJob.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("`%s` requires `data.jobs[%d]` object", cmd, i)
		}
		rawSteps, ok := job["steps"].([]any)
		if !ok {
			return nil, fmt.Errorf("`%s` requires `data.jobs[%d].steps` array", cmd, i)
		}
		for j, rawStep := range rawSteps {
			if _, ok := rawStep.(map[string]any); !ok {
				return nil, fmt.Errorf("`%s` requires `data.jobs[%d].steps[%d]` object", cmd, i, j)
			}
		}
		jobs = append(jobs, job)
	}
	return jobs, nil
}

func collectRunSteps(detail map[string]any, cmd string) ([]map[string]any, error) {
	jobs, err := validateRunJobs(detail, cmd)
	if err != nil {
		return nil, err
	}
	var steps []map[string]any
	for _, job := range jobs {
		for _, rawStep := range job["steps"].([]any) {
			steps = append(steps, rawStep.(map[string]any))
		}
	}
	return steps, nil
}

func validateLogsData(data any) ([]map[string]any, error) {
	const cmd = "kb workflow runs logs --json"
	obj, ok := data.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("`%s` expected `data` object, got %T", cmd, data)
	}
	rawLogs, ok := obj["logs"].([]any)
	if !ok {
		return nil, fmt.Errorf("`%s` requires `data.logs` array", cmd)
	}
	out := make([]map[string]any, 0, len(rawLogs))
	for i, raw := range rawLogs {
		entry, ok := raw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("`%s` requires `data.logs[%d]` object", cmd, i)
		}
		if _, err := requireString(entry, "level", cmd); err != nil {
			return nil, err
		}
		if _, err := requireString(entry, "message", cmd); err != nil {
			return nil, err
		}
		if _, err := requireString(entry, "timestamp", cmd); err != nil {
			return nil, err
		}
		out = append(out, entry)
	}
	return out, nil
}

func assertHelloRunDetail(detail map[string]any) error {
	if status, _ := detail["status"].(string); status != "success" {
		return fmt.Errorf("hello workflow ended with status %q, want %q", status, "success")
	}
	steps, err := collectRunSteps(detail, "kb workflow runs view --json=all")
	if err != nil {
		return err
	}
	var combined strings.Builder
	for _, st := range steps {
		if out, ok := st["output"].(string); ok {
			combined.WriteString(out)
			combined.WriteByte(' ')
		}
		if outputs, ok := st["outputs"]; ok && outputs != nil {
			if encoded, err := json.Marshal(outputs); err == nil {
				combined.Write(encoded)
				combined.WriteByte('\n')
			}
		}
	}
	if !strings.Contains(combined.String(), "hello-workflow") {
		return fmt.Errorf("hello workflow detail omitted expected output %q", "hello-workflow")
	}
	return nil
}

func assertHelloRunListed(data any, runID string) error {
	const cmd = "kb workflow runs list --workflow=hello --json"
	rawRuns, ok := data.([]any)
	if !ok {
		return fmt.Errorf("`%s` expected `data` array of WorkflowRunSummary", cmd)
	}
	sawRunWithoutWorkflowID := false
	for i, raw := range rawRuns {
		run, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("`%s` requires `data[%d]` object", cmd, i)
		}
		id, err := requireString(run, "id", cmd)
		if err != nil {
			return err
		}
		if _, err := requireString(run, "name", cmd); err != nil {
			return err
		}
		status, err := requireStatus(run, cmd)
		if err != nil {
			return err
		}
		workflowID, hasWorkflowID := run["workflowId"].(string)
		if id == runID && !hasWorkflowID {
			sawRunWithoutWorkflowID = true
		}
		if id == runID && workflowID == "hello" && status == "success" {
			return nil
		}
	}
	if sawRunWithoutWorkflowID {
		return fmt.Errorf("`%s` contract violation: requires `data[].workflowId`, but run %q omitted it", cmd, runID)
	}
	return fmt.Errorf("workflow list omitted successful hello run %q", runID)
}

func assertDeliberateFailureDetail(detail map[string]any) error {
	if status, _ := detail["status"].(string); status != "failed" {
		return fmt.Errorf("failing workflow ended with status %q, want %q", status, "failed")
	}
	steps, err := collectRunSteps(detail, "kb workflow runs view --json=all")
	if err != nil {
		return err
	}
	var failedStep map[string]any
	for _, st := range steps {
		if st["status"] == "failed" {
			failedStep = st
			break
		}
	}
	if failedStep == nil {
		return errors.New("run detail did not identify any failed step")
	}
	name, _ := failedStep["name"].(string)
	spec, _ := failedStep["spec"].(map[string]any)
	specID, _ := spec["id"].(string)
	if name != "Deliberate failure" || specID != "deliberate-failure" {
		return fmt.Errorf("unexpected failed step identity: name=%q spec.id=%q", name, specID)
	}
	errObj, ok := failedStep["error"].(map[string]any)
	if !ok {
		return errors.New("failed step detail omitted structured error object")
	}
	code, _ := errObj["code"].(string)
	msg, _ := errObj["message"].(string)
	hint, _ := errObj["hint"].(string)
	details, _ := errObj["details"].(map[string]any)
	exitCode, _ := details["exitCode"].(string)
	if code != "WORKFLOW_SHELL_COMMAND_FAILED" || !strings.Contains(msg, "code 23") || hint == "" || exitCode != "23" {
		return fmt.Errorf("failed step did not report typed shell failure: code=%q exitCode=%q hintSet=%v", code, exitCode, hint != "")
	}
	return nil
}

func assertFailedRunHistory(detail map[string]any) error {
	if status, _ := detail["status"].(string); status != "failed" {
		return fmt.Errorf("failed run history reported status %q, want %q", status, "failed")
	}
	steps, err := collectRunSteps(detail, "kb workflow runs view --json=all")
	if err != nil {
		return err
	}
	for _, st := range steps {
		if st["status"] == "failed" && st["error"] != nil {
			return nil
		}
	}
	return errors.New("failed run detail omitted the failure reason and failed step")
}

func assertFailingLogs(logs string) error {
	if !strings.Contains(logs, "journey-failure-diagnostic") {
		return errors.New("failed workflow logs omitted the failing command diagnostic")
	}
	lower := strings.ToLower(logs)
	for _, marker := range []string{"goroutine ", "traceback", "stack trace"} {
		if strings.Contains(lower, marker) {
			return fmt.Errorf("workflow logs exposed a raw service stack trace marker (%q)", strings.TrimSpace(marker))
		}
	}
	return nil
}

func assertStructuredCommandFailureDetail(detail map[string]any) error {
	const cmd = "kb workflow runs view --json=all"
	if status, _ := detail["status"].(string); status != "failed" {
		return fmt.Errorf("structured command workflow ended with status %q, want %q", status, "failed")
	}
	steps, err := collectRunSteps(detail, cmd)
	if err != nil {
		return err
	}
	var matches []map[string]any
	for _, st := range steps {
		spec, _ := st["spec"].(map[string]any)
		if spec["id"] == "command-failure" {
			matches = append(matches, st)
		}
	}
	if len(matches) != 1 || matches[0]["status"] != "failed" {
		return fmt.Errorf("run detail did not identify exactly one failed command-failure step (got %d)", len(matches))
	}
	errObj, ok := matches[0]["error"].(map[string]any)
	if !ok {
		return errors.New("command-failure step omitted structured error object")
	}
	if errObj["code"] != "KB_RUNTIME_COMMAND_FAILED" || errObj["hint"] != "Inspect the journey command output." {
		return fmt.Errorf("command-failure step returned unexpected code=%v hint=%v", errObj["code"], errObj["hint"])
	}
	diags, ok := errObj["diagnostics"].([]any)
	if !ok || len(diags) != 1 {
		return fmt.Errorf("command-failure step expected exactly 1 diagnostic, got %T", errObj["diagnostics"])
	}
	d, ok := diags[0].(map[string]any)
	if !ok ||
		d["code"] != "JOURNEY_COMMAND_FAILED" ||
		d["severity"] != "error" ||
		d["path"] != "report.txt" ||
		d["message"] != "A reported check failed." {
		return fmt.Errorf("command-failure diagnostic mismatch: %#v", diags[0])
	}
	outputs, ok := matches[0]["outputs"].(map[string]any)
	if !ok ||
		outputs["stdout"] != "partial workflow report" ||
		outputs["stderr"] != "workflow failure details" ||
		!jsonNumberEquals(outputs["exitCode"], 23) ||
		len(outputs) != 3 {
		return fmt.Errorf("command-failure step did not retain exact captured outputs: %#v", matches[0]["outputs"])
	}
	return nil
}

func assertWorkflowFailureLogRecords(envelope map[string]any, pluginID, runID string) error {
	commandData, _ := envelope["data"].(map[string]any)
	queryData, _ := commandData["data"].(map[string]any)
	records, ok := queryData["logs"].([]any)
	if !ok || len(records) == 0 {
		return errors.New("workflow run log query omitted its data.data.logs records")
	}
	for i, raw := range records {
		rec, ok := raw.(map[string]any)
		if !ok {
			return fmt.Errorf("workflow run log query record[%d] is not an object", i)
		}
		if rec["pluginId"] != pluginID || rec["runId"] != runID || rec["level"] != "error" {
			return fmt.Errorf("workflow run log filter returned out-of-scope record[%d]: pluginId=%v runId=%v level=%v",
				i, rec["pluginId"], rec["runId"], rec["level"])
		}
		execID, _ := rec["executionId"].(string)
		if execID == "" || execID == runID {
			return fmt.Errorf("workflow run log query omitted step executionId distinct from runId in record[%d]", i)
		}
	}
	return nil
}

func assertSignalTerminatedDetail(detail map[string]any) error {
	const cmd = "kb workflow runs view --json=all"
	if status, _ := detail["status"].(string); status != "failed" {
		return fmt.Errorf("signal-terminated workflow ended with status %q, want %q", status, "failed")
	}
	steps, err := collectRunSteps(detail, cmd)
	if err != nil {
		return err
	}
	var matches []map[string]any
	for _, st := range steps {
		spec, _ := st["spec"].(map[string]any)
		if spec["id"] == "signal-termination" {
			matches = append(matches, st)
		}
	}
	if len(matches) != 1 || matches[0]["status"] != "failed" {
		return fmt.Errorf("signal-terminated shell did not fail its run and step (matches=%d)", len(matches))
	}
	errObj, ok := matches[0]["error"].(map[string]any)
	if !ok {
		return errors.New("signal-terminated step omitted structured error object")
	}
	if errObj["code"] != "WORKFLOW_SHELL_PROCESS_TERMINATED" {
		return fmt.Errorf("signal-terminated step error code=%v, want WORKFLOW_SHELL_PROCESS_TERMINATED", errObj["code"])
	}
	msg, err := requireString(errObj, "message", cmd)
	if err != nil {
		return err
	}
	if !strings.Contains(msg, "SIGKILL") {
		return fmt.Errorf("signal-terminated step message %q omitted SIGKILL", msg)
	}
	if _, err := requireString(errObj, "hint", cmd); err != nil {
		return err
	}
	details, ok := errObj["details"].(map[string]any)
	if !ok || details["signal"] != "SIGKILL" {
		return fmt.Errorf("signal-terminated step details omitted signal=SIGKILL: %#v", errObj["details"])
	}
	if _, hasExit := details["exitCode"]; hasExit {
		return errors.New("signal-terminated step error details unexpectedly reported exitCode")
	}
	if outputs, ok := matches[0]["outputs"].(map[string]any); ok {
		if _, hasExit := outputs["exitCode"]; hasExit {
			return errors.New("signal-terminated step outputs unexpectedly reported exitCode")
		}
	}
	return nil
}

func requireString(m map[string]any, key, cmd string) (string, error) {
	val, ok := m[key].(string)
	if !ok || val == "" {
		return "", fmt.Errorf("`%s` contract requires non-empty string %q", cmd, key)
	}
	return val, nil
}

func requireStatus(m map[string]any, cmd string) (string, error) {
	status, err := requireString(m, "status", cmd)
	if err != nil {
		return "", err
	}
	switch status {
	case "queued", "running", "success", "failed", "cancelled":
		return status, nil
	default:
		return "", fmt.Errorf("`%s` contract violation: invalid status %q", cmd, status)
	}
}

func isTerminalStatus(status string) bool {
	return status == "success" || status == "failed" || status == "cancelled"
}

func jsonNumberEquals(v any, want int) bool {
	switch n := v.(type) {
	case float64:
		return n == float64(want)
	case int:
		return n == want
	case int64:
		return n == int64(want)
	default:
		return false
	}
}

func mergeEnv(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			m[k] = v
		}
	}
	for k, v := range overrides {
		m[k] = v
	}
	out := make([]string, 0, len(m))
	for k, v := range m {
		out = append(out, k+"="+v)
	}
	return out
}

func truncateOutput(s string) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) > 500 {
		return trimmed[len(trimmed)-500:]
	}
	return trimmed
}

func ctxDone(ctx context.Context) <-chan struct{} {
	if ctx == nil {
		return nil
	}
	return ctx.Done()
}

// ResolveDefaultProjectDir returns the best-effort installed project directory.
func ResolveDefaultProjectDir() string {
	for _, key := range []string{"KB_JOURNEY_PROJECT_DIR", "KB_PROJECT_ROOT"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			if abs, err := filepath.Abs(v); err == nil {
				return abs
			}
			return v
		}
	}
	return ""
}
