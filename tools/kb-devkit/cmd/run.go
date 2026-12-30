package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/devkit/internal/engine"
	"github.com/kb-labs/devkit/internal/workspace"
	"github.com/spf13/cobra"
)

// resourceSampleInterval is how often `run` logs its admission state, so a
// runner that dies mid-build leaves its last sample in the log.
const resourceSampleInterval = 30 * time.Second

var (
	runAffected    bool
	runDiffOnly    bool
	runPackages    []string
	runNoCache     bool
	runNoDeps      bool
	runLive        bool
	runConcurrency int
	runLane        string
)

// Release lanes partition the workspace for gating: "internal-tool" packages
// (devkit.yaml releaseLane) never ship, everything else is "shipped".
const (
	laneInternalTool = "internal-tool"
	laneShipped      = "shipped"
)

// selectReleaseLane keeps the packages that belong to lane. An empty lane
// keeps everything. Membership is the package's declared ReleaseLane, so the
// split follows the same devkit.yaml data the release gate reads.
func selectReleaseLane(pkgs []workspace.Package, lane string) ([]workspace.Package, error) {
	var internal bool
	switch lane {
	case "":
		return pkgs, nil
	case laneInternalTool:
		internal = true
	case laneShipped:
	default:
		return nil, diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unknown --lane %q.", lane),
			diag.WithHint("Use --lane shipped or --lane internal-tool."))
	}
	selected := make([]workspace.Package, 0, len(pkgs))
	for _, pkg := range pkgs {
		if (pkg.ReleaseLane == laneInternalTool) == internal {
			selected = append(selected, pkg)
		}
	}
	return selected, nil
}

