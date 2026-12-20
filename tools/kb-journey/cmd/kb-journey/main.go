// Command kb-journey is the unified Go E2E/Journey runner for KB Labs.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/result"
	"github.com/spf13/cobra"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/host"
	"github.com/kb-labs/kb-journey/internal/playwright"
	"github.com/kb-labs/kb-journey/internal/registry"
	"github.com/kb-labs/kb-journey/internal/snapshot"
	"github.com/kb-labs/kb-journey/internal/spec"
)

var (
	version = "dev"
	commit  = "none"
	date    = "unknown"
)

func main() {
	clikitcommand.Exit(executeForTest(os.Args[1:], os.Stdout, os.Stderr))
}

func executeForTest(args []string, stdout, stderr io.Writer) diag.ExitStatus {
	return clikitcommand.Execute(newRootCommand(), args, stdout, stderr)
}

func newRootCommand() *cobra.Command {
	root := &cobra.Command{
		Use:     "kb-journey",
		Short:   "Unified Go E2E and Journey runner for KB Labs",
		Version: fmt.Sprintf("%s (%s %s)", version, commit, date),
	}
	root.PersistentFlags().Bool("json", false, "emit machine-readable output")
	root.PersistentFlags().Bool("agent", false, "emit compact agent-readable output")
	root.AddCommand(
		newRunCommand(),
		newSnapshotCommand(),
		newListCommand(),
		newValidateCommand(),
		newAuditCommand(),
	)
	return root
}

// builtinSuites returns the registered Journey suites available to PR 1 CLI commands.
// Subsequent PRs plug domain suites directly into this registry.
func builtinSuites() map[string]*cases.Suite {
	smoke := cases.NewSuite("smoke")
	smoke.Flow("verify isolated host layout", []string{"PC-001.1"}).
		Capability("host").
		Provide("installRoot").
		Run(func(ctx *cases.Context) error {
			root := os.Getenv("KB_JOURNEY_INSTALL_ROOT")
			if root == "" {
				return fmt.Errorf("KB_JOURNEY_INSTALL_ROOT is not set")
			}
			sess, err := host.NewSession(host.Config{InstallRoot: root})
			if err != nil {
				return err
			}
			ctx.Provide("installRoot", sess.Layout().InstallRoot())
			return nil
		})
	return map[string]*cases.Suite{
		smoke.Name: smoke,
	}
}

