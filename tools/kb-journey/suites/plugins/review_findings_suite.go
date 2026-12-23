// Package plugins implements binary-backed Go Journey suites for plugin CLI
// contracts, starting with heuristic AI code review findings validation.
package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const defaultCLITimeout = 120 * time.Second

// Config configures the review findings Go Journey suite.
type Config struct {
	CLIBin     string
	ProjectDir string
	Env        map[string]string
	CLITimeout time.Duration
}

// NewReviewFindingsSuite returns a Go Journey suite claiming S-015.2.
func NewReviewFindingsSuite(cfg Config) *cases.Suite {
	resolved := normalizeConfig(cfg)
	suite := cases.NewSuite("plugins-review-findings")

	suite.Step("inspect heuristic review findings", []string{"S-015.2"}, func(ctx *cases.Context) error {
		return runInspectReviewFindings(ctx, resolved)
	})

	return suite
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
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_JOURNEY_PROJECT_DIR")
	}
	if strings.TrimSpace(out.ProjectDir) == "" {
		out.ProjectDir = lookupEnv(out.Env, "KB_PROJECT_ROOT")
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	return out
}

func runInspectReviewFindings(ctx *cases.Context, cfg Config) error {
	if strings.TrimSpace(cfg.ProjectDir) == "" {
		return errors.New("project directory is required (configure ProjectDir or KB_JOURNEY_PROJECT_DIR / KB_PROJECT_ROOT)")
	}
	parent := ctx.Ctx
	if parent == nil {
		parent = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(parent, cfg.CLITimeout)
	defer cancel()

	runCLI := func(args []string) (int, string, string, error) {
		var cmd *exec.Cmd
		if strings.HasSuffix(cfg.CLIBin, ".js") || strings.HasSuffix(cfg.CLIBin, ".mjs") || strings.HasSuffix(cfg.CLIBin, ".cjs") {
			cmd = exec.CommandContext(cmdCtx, "node", append([]string{cfg.CLIBin}, args...)...)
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
				return 0, "", "", fmt.Errorf("execute %s %s: %w", cfg.CLIBin, strings.Join(args, " "), err)
			}
		}
		ctx.RecordInvocation(diag.InvocationRecord{
			Command:    cfg.CLIBin,
			Argv:       args,
			Cwd:        cfg.ProjectDir,
			StartedAt:  started,
			FinishedAt: finished,
			ExitCode:   exitCode,
			Stdout:     truncateOutput(stdout.String()),
			Stderr:     truncateOutput(stderr.String()),
		})
		return exitCode, stdout.String(), stderr.String(), nil
	}

	args := []string{"review", "run", "--mode=heuristic", "--json"}
	exitCode, stdout, stderr, err := runCLI(args)
	if err != nil {
		return err
	}
	if exitCode != 0 && strings.Contains(stdout+stderr, "KB_RUNTIME_UNKNOWN_COMMAND") {
		installArgs := []string{"marketplace", "install", "@kb-labs/review", "--json"}
		if regURL := lookupEnv(cfg.Env, "KB_TEST_REGISTRY_URL"); regURL != "" {
			installArgs = append(installArgs, "--registry", regURL)
		}
		instCode, instOut, instErr, instExecErr := runCLI(installArgs)
		if instExecErr != nil {
			return instExecErr
		}
		if instCode != 0 {
			return fmt.Errorf("install @kb-labs/review before review run exited %d: %s", instCode, truncateOutput(instOut+" "+instErr))
		}
		exitCode, stdout, stderr, err = runCLI(args)
		if err != nil {
			return err
		}
	}
	if exitCode != 0 {
		return fmt.Errorf("kb review run --mode=heuristic --json exited %d: %s", exitCode, truncateOutput(stdout+" "+stderr))
	}
	return validateReviewFindingsPayload([]byte(stdout))
}

func validateReviewFindingsPayload(raw []byte) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("review JSON output is empty")
	}
	var payload map[string]any
	if err := json.Unmarshal(trimmed, &payload); err != nil {
		return fmt.Errorf("review output is not valid JSON: %w", err)
	}
	// Unwrap UX envelope if wrapped as {ok:true,data:{...}}.
	target := payload
	if data, ok := payload["data"].(map[string]any); ok {
		if okVal, hasOK := payload["ok"].(bool); hasOK && !okVal {
			return errors.New("review JSON envelope reported ok=false")
		}
		target = data
	}
	rawFindings, ok := target["findings"].([]any)
	if !ok {
		return errors.New("review JSON contains no findings array")
	}
	for i, rawItem := range rawFindings {
		finding, ok := rawItem.(map[string]any)
		if !ok {
			return fmt.Errorf("review finding[%d] is not an object", i)
		}
		filePath, ok := finding["file"].(string)
		if !ok || strings.TrimSpace(filePath) == "" {
			return fmt.Errorf("review finding[%d] omitted non-empty string file path", i)
		}
		line, ok := finding["line"].(float64)
		if !ok || math.Trunc(line) != line || line < 1 {
			return fmt.Errorf("review finding[%d] omitted positive integer line reference", i)
		}
	}
	return nil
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
