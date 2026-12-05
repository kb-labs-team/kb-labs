package cmd

import (
	"encoding/json"
	"fmt"
	"os"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/engine"
	"github.com/kb-labs/devkit/internal/workspace"
	"github.com/spf13/cobra"
)

var affectedCmd = &cobra.Command{
	Use:   "affected",
	Short: "List packages affected by the configured diff",
	Long:  "Resolves the workspace dependency graph without running any task.\nThis is intended for fast CI discovery; use `run --affected` to execute checks.",
	RunE: func(cmd *cobra.Command, args []string) error {
		ws, cfg, err := loadWorkspace()
		if err != nil {
			return err
		}

		var selection engine.AffectedSelection
		if affectedChangedFilesPath != "" {
			data, readErr := os.ReadFile(affectedChangedFilesPath)
			if readErr != nil {
				return fmt.Errorf("read changed-file manifest %s: %w", affectedChangedFilesPath, readErr)
			}
			var files []string
			if unmarshalErr := json.Unmarshal(data, &files); unmarshalErr != nil {
				return fmt.Errorf("parse changed-file manifest %s: %w", affectedChangedFilesPath, unmarshalErr)
			}
			selection, err = engine.AffectedPackagesFromFiles(ws, files, cfg.Affected.FullInputs)
		} else {
			selection, err = engine.AffectedPackages(ws, cfg)
		}
		if err != nil {
			return fmt.Errorf("affected: %w", err)
		}

		if jsonMode {
			return JSONOut(affectedSelectionJSON(ws, cfg, selection))
		}

		if len(selection.Packages) == 0 {
			newOutput().OK("No affected packages")
			return nil
		}
		for _, pkg := range selection.Packages {
			clikitcommand.Println(pkg.Name)
		}
		_, skippedBuildTasks := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, "build")
		_, skippedTestTasks := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, "test")
		skippedManualTasks := append(skippedBuildTasks, skippedTestTasks...)
		for _, skipped := range skippedManualTasks {
			clikitcommand.Printf("skipped manual-only task: %s:%s (%s)\n", skipped.Package, skipped.Task, skipped.Reason)
		}
		return nil
	},
}

func affectedSelectionJSON(ws *workspace.Workspace, cfg *config.DevkitConfig, selection engine.AffectedSelection) map[string]any {
	packages := make([]string, 0, len(selection.Packages))
	packageMetadata := make([]map[string]any, 0, len(selection.Packages))
	internalToolPackages := make([]string, 0)
	buildPackages, _ := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, "build")
	testPackages, _ := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, "test")
	testCliPackages, _ := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, "test:cli")
	var skippedManualTasks []skippedManualTask
	automaticTestPackages := make(map[string]bool, len(testPackages))
	for _, name := range testPackages {
		automaticTestPackages[name] = true
	}
	for _, pkg := range selection.Packages {
		packages = append(packages, pkg.Name)
		packageMetadata = append(packageMetadata, map[string]any{
			"name": pkg.Name, "path": pkg.RelPath, "category": pkg.Category, "releaseLane": pkg.ReleaseLane,
		})
		if pkg.ReleaseLane == "internal-tool" && automaticTestPackages[pkg.Name] {
			internalToolPackages = append(internalToolPackages, pkg.Name)
		}
	}
	taskPackages := make(map[string][]string, 5)
	taskDependencies := make(map[string]map[string][]string, 5)
	for _, taskName := range []string{"build", "lint", "type-check", "test", "test:cli"} {
		taskPackages[taskName] = []string{}
		taskDependencies[taskName] = make(map[string][]string)
		selected, skipped := packageNamesWithTaskPolicy(ws, cfg, selection.Packages, taskName)
		taskPackages[taskName] = selected
		skippedManualTasks = append(skippedManualTasks, skipped...)
		scopedPackages := make(map[string]bool, len(selected)+len(skipped))
		for _, name := range selected {
			scopedPackages[name] = true
		}
		for _, item := range skipped {
			scopedPackages[item.Package] = true
		}
		for _, pkg := range selection.Packages {
			if !scopedPackages[pkg.Name] {
				continue
			}
			def := engine.ResolvePackageTaskDef(ws, cfg, taskName, pkg)
			if def == nil {
				continue
			}
			taskDependencies[taskName][pkg.Name] = append([]string{}, def.Deps...)
		}
	}
	return map[string]any{
		"packages": packages, "buildPackages": buildPackages, "testPackages": testPackages,
		"testCliPackages": testCliPackages, "skippedManualTasks": skippedManualTasks,
		"internalToolPackages": internalToolPackages, "selectionReason": selection.Reason,
		"packageMetadata": packageMetadata, "taskPackages": taskPackages, "taskDependencies": taskDependencies,
		"ciZones": cfg.CIZones,
	}
}

func packageNamesWithTask(ws *workspace.Workspace, cfg *config.DevkitConfig, packages []workspace.Package, taskName string) []string {
	selected := make([]string, 0, len(packages))
	for _, pkg := range packages {
		if engine.ResolvePackageTaskDef(ws, cfg, taskName, pkg) != nil {
			selected = append(selected, pkg.Name)
		}
	}
	return selected
}

type skippedManualTask struct {
	Package string `json:"package"`
	Task    string `json:"task"`
	Reason  string `json:"reason"`
}

func packageNamesWithTaskPolicy(ws *workspace.Workspace, cfg *config.DevkitConfig, packages []workspace.Package, taskName string) ([]string, []skippedManualTask) {
	selected := make([]string, 0, len(packages))
	var skipped []skippedManualTask
	for _, pkg := range packages {
		def := engine.ResolvePackageTaskDef(ws, cfg, taskName, pkg)
		if def == nil {
			continue
		}
		if def.ManualOnly {
			skipped = append(skipped, skippedManualTask{Package: pkg.Name, Task: taskName, Reason: "manual-only; run explicitly with --packages"})
			continue
		}
		selected = append(selected, pkg.Name)
	}
	return selected, skipped
}

func init() {
	affectedCmd.Flags().StringVar(&affectedChangedFilesPath, "changed-files-file", "", "read changed paths from a JSON array file")
	rootCmd.AddCommand(affectedCmd)
}

var affectedChangedFilesPath string