func newRunCommand() *cobra.Command {
	var (
		suiteName          string
		specPath           string
		stepsDir           string
		specVars           []string
		workspaceRoot      string
		baseURL            string
		mode               string
		runID              string
		reportDir          string
		installRoot        string
		candidateID        string
		configPath         string
		playwrightJSONPath string
		selectIDs          []string
		stopOnFailure      bool
	)
	cmd := &cobra.Command{
		Use:   "run",
		Short: "Execute a Journey suite, declarative YAML spec, or convert a Playwright JSON report into kb.qa-case-run/v3",
		RunE: func(cmd *cobra.Command, _ []string) error {
			if mode != "local" && mode != "secured" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported mode %q.", mode),
					diag.WithHint("Pass --mode local or --mode secured."))
			}
			if specPath != "" {
				loadedSpec, loadedSteps, err := spec.LoadAndValidateSpec(specPath, stepsDir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
				}
				var hostStateDir string
				if installRoot != "" {
					_ = os.Setenv("KB_JOURNEY_INSTALL_ROOT", installRoot)
				}
				adapter, err := newPrimitivesAdapter(primitivesAdapterConfig{
					WorkspaceRoot: workspaceRoot,
					BaseURL:       baseURL,
					InstallRoot:   installRoot,
				})
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_UNEXPECTED", "Failed to initialize primitive runtime adapter.")
				}
				defer func() { _ = adapter.Close() }()
				if adapter.State() != nil && adapter.State().Host != nil {
					hostStateDir = adapter.State().Host.State().Dir
				}
				vars := make(map[string]any, len(specVars))
				for _, entry := range specVars {
					k, v, ok := strings.Cut(entry, "=")
					if !ok || strings.TrimSpace(k) == "" {
						return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Invalid --var entry %q.", entry),
							diag.WithHint("Pass --var key=value."))
					}
					vars[k] = v
				}
				exec := &spec.Executor{
					Primitives: adapter,
					StepsDir:   stepsDir,
					Steps:      loadedSteps,
					RunConfig: cases.RunConfig{
						RunID:         runID,
						Mode:          mode,
						CandidateID:   candidateID,
						Selection:     selectIDs,
						ReportDir:     reportDir,
						HostStateDir:  hostStateDir,
						ConfigPath:    configPath,
						StopOnFailure: stopOnFailure,
					},
				}
				res, err := exec.RunSpec(cmd.Context(), loadedSpec, vars)
				if err != nil {
					return err
				}
				if reportDir != "" {
					if err := cases.WriteCaseRunJSON(filepath.Join(reportDir, "case-run.json"), res.CaseRun, reportDir); err != nil {
						return err
					}
					if err := cases.WriteServiceJourneyJSON(filepath.Join(reportDir, "service-journey.json"), res.Report, reportDir); err != nil {
						return err
					}
				}
				if !res.Passed {
					return diag.New("KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Journey spec %q failed.", loadedSpec.Name),
						diag.WithHint("Inspect the diagnostic bundle under <report-dir>/diag/."))
				}
				return result.Return(res.Report)
			}
			if playwrightJSONPath != "" {
				raw, err := os.ReadFile(playwrightJSONPath)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Could not read Playwright JSON report.")
				}
				parsed, err := playwright.ParseReport(raw, playwright.ParseOptions{
					RunID:       runID,
					Mode:        mode,
					ReportDir:   reportDir,
					CandidateID: candidateID,
				})
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Could not parse Playwright JSON report.")
				}
				if reportDir != "" {
					outPath := filepath.Join(reportDir, "case-run.json")
					if err := cases.WriteCaseRunJSON(outPath, parsed.CaseRun, reportDir); err != nil {
						return err
					}
				}
				return result.Return(parsed.CaseRun)
			}

			suites := builtinSuites()
			suite, ok := suites[suiteName]
			if !ok {
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unknown suite %q.", suiteName),
					diag.WithHint("Run `kb-journey list` to see available suites."))
			}
			if installRoot != "" {
				_ = os.Setenv("KB_JOURNEY_INSTALL_ROOT", installRoot)
			}
			var hostStateDir string
			if installRoot != "" {
				if sess, err := host.NewSession(host.Config{InstallRoot: installRoot}); err == nil {
					hostStateDir = sess.State().Dir
				}
			}
			res, err := suite.Run(cmd.Context(), cases.RunConfig{
				RunID:         runID,
				Mode:          mode,
				CandidateID:   candidateID,
				Selection:     selectIDs,
				ReportDir:     reportDir,
				HostStateDir:  hostStateDir,
				ConfigPath:    configPath,
				StopOnFailure: stopOnFailure,
			})
			if err != nil {
				return err
			}
			if reportDir != "" {
				if err := cases.WriteCaseRunJSON(filepath.Join(reportDir, "case-run.json"), res.CaseRun, reportDir); err != nil {
					return err
				}
				if err := cases.WriteServiceJourneyJSON(filepath.Join(reportDir, "service-journey.json"), res.Report, reportDir); err != nil {
					return err
				}
			}
			if !res.Passed {
				return diag.New("KB_RUNTIME_UNEXPECTED", fmt.Sprintf("Journey suite %q failed.", suiteName),
					diag.WithHint("Inspect the diagnostic bundle under <report-dir>/diag/."))
			}
			return result.Return(res.Report)
		},
	}
	cmd.Flags().StringVar(&suiteName, "suite", "smoke", "Suite name to execute")
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a declarative *.journey.yaml spec file to execute")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringSliceVar(&specVars, "var", nil, "Runtime variable override for --spec (key=value)")
	cmd.Flags().StringVar(&workspaceRoot, "workspace-root", "", "Workspace root directory for fs/git/logs primitives (defaults to a temporary directory cleaned up on exit)")
	cmd.Flags().StringVar(&baseURL, "base-url", "", "Optional base URL for relative http/mcp primitive requests")
	cmd.Flags().StringVar(&mode, "mode", "local", "Execution mode (local|secured)")
	cmd.Flags().StringVar(&runID, "run-id", "", "Explicit run identifier")
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Output directory for reports, evidence, and diag bundles")
	cmd.Flags().StringVar(&installRoot, "install-root", "", "Isolated platform installation root")
	cmd.Flags().StringVar(&candidateID, "candidate-id", "", "Verified candidate identifier")
	cmd.Flags().StringVar(&configPath, "config", "", "Path to platform config to redact into evidence")
	cmd.Flags().StringVar(&playwrightJSONPath, "playwright-json", "", "Convert an existing Playwright JSON report instead of running a Go suite")
	cmd.Flags().StringSliceVar(&selectIDs, "select", nil, "Optional case/step IDs to run")
	cmd.Flags().BoolVar(&stopOnFailure, "stop-on-failure", false, "Stop executing remaining steps after the first failure")
	return cmd
}