var runCmd = &cobra.Command{
	Use:   "run <task> [task2 ...]",
	Short: "Run tasks across the workspace with content-addressable caching",
	Long: `Runs one or more named tasks (build, lint, test, type-check, or custom)
across all packages in dependency order.

Results are cached by input hash — identical inputs skip execution and
restore outputs instantly. Objects and manifests live in the repository's git
common directory (kb-devkit/), shared by all of its worktrees; task state and
logs stay in this worktree's .kb/devkit/.

Examples:
  kb-devkit run build
  kb-devkit run build lint
  kb-devkit run build lint test --affected
  kb-devkit run build --packages @acme/core-types,@acme/core-runtime
  kb-devkit run build --no-cache
  kb-devkit run deploy`,
	Args: cobra.MinimumNArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		ws, cfg, err := loadWorkspace()
		if err != nil {
			return err
		}

		// Require tasks to be declared in devkit.yaml.
		if len(cfg.Tasks) == 0 {
			return fmt.Errorf("no tasks defined in devkit.yaml\n\n  Add a tasks: section or run `kb-devkit init` to generate a starter config")
		}
		for _, task := range args {
			if _, ok := cfg.Tasks[task]; !ok {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Task %q is not declared in devkit.yaml.", task),
					diag.WithHint("Add the task under tasks: in devkit.yaml, or run `kb-devkit run build` for the standard build task."))
			}
		}

		cacheRoot := filepath.Join(ws.Root, ".kb", "devkit")

		if runNoDeps && runAffected {
			return diag.New("KB_RUNTIME_INPUT_INVALID", "--no-deps cannot be combined with --affected.",
				diag.WithHint("Pass --packages to run specific task(s) without expanding dependencies."))
		}

		// Resolve package filter.
		var pkgs []workspace.Package
		switch {
		case runAffected:
			pkgs, err = engine.AffectedRunPackages(ws, cfg, args, cacheRoot, runDiffOnly)
			if err != nil {
				return fmt.Errorf("affected: %w", err)
			}
			if len(pkgs) == 0 {
				o := newOutput()
				o.OK("No affected or dirty packages — nothing to run")
				return nil
			}
		case len(runPackages) > 0:
			pkgs = ws.FilterByName(runPackages)
			if len(pkgs) == 0 {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("No workspace packages match --packages %q.", strings.Join(runPackages, ", ")),
					diag.WithHint("Run `kb-devkit deps` to list discovered packages, then rerun with one of those package names."))
			}
		}

		if runLane != "" {
			// With no explicit selection the lane applies to the whole workspace.
			if pkgs == nil {
				pkgs = ws.Packages
			}
			pkgs, err = selectReleaseLane(pkgs, runLane)
			if err != nil {
				return err
			}
			if len(pkgs) == 0 {
				newOutput().OK(fmt.Sprintf("No packages in lane %s — nothing to run", runLane))
				return nil
			}
		}

		diagnostics := clikitcommand.FromCommand(cmd).ErrorWriter()
		opts := engine.RunOptions{
			Tasks:    args,
			Packages: pkgs,
			Affected: runAffected,

			DefaultSelection: !runAffected && len(runPackages) == 0,
			NoCache:          runNoCache,
			NoDeps:           runNoDeps,
			LiveOutput:       runLive,
			Concurrency:      runConcurrency,
			WSRoot:           ws.Root,
			CacheRoot:        cacheRoot,

			MemoryProbe:    engine.HostMemoryProbe,
			SampleInterval: resourceSampleInterval,
			OnSample: func(sample engine.AdmissionSample) {
				line, marshalErr := json.Marshal(sample)
				if marshalErr != nil {
					fmt.Fprintf(diagnostics, "devkit resource sample failed: %v\n", marshalErr)
					return
				}
				fmt.Fprintf(diagnostics, "devkit resource sample: %s\n", line)
			},
		}

		o := newOutput()

		if !jsonMode {
			// Admission is never silently off: say so before anything runs.
			// JSON mode keeps its output contract and stays unannotated.
			progressWriter := clikitcommand.FromCommand(cmd).ProgressWriter()
			if cfg.Run.TaskMemoryMB <= 0 && len(cfg.Run.CategoryMemoryMB) == 0 {
				fmt.Fprintln(progressWriter, "memory admission: off (run.task_memory_mb not set)")
			}
			clikitcommand.Println()
			var outputMu sync.Mutex
			if !stdoutIsTerminal() {
				opts.OnHeartbeat = func(packageName, taskName string, elapsed time.Duration) {
					outputMu.Lock()
					defer outputMu.Unlock()
					fmt.Fprintf(progressWriter, "  [RUN ] %s:%s elapsed %s\n", packageName, taskName, elapsed.Round(time.Second))
				}
			}
			opts.OnResult = func(r engine.TaskResult, done, total int) {
				outputMu.Lock()
				defer outputMu.Unlock()
				printTaskResult(progressWriter, o, r, done, total)
			}
		}

		start := time.Now()
		result, err := engine.Run(ws, cfg, opts)
		elapsed := time.Since(start)
		if err != nil {
			var cycleErr *engine.TaskCycleError
			if errors.As(err, &cycleErr) {
				return taskCycleFailure(cycleErr, args)
			}
			var graphErr *engine.TaskGraphError
			if errors.As(err, &graphErr) {
				return taskGraphFailure(graphErr)
			}
			var accountingErr *engine.RunAccountingError
			if errors.As(err, &accountingErr) {
				return taskAccountingFailure(accountingErr, args)
			}
			return err
		}
		summary, err := result.Summary()
		if err != nil {
			var accountingErr *engine.RunAccountingError
			if errors.As(err, &accountingErr) {
				return taskAccountingFailure(accountingErr, args)
			}
			return err
		}
		if len(runPackages) > 0 && summary.Scheduled == 0 {
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				fmt.Sprintf("No task variants match requested task(s) %q for selected package(s) %q.", strings.Join(args, ", "), strings.Join(runPackages, ", ")),
				diag.WithHint("Check the selected packages' categories and task variants in devkit.yaml, then rerun kb-devkit run with a task that applies to those packages."))
		}

		if jsonMode {
			payload := map[string]any{
				"results": result.Results,
				"summary": summary,
				"elapsed": elapsed.String(),
			}
			if len(result.SkippedBuilds) > 0 {
				payload["skippedBuilds"] = result.SkippedBuilds
			}
			if len(result.SkippedManualTasks) > 0 {
				payload["skippedManualTasks"] = result.SkippedManualTasks
			}
			if !result.OK {
				return taskFailure(failedTaskResult(result.Results), payload)
			}
			return JSONOut(payload)
		}

		if len(result.SkippedBuilds) > 0 {
			clikitcommand.Printf("\n  %s\n", o.dim.Render(fmt.Sprintf("skipped build of %d product app packages (category defaultBuild: false); build them with `kb-devkit run build --packages %s`",
				len(result.SkippedBuilds), strings.Join(result.SkippedBuilds, ","))))
		}
		if len(result.SkippedManualTasks) > 0 {
			for _, task := range result.SkippedManualTasks {
				clikitcommand.Printf("  %s\n", o.warning.Render(fmt.Sprintf("skipped manual-only task %s:%s (%s)", task.Package, task.Task, task.Reason)))
			}
		}

		// Summary line.
		s := summary
		clikitcommand.Printf("\n  %s scheduled  %s  %s  %s  %s  %s not affected  %s skipped manual  — %s\n\n",
			o.dim.Render(fmt.Sprintf("%d", s.Scheduled)),
			o.healthy.Render(fmt.Sprintf("%d passed", s.Passed)),
			o.dim.Render(fmt.Sprintf("%d cached", s.Cached)),
			colorCount(s.Failed, o),
			o.warning.Render(fmt.Sprintf("%d blocked", s.Blocked)),
			o.dim.Render(fmt.Sprintf("%d", s.NotAffected)),
			o.warning.Render(fmt.Sprintf("%d", s.SkippedManual)),
			elapsed.Round(time.Millisecond),
		)
		if len(s.BlockedTasks) <= 10 {
			for _, blocked := range s.BlockedTasks {
				clikitcommand.Printf("  %s\n", o.dim.Render(fmt.Sprintf("%s:%s blocked-by %s:%s", blocked.Package, blocked.Task, blocked.BlockedByPackage, blocked.BlockedByTask)))
			}
		} else if len(s.BlockedTasks) > 10 {
			clikitcommand.Printf("  %s\n", o.dim.Render("Blocked task details omitted; rerun with --json for the full list."))
		}

		if !result.OK {
			return taskFailure(failedTaskResult(result.Results), summary)
		}
		return nil
	},
}

