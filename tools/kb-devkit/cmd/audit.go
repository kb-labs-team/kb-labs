package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/devkit/internal/audit"
)

var (
	auditFormat         string
	auditStrict         bool
	auditBaseline       string
	auditNoBaseline     bool
	auditUpdateBaseline bool
	auditPruneBaseline  bool
	auditOnly           []string
	auditExclude        []string
)

var auditCmd = &cobra.Command{
	Use:   "audit",
	Short: "Audit workspace governance, dead checks, uncovered surfaces, zone drift, and CI semantics",
	Long: `Runs read-only governance detectors against devkit.yaml, workspace packages,
e2e/*/ci.zone.json, and .github/workflows/*.yml.

By default, auto-loads .kb/devkit-audit-baseline.json if present in the workspace root.
Use --no-baseline to view raw unbaselined findings.
Use --prune-baseline to shrink stale entries without accepting new debt.
Use --update-baseline to explicitly freeze current findings into the baseline file.

Detectors:
  dead-checks        phantom YAML keys, zero-match checks/variants, missing script targets
  uncovered-surface  uncategorized packages, missing ci.zone.json, sleeping test/lint/type-check
  zone-drift         stale ciZones / ci.zone.json paths, stub-only dirs, category drift
  ci-semantics       broken local workflow refs, setup-go cache issues, stale affected fields`,
	SilenceUsage: true,
	RunE: func(_ *cobra.Command, _ []string) error {
		switch auditFormat {
		case "table", "md", "html":
		default:
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				fmt.Sprintf("Unsupported --format %q (expected table, md, or html).", auditFormat),
				diag.WithHint("Pass --format table, --format md, or --format html."))
		}

		if auditUpdateBaseline && auditPruneBaseline {
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				"Choose either --update-baseline or --prune-baseline, not both.",
				diag.WithHint("Use --prune-baseline to remove fixed entries, or --update-baseline to freeze current findings."))
		}

		if auditNoBaseline && auditPruneBaseline {
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				"--no-baseline cannot be combined with --prune-baseline.",
				diag.WithHint("Remove --no-baseline to prune the baseline file."))
		}

		if _, err := audit.ResolveDetectors(auditOnly, auditExclude); err != nil {
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				err.Error(),
				diag.WithHint("Valid detectors: "+strings.Join(audit.AllDetectors, ", ")))
		}

		ws, cfg, err := loadWorkspace()
		if err != nil {
			return err
		}

		baselinePath := strings.TrimSpace(auditBaseline)
		switch {
		case auditUpdateBaseline, auditPruneBaseline:
			if baselinePath == "" {
				baselinePath = audit.DefaultBaselinePath
			}
		case auditNoBaseline:
			baselinePath = ""
		case baselinePath == "":
			defaultFull := filepath.Join(ws.Root, filepath.FromSlash(audit.DefaultBaselinePath))
			if info, statErr := os.Stat(defaultFull); statErr == nil && !info.IsDir() {
				baselinePath = audit.DefaultBaselinePath
			}
		}

		report, err := audit.Run(audit.Options{
			Root:           ws.Root,
			ConfigPath:     configPath,
			Config:         cfg,
			Workspace:      ws,
			Strict:         auditStrict,
			BaselinePath:   baselinePath,
			UpdateBaseline: auditUpdateBaseline,
			PruneBaseline:  auditPruneBaseline,
			Only:           auditOnly,
			Exclude:        auditExclude,
		})
		if err != nil {
			return diag.New("KB_RUNTIME_INPUT_INVALID",
				err.Error(),
				diag.WithHint("Verify the baseline path and detector flags, then rerun `kb-devkit audit`."))
		}

		if jsonMode {
			if !report.OK {
				return diag.New("KB_DEVKIT_AUDIT_FAILED",
					"Workspace governance audit found active issues.",
					diag.WithHint("Review the audit findings, fix them or update the baseline only for pre-existing debt, then rerun `kb-devkit audit`."),
					diag.WithData(report))
			}
			return JSONOut(report)
		}

		rendered, err := audit.Render(report, auditFormat)
		if err != nil {
			return diag.New("KB_RUNTIME_INPUT_INVALID", err.Error())
		}
		clikitcommand.Printf("%s", rendered)
		if !report.OK {
			return diag.New("KB_DEVKIT_AUDIT_FAILED",
				"Workspace governance audit found active issues.",
				diag.WithHint("Review the audit findings, fix them or update the baseline only for pre-existing debt, then rerun `kb-devkit audit`."))
		}
		return nil
	},
}

func init() {
	auditCmd.Flags().StringVar(&auditFormat, "format", "table", "output format: table|md|html")
	auditCmd.Flags().BoolVar(&auditStrict, "strict", false, "treat active warnings as audit failures")
	auditCmd.Flags().StringVar(&auditBaseline, "baseline", "", "path to JSON baseline file (defaults to .kb/devkit-audit-baseline.json if present)")
	auditCmd.Flags().BoolVar(&auditNoBaseline, "no-baseline", false, "ignore default baseline and report raw findings")
	auditCmd.Flags().BoolVar(&auditUpdateBaseline, "update-baseline", false, "freeze current findings into the baseline file")
	auditCmd.Flags().BoolVar(&auditPruneBaseline, "prune-baseline", false, "shrink-only: remove stale entries from baseline without adding new findings")
	auditCmd.Flags().StringSliceVar(&auditOnly, "only", nil, "run only specific detectors (comma-separated)")
	auditCmd.Flags().StringSliceVar(&auditExclude, "exclude", nil, "skip specific detectors (comma-separated)")
	rootCmd.AddCommand(auditCmd)
}