func newSnapshotCommand() *cobra.Command {
	snap := &cobra.Command{
		Use:   "snapshot",
		Short: "Create or restore deterministic platform snapshots",
	}
	snap.AddCommand(newSnapshotCreateCommand(), newSnapshotRestoreCommand())
	return snap
}

func newSnapshotCreateCommand() *cobra.Command {
	var (
		rootPath             string
		outPath              string
		manifestPath         string
		id                   string
		format               string
		fallbackToTarZst     bool
		requireCanonicalRoot bool
	)
	cmd := &cobra.Command{
		Use:   "create",
		Short: "Create a tar.zst archive or local CoW snapshot",
		RunE: func(cmd *cobra.Command, _ []string) error {
			opts := snapshot.Options{
				RequireCanonicalRoot: requireCanonicalRoot,
				ID:                   id,
				Format:               format,
				FallbackToTarZst:     fallbackToTarZst,
			}
			ctx := cmd.Context()
			if ctx == nil {
				ctx = context.Background()
			}
			var (
				m   snapshot.Manifest
				err error
			)
			switch strings.ToLower(format) {
			case snapshot.FormatTarZst, "":
				m, err = snapshot.CreateArchive(ctx, rootPath, outPath, manifestPath, opts)
			case snapshot.FormatCoW:
				m, err = snapshot.CreateCoW(ctx, rootPath, outPath, manifestPath, opts)
			default:
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported snapshot format %q.", format),
					diag.WithHint("Use --format tar.zst or --format cow."))
			}
			if err != nil {
				return err
			}
			return result.Return(m)
		},
	}
	cmd.Flags().StringVar(&rootPath, "root", "", "Source platform root directory")
	cmd.Flags().StringVar(&outPath, "out", "", "Destination archive path (.tar.zst) or CoW directory")
	cmd.Flags().StringVar(&manifestPath, "manifest", "", "Optional explicit manifest.json output path")
	cmd.Flags().StringVar(&id, "id", "", "Optional snapshot identifier")
	cmd.Flags().StringVar(&format, "format", snapshot.FormatTarZst, "Snapshot format (tar.zst|cow)")
	cmd.Flags().BoolVar(&fallbackToTarZst, "fallback-tar-zst", true, "Fall back to tar.zst when CoW is unsupported")
	cmd.Flags().BoolVar(&requireCanonicalRoot, "require-canonical-root", false, "Enforce fixed container root "+snapshot.CanonicalContainerRoot)
	_ = cmd.MarkFlagRequired("root")
	_ = cmd.MarkFlagRequired("out")
	return cmd
}

func newSnapshotRestoreCommand() *cobra.Command {
	var (
		srcPath              string
		manifestPath         string
		rootPath             string
		format               string
		expectedSHA          string
		requireCanonicalRoot bool
	)
	cmd := &cobra.Command{
		Use:   "restore",
		Short: "Verify manifest/sha256 and atomically restore a snapshot",
		RunE: func(cmd *cobra.Command, _ []string) error {
			opts := snapshot.Options{
				RequireCanonicalRoot:  requireCanonicalRoot,
				ExpectedArchiveSHA256: expectedSHA,
			}
			ctx := cmd.Context()
			if ctx == nil {
				ctx = context.Background()
			}
			resolvedFormat := strings.ToLower(format)
			if resolvedFormat == "" {
				if strings.HasSuffix(strings.ToLower(srcPath), ".tar.zst") {
					resolvedFormat = snapshot.FormatTarZst
				} else {
					resolvedFormat = snapshot.FormatCoW
				}
			}
			var (
				m   snapshot.Manifest
				err error
			)
			switch resolvedFormat {
			case snapshot.FormatTarZst:
				m, err = snapshot.RestoreArchive(ctx, srcPath, manifestPath, rootPath, opts)
			case snapshot.FormatCoW:
				m, err = snapshot.RestoreCoW(ctx, srcPath, manifestPath, rootPath, opts)
			default:
				return diag.New("KB_RUNTIME_INPUT_INVALID", fmt.Sprintf("Unsupported snapshot format %q.", resolvedFormat),
					diag.WithHint("Use --format tar.zst or --format cow."))
			}
			if err != nil {
				return err
			}
			return result.Return(m)
		},
	}
	cmd.Flags().StringVar(&srcPath, "src", "", "Source archive (.tar.zst) or CoW clone directory")
	cmd.Flags().StringVar(&manifestPath, "manifest", "", "Optional explicit manifest.json path")
	cmd.Flags().StringVar(&rootPath, "root", "", "Destination platform root directory")
	cmd.Flags().StringVar(&format, "format", "", "Snapshot format override (tar.zst|cow)")
	cmd.Flags().StringVar(&expectedSHA, "expected-sha256", "", "Optional expected tar.zst sha256 digest")
	cmd.Flags().BoolVar(&requireCanonicalRoot, "require-canonical-root", false, "Enforce fixed container root "+snapshot.CanonicalContainerRoot)
	_ = cmd.MarkFlagRequired("src")
	_ = cmd.MarkFlagRequired("root")
	return cmd
}

func newListCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List registered Journey suites and claimed step IDs",
		RunE: func(_ *cobra.Command, _ []string) error {
			type stepSummary struct {
				Name     string   `json:"name"`
				ClaimIDs []string `json:"claimIds"`
				Requires []string `json:"requires,omitempty"`
				Provides []string `json:"provides,omitempty"`
			}
			type suiteSummary struct {
				Name  string        `json:"name"`
				Steps []stepSummary `json:"steps"`
			}
			var out []suiteSummary
			for _, suite := range builtinSuites() {
				ss := suiteSummary{Name: suite.Name}
				for _, st := range suite.Steps() {
					ss.Steps = append(ss.Steps, stepSummary{
						Name:     st.Name,
						ClaimIDs: st.ClaimIDs,
						Requires: st.Requires,
						Provides: st.Provides,
					})
				}
				out = append(out, ss)
			}
			return result.Return(out)
		},
	}
}

func newValidateCommand() *cobra.Command {
	var (
		specPath         string
		stepsDir         string
		caseRunPath      string
		reportDir        string
		provenanceRoot   string
		expectedCommit   string
		expectedTree     string
		expectedIndexSHA string
		expectedDigest   string
		expectedInvSHA   string
		requireLoopback  bool
		expectedOrigin   string
	)
	cmd := &cobra.Command{
		Use:   "validate",
		Short: "Validate a declarative Journey spec, kb.qa-case-run/v3 report, or candidate provenance manifest",
		RunE: func(_ *cobra.Command, _ []string) error {
			if specPath == "" && caseRunPath == "" && provenanceRoot == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --spec, --case-run, or --provenance-root.",
					diag.WithHint("Pass --spec <file|dir>, --case-run <file.json>, or --provenance-root <workspace>."))
			}
			if specPath != "" {
				summaries, err := spec.ValidatePath(specPath, stepsDir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey spec validation failed.")
				}
				return result.Return(map[string]any{
					"count": len(summaries),
					"specs": summaries,
				})
			}
			if caseRunPath != "" {
				raw, err := os.ReadFile(caseRunPath)
				if err != nil {
					return err
				}
				dir := reportDir
				if dir == "" {
					dir = filepath.Dir(caseRunPath)
				}
				validated, err := cases.ValidateCaseRunRawJSON(raw, dir)
				if err != nil {
					return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Case run validation failed.")
				}
				return result.Return(validated)
			}
			manifest, err := registry.VerifyManifest(provenanceRoot, registry.VerifyOptions{
				ExpectedCommit:             expectedCommit,
				ExpectedTree:               expectedTree,
				ExpectedReleaseIndexSHA256: expectedIndexSHA,
				ExpectedReleaseDigest:      expectedDigest,
				ExpectedInventorySHA256:    expectedInvSHA,
				RequireLoopbackDerivation:  requireLoopback,
				ExpectedLoopbackOrigin:     expectedOrigin,
			})
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Candidate provenance validation failed.")
			}
			return result.Return(manifest)
		},
	}
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a *.journey.yaml file, *.step.yaml file, or directory to validate")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringVar(&caseRunPath, "case-run", "", "Path to a kb.qa-case-run/v3 JSON file")
	cmd.Flags().StringVar(&reportDir, "report-dir", "", "Base directory for resolving evidence refs (defaults to case-run parent)")
	cmd.Flags().StringVar(&provenanceRoot, "provenance-root", "", "Workspace root containing candidate-provenance.json")
	cmd.Flags().StringVar(&expectedCommit, "expected-commit", "", "Expected lowercase 40-hex source commit")
	cmd.Flags().StringVar(&expectedTree, "expected-tree", "", "Expected lowercase 40-hex source tree")
	cmd.Flags().StringVar(&expectedIndexSHA, "expected-index-sha256", "", "Expected releaseIndexSha256")
	cmd.Flags().StringVar(&expectedDigest, "expected-release-digest", "", "Expected releaseDigest")
	cmd.Flags().StringVar(&expectedInvSHA, "expected-inventory-sha256", "", "Expected inventorySha256")
	cmd.Flags().BoolVar(&requireLoopback, "require-loopback-derivation", false, "Require valid macOS loopbackDerivation")
	cmd.Flags().StringVar(&expectedOrigin, "expected-loopback-origin", "", "Expected loopback origin URL")
	return cmd
}