func failedTaskResult(results []engine.TaskResult) engine.TaskResult {
	for _, result := range results {
		if !result.OK && !result.Cached {
			return result
		}
	}
	return engine.TaskResult{}
}

func init() {
	runCmd.Flags().BoolVar(&runAffected, "affected", false, "run only changed packages + all downstream dependents")
	runCmd.Flags().BoolVar(&runDiffOnly, "diff-only", false, "with --affected, use only the configured diff; do not include dirty or never-run packages")
	runCmd.Flags().StringSliceVar(&runPackages, "packages", nil, "run specific packages (comma-separated)")
	runCmd.Flags().StringVar(&runLane, "lane", "", "run only one release lane: shipped or internal-tool (devkit.yaml releaseLane)")
	runCmd.Flags().BoolVar(&runNoCache, "no-cache", false, "bypass cache lookup (still stores result)")
	runCmd.Flags().BoolVar(&runNoDeps, "no-deps", false, "run only the requested task(s) on selected packages without expanding task dependencies")
	runCmd.Flags().BoolVar(&runLive, "live", false, "stream output while running (forces concurrency=1)")
	runCmd.Flags().IntVar(&runConcurrency, "concurrency", 0, "upper bound on parallel tasks; memory admission may run fewer (default: NumCPU-1)")
	rootCmd.AddCommand(runCmd)
}

func colorCount(n int, o output) string {
	if n == 0 {
		return o.dim.Render("0 failed")
	}
	return o.errStyle.Render(fmt.Sprintf("%d failed", n))
}

func printTaskResult(w io.Writer, o output, r engine.TaskResult, done, total int) {
	counter := o.dim.Render(fmt.Sprintf("[%3d/%-3d]", done, total))
	var icon, result, cache, elapsed string
	if r.OK {
		icon = o.StatusIcon("healthy")
		result = o.dim.Render("success")
	} else {
		icon = o.StatusIcon("error")
		result = o.errStyle.Render("failed")
	}
	if r.Cached {
		cache = o.dim.Render("cached")
	} else {
		cache = o.dim.Render("-")
	}
	elapsed = o.dim.Render(r.Elapsed.Round(time.Millisecond).String())

	// Truncate long package names.
	name := r.Package
	if len(name) > 42 {
		name = "…" + name[len(name)-41:]
	}

	fmt.Fprintf(w, "  %s %s %-42s  %-12s  %-9s  %-7s  %s\n",
		counter,
		icon,
		name,
		o.dim.Render("["+r.Task+"]"),
		result,
		cache,
		elapsed,
	)

	// Print error output inline.
	if !r.OK && !r.Cached {
		lines, hidden := failureTail(r.Stdout, r.Stderr, failLineLimit())
		if hidden > 0 {
			fmt.Fprintf(w, "           %s\n", o.dim.Render(
				fmt.Sprintf("… %d earlier lines hidden (KB_DEVKIT_FAIL_LINES=0 for all)", hidden)))
		}
		for _, line := range lines {
			fmt.Fprintf(w, "           %s\n", o.dim.Render(line))
		}
	}
}

// failLineLimit returns how many trailing lines of a failed task's output to
// print. Defaults to 50, or unlimited on hosted CI (CI=true), where the runner
// disk holding the full log is gone once the job ends. KB_DEVKIT_FAIL_LINES
// overrides both (0 = unlimited).
func failLineLimit() int {
	limit := 50
	if os.Getenv("CI") == "true" {
		limit = 0
	}
	if v := os.Getenv("KB_DEVKIT_FAIL_LINES"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			limit = n
		}
	}
	return limit
}

// failureTail combines a failed task's stdout and stderr (stdout first, since
// test runners like vitest and `go test` print assertion detail there and
// summarise the failure at the END) and returns the trailing `limit` lines plus
// the count of lines hidden above them. A limit <= 0 means "return everything".
// Showing the tail — not the first lines of stderr, which are usually setup
// noise — is what makes a failed CI task diagnosable.
func failureTail(stdout, stderr string, limit int) (lines []string, hidden int) {
	combined := strings.TrimRight(stdout, "\n")
	if s := strings.TrimRight(stderr, "\n"); s != "" {
		if combined != "" {
			combined += "\n"
		}
		combined += s
	}
	combined = strings.TrimSpace(combined)
	if combined == "" {
		return nil, 0
	}
	all := strings.Split(combined, "\n")
	start := 0
	if limit > 0 && len(all) > limit {
		start = len(all) - limit
	}
	return all[start:], start
}
