package cmd

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/devkit/internal/checks"
	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/engine"
	"github.com/kb-labs/devkit/internal/workspace"
	"github.com/spf13/cobra"
)

var (
	depsCircular bool
	depsWhy      string
)

type depsJSONResult struct {
	OK            bool                      `json:"ok"`
	WorkspaceRoot string                    `json:"workspaceRoot"`
	Categories    []string                  `json:"categories"`
	Packages      []depsPackageJSON         `json:"packages"`
	Edges         []depsEdgeJSON            `json:"edges"`
	Circles       map[string][]checks.Issue `json:"circles"`
}

type depsPackageJSON struct {
	Name          string                `json:"name"`
	Dir           string                `json:"dir"`
	RelPath       string                `json:"relPath"`
	Category      string                `json:"category"`
	Preset        string                `json:"preset"`
	Language      string                `json:"language"`
	InternalDeps  []string              `json:"internalDeps"`
	BoundaryRules depsBoundaryRulesJSON `json:"boundaryRules"`
}

type depsBoundaryRulesJSON struct {
	AllowedDeps      []string `json:"allowedDeps"`
	ForbiddenDeps    []string `json:"forbiddenDeps"`
	AllowedImports   []string `json:"allowedImports"`
	ForbiddenImports []string `json:"forbiddenImports"`
	IsolatePeers     bool     `json:"isolatePeers"`
}

type depsEdgeJSON struct {
	From string `json:"from"`
	To   string `json:"to"`
}

var depsCmd = &cobra.Command{
	Use:   "deps",
	Short: "Analyze workspace dependencies",
	Long: `Analyzes dependencies across the workspace.

--circular  detect circular dependencies using Tarjan SCC
--why       explain why package X is in the dependency graph`,
	RunE: func(cmd *cobra.Command, args []string) error {
		ws, cfg, err := loadWorkspace()
		if err != nil {
			return err
		}

		if jsonMode {
			payload := buildDepsJSONResult(ws, cfg)
			if depsCircular && len(payload.Circles) > 0 {
				return diag.New("KB_DEVKIT_STANDARDS_VIOLATIONS", "Workspace circular dependencies were found.",
					diag.WithHint("Break the reported circular dependencies, then rerun `kb-devkit deps --circular`."),
					diag.WithData(payload))
			}
			return JSONOut(payload)
		}

		if depsCircular {
			result := checks.DetectCircular(ws.Packages)

			o := newOutput()
			if len(result) == 0 {
				o.OK("No circular dependencies detected")
				return nil
			}

			o.Err(fmt.Sprintf("%d package(s) involved in circular dependencies:", len(result)))
			for pkgDir, issues := range result {
				name := pkgDir
				for _, p := range ws.Packages {
					if p.Dir == pkgDir {
						name = p.Name
						break
					}
				}
				clikitcommand.Printf("\n  %s %s\n", o.StatusIcon("error"), o.label.Render(name))
				for _, issue := range issues {
					clikitcommand.Printf("     %s\n", o.dim.Render("↳ "+issue.Message))
				}
			}
			clikitcommand.Println()
			return nil
		}

		// Default: show dependency summary.
		o := newOutput()
		o.Info(fmt.Sprintf("Workspace: %d packages discovered", len(ws.Packages)))
		clikitcommand.Println()
		o.Info("Use --circular to detect circular dependencies")
		o.Info("Use --why @scope/package to trace dependency chains")

		return nil
	},
}