func newAuditCommand() *cobra.Command {
	var (
		specPath         string
		stepsDir         string
		scenariosDir     string
		legacyJourneyDir string
		failOnStale      bool
		failOnUnused     bool
	)
	cmd := &cobra.Command{
		Use:   "audit",
		Short: "Audit bidirectional coverage between product cases, declarative YAML Journey specs, composite steps, and legacy Python tests",
		RunE: func(_ *cobra.Command, _ []string) error {
			if strings.TrimSpace(specPath) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --spec.",
					diag.WithHint("Pass --spec <file|dir> pointing to *.journey.yaml specs."))
			}
			if strings.TrimSpace(scenariosDir) == "" {
				return diag.New("KB_RUNTIME_INPUT_INVALID", "Specify --scenarios-dir.",
					diag.WithHint("Pass --scenarios-dir <dir> pointing to docs/qa/scenarios."))
			}
			report, err := spec.Audit(spec.AuditOptions{
				SpecPath:         specPath,
				StepsDir:         stepsDir,
				ScenariosDir:     scenariosDir,
				LegacyJourneyDir: legacyJourneyDir,
			})
			if err != nil {
				return diag.Wrap(err, "KB_RUNTIME_INPUT_INVALID", "Journey audit failed.")
			}

			if failOnStale && len(report.Reverse.StaleClaims) > 0 {
				var samples []string
				for i, c := range report.Reverse.StaleClaims {
					if i >= 5 {
						break
					}
					samples = append(samples, fmt.Sprintf("%s (%s in %s)", c.ClaimID, c.Reason, c.File))
				}
				return diag.New(
					"KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Audit found %d stale claim(s): %s.", len(report.Reverse.StaleClaims), strings.Join(samples, ", ")),
					diag.WithHint("Update or remove YAML claims referencing unknown, deprecated, or retired case/step IDs."),
				)
			}
			if failOnUnused && len(report.Reverse.UnusedSteps) > 0 {
				var samples []string
				for i, u := range report.Reverse.UnusedSteps {
					if i >= 5 {
						break
					}
					samples = append(samples, u.File)
				}
				return diag.New(
					"KB_RUNTIME_INPUT_INVALID",
					fmt.Sprintf("Audit found %d unused composite step(s): %s.", len(report.Reverse.UnusedSteps), strings.Join(samples, ", ")),
					diag.WithHint("Reference each composite step with `uses: steps/<name>` or remove dead *.step.yaml files."),
				)
			}

			return result.Return(report)
		},
	}
	cmd.Flags().StringVar(&specPath, "spec", "", "Path to a *.journey.yaml file or directory of specs")
	cmd.Flags().StringVar(&stepsDir, "steps-dir", "", "Directory containing reusable composite *.step.yaml files")
	cmd.Flags().StringVar(&scenariosDir, "scenarios-dir", "", "Directory containing product-case markdown files (e.g. docs/qa/scenarios)")
	cmd.Flags().StringVar(&legacyJourneyDir, "legacy-journey-dir", "", "Optional legacy Python journey directory to track Python -> YAML migration")
	cmd.Flags().BoolVar(&failOnStale, "fail-on-stale", false, "Exit non-zero if any YAML claim references an unknown, deprecated, or retired case/step")
	cmd.Flags().BoolVar(&failOnUnused, "fail-on-unused-steps", false, "Exit non-zero if any composite *.step.yaml file is not referenced by any `uses:`")
	return cmd
}