func buildDepsJSONResult(ws *workspace.Workspace, cfg *config.DevkitConfig) depsJSONResult {
	categories := make([]string, 0)
	seenCategories := make(map[string]bool)
	if cfg != nil {
		for _, nc := range cfg.Workspace.Categories {
			if nc.Name != "" && !seenCategories[nc.Name] {
				seenCategories[nc.Name] = true
				categories = append(categories, nc.Name)
			}
		}
	}

	sortedPkgs := append([]workspace.Package(nil), ws.Packages...)
	sort.Slice(sortedPkgs, func(i, j int) bool {
		if sortedPkgs[i].Name == sortedPkgs[j].Name {
			return sortedPkgs[i].RelPath < sortedPkgs[j].RelPath
		}
		return sortedPkgs[i].Name < sortedPkgs[j].Name
	})

	pkgByName := make(map[string]workspace.Package, len(sortedPkgs))
	dirToName := make(map[string]string, len(sortedPkgs))
	for _, p := range sortedPkgs {
		if p.Name != "" {
			pkgByName[p.Name] = p
		}
		dirToName[p.Dir] = p.Name
		if p.Category != "" && !seenCategories[p.Category] {
			seenCategories[p.Category] = true
			categories = append(categories, p.Category)
		}
	}

	depReader, depReaderErr := engine.NewWorkspaceDependencyReader(pkgByName)

	packagesJSON := make([]depsPackageJSON, 0, len(sortedPkgs))
	edgesJSON := make([]depsEdgeJSON, 0)

	for _, p := range sortedPkgs {
		rel := p.RelPath
		if rel == "" {
			if computed, err := filepath.Rel(ws.Root, p.Dir); err == nil {
				rel = computed
			}
		}
		rel = filepath.ToSlash(rel)

		var rawDeps []string
		if depReaderErr == nil && depReader != nil {
			if resolved, err := depReader.WorkspaceDeps(p.Dir); err == nil {
				rawDeps = resolved
			} else {
				rawDeps = fallbackPackageJSONInternalDeps(p.Dir, pkgByName)
			}
		} else {
			rawDeps = fallbackPackageJSONInternalDeps(p.Dir, pkgByName)
		}

		internalDeps := make([]string, 0, len(rawDeps))
		seenDep := make(map[string]bool, len(rawDeps))
		for _, dep := range rawDeps {
			if dep == "" || dep == p.Name || seenDep[dep] {
				continue
			}
			seenDep[dep] = true
			internalDeps = append(internalDeps, dep)
		}
		sort.Strings(internalDeps)

		for _, dep := range internalDeps {
			edgesJSON = append(edgesJSON, depsEdgeJSON{From: p.Name, To: dep})
		}

		boundary := depsBoundaryRulesJSON{
			AllowedDeps:      []string{},
			ForbiddenDeps:    []string{},
			AllowedImports:   []string{},
			ForbiddenImports: []string{},
		}
		if cfg != nil && p.Preset != "" {
			if preset, err := config.ResolvePreset(p.Preset, cfg); err == nil {
				boundary.AllowedDeps = mergeUniqueStrings(preset.Deps.AllowedDeps, preset.Deps.AllowedKbDeps)
				boundary.ForbiddenDeps = mergeUniqueStrings(preset.Deps.ForbiddenDeps, preset.Deps.ForbiddenKbDeps)
				boundary.AllowedImports = mergeUniqueStrings(preset.Deps.AllowedImports, preset.Deps.AllowedKbImports)
				boundary.ForbiddenImports = mergeUniqueStrings(preset.Deps.ForbiddenImports, preset.Deps.ForbiddenKbImports)
				boundary.IsolatePeers = preset.Deps.IsolatePeers
			}
		}

		packagesJSON = append(packagesJSON, depsPackageJSON{
			Name:          p.Name,
			Dir:           p.Dir,
			RelPath:       rel,
			Category:      p.Category,
			Preset:        p.Preset,
			Language:      p.Language,
			InternalDeps:  internalDeps,
			BoundaryRules: boundary,
		})
	}

	sort.Slice(edgesJSON, func(i, j int) bool {
		if edgesJSON[i].From == edgesJSON[j].From {
			return edgesJSON[i].To < edgesJSON[j].To
		}
		return edgesJSON[i].From < edgesJSON[j].From
	})

	rawCircles := checks.DetectCircular(ws.Packages)
	circles := make(map[string][]checks.Issue, len(rawCircles))
	for dir, issues := range rawCircles {
		key := dirToName[dir]
		if key == "" {
			key = dir
		}
		circles[key] = issues
	}

	return depsJSONResult{
		OK:            len(circles) == 0,
		WorkspaceRoot: ws.Root,
		Categories:    categories,
		Packages:      packagesJSON,
		Edges:         edgesJSON,
		Circles:       circles,
	}
}

func fallbackPackageJSONInternalDeps(dir string, pkgByName map[string]workspace.Package) []string {
	data, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		return nil
	}
	var raw struct {
		Dependencies         map[string]string `json:"dependencies"`
		OptionalDependencies map[string]string `json:"optionalDependencies"`
		DevDependencies      map[string]string `json:"devDependencies"`
		PeerDependencies     map[string]string `json:"peerDependencies"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil
	}
	seen := make(map[string]bool)
	var out []string
	for _, section := range []map[string]string{raw.Dependencies, raw.OptionalDependencies, raw.DevDependencies, raw.PeerDependencies} {
		for name := range section {
			if _, ok := pkgByName[name]; ok && !seen[name] {
				seen[name] = true
				out = append(out, name)
			}
		}
	}
	return out
}

func mergeUniqueStrings(primary, secondary []string) []string {
	out := make([]string, 0, len(primary)+len(secondary))
	seen := make(map[string]bool, len(primary)+len(secondary))
	for _, item := range primary {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	for _, item := range secondary {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	return out
}

func init() {
	depsCmd.Flags().BoolVar(&depsCircular, "circular", false, "detect circular dependencies")
	depsCmd.Flags().StringVar(&depsWhy, "why", "", "explain why a package is in the graph")
	rootCmd.AddCommand(depsCmd)
}
