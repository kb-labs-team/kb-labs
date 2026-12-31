package audit

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

var skippedWalkDirs = map[string]bool{
	"node_modules": true,
	"dist":         true,
	".git":         true,
	"coverage":     true,
	".next":        true,
	".turbo":       true,
	".worktrees":   true,
	".kb":          true,
	"fixtures":     true,
	"testdata":     true,
	"templates":    true,
	"out":          true,
	"build":        true,
	"target":       true,
}

var candidateWorkspaceRoots = []string{
	"core", "sdk", "shared", "cli", "adapters", "plugins",
	"services", "studio", "sites", "tools", "e2e", "infra",
}

func runUncoveredSurfaceDetector(ctx *auditContext) ([]Finding, error) {
	findings := make([]Finding, 0)
	if ctx.ws == nil || ctx.cfg == nil {
		return findings, nil
	}

	knownByRel := make(map[string]workspace.Package, len(ctx.ws.Packages))
	for _, pkg := range ctx.ws.Packages {
		rel := filepath.ToSlash(filepath.Clean(pkg.RelPath))
		knownByRel[rel] = pkg
	}

	// 1. Uncategorized workspace directories with package.json or go.mod.
	uncovered := make(map[string]bool)
	if all, err := workspace.DiscoverAll(ctx.root, ctx.cfg); err == nil {
		for _, pkg := range all {
			rel := filepath.ToSlash(filepath.Clean(pkg.RelPath))
			if known, ok := knownByRel[rel]; !ok || known.Category == "" {
				uncovered[rel] = true
			}
		}
	}

	maxDepth := ctx.cfg.Workspace.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 3
	}
	for _, rootName := range candidateWorkspaceRoots {
		rootDir := filepath.Join(ctx.root, rootName)
		if info, err := os.Stat(rootDir); err != nil || !info.IsDir() {
			continue
		}
		walkErr := filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if !d.IsDir() {
				return nil
			}
			rel, relErr := filepath.Rel(ctx.root, path)
			if relErr != nil {
				return nil
			}
			relSlash := filepath.ToSlash(rel)
			name := d.Name()
			if skippedWalkDirs[name] || matchesAnyExclude(relSlash, ctx.cfg.Workspace.Exclude) {
				return filepath.SkipDir
			}
			depth := strings.Count(relSlash, "/") + 1
			if depth > maxDepth+1 {
				return filepath.SkipDir
			}
			if hasManifest(path) {
				if _, ok := knownByRel[relSlash]; !ok {
					// Avoid flagging nested sub-packages inside excluded trees or testbeds.
					if !isNestedUnderKnownUncovered(relSlash, uncovered) {
						uncovered[relSlash] = true
					}
				}
			}
			return nil
		})
		if walkErr != nil {
			return nil, walkErr
		}
	}

	uncoveredList := make([]string, 0, len(uncovered))
	for rel := range uncovered {
		uncoveredList = append(uncoveredList, rel)
	}
	sort.Strings(uncoveredList)
	for _, rel := range uncoveredList {
		manifestFile := rel + "/package.json"
		if _, err := os.Stat(filepath.Join(ctx.root, filepath.FromSlash(manifestFile))); err != nil {
			manifestFile = rel + "/go.mod"
		}
		findings = append(findings, newFinding(
			DetectorUncoveredSurface,
			"AUDIT_UNCOVERED_PACKAGE_DIR",
			SeverityWarning,
			rel,
			manifestFile,
			0,
			fmt.Sprintf("Workspace directory %q contains a manifest but is not matched by devkit.yaml workspace.categories or workspace.exclude.", rel),
			fmt.Sprintf("Add %q to a category in devkit.yaml or explicitly exclude it in workspace.exclude.", rel),
		))
	}

	// 2. E2E suites missing ci.zone.json.
	for _, pkg := range ctx.ws.Packages {
		if pkg.Category != "e2e-suite" && pkg.Category != "plugin-e2e-suite" && pkg.Category != "e2e-platform" {
			continue
		}
		zonePath := filepath.Join(pkg.Dir, "ci.zone.json")
		if _, err := os.Stat(zonePath); err != nil {
			rel := filepath.ToSlash(pkg.RelPath)
			findings = append(findings, newFinding(
				DetectorUncoveredSurface,
				"AUDIT_E2E_MISSING_ZONE_FILE",
				SeverityWarning,
				rel,
				rel+"/ci.zone.json",
				0,
				fmt.Sprintf("E2E suite %q (%s) is missing ci.zone.json.", pkg.Name, rel),
				fmt.Sprintf("Add %s/ci.zone.json with watch paths and suite identity.", rel),
			))
		}
	}

	// 3. Sleeping tests, lint, and type-check scripts on discovered JS/TS packages.
	testTask := ctx.cfg.Tasks["test"]
	lintTask := ctx.cfg.Tasks["lint"]
	typeCheckTask := ctx.cfg.Tasks["type-check"]

	for _, pkg := range ctx.ws.Packages {
		if pkg.Language != "typescript" && pkg.Language != "javascript" {
			continue
		}
		if ctx.ws.IsAggregatePackage(pkg.Name) {
			continue
		}
		rel := filepath.ToSlash(pkg.RelPath)
		scripts := readPackageScripts(pkg.Dir)

		if !hasActiveTaskVariant(testTask, pkg) {
			skipPlaywrightSpecs := pkg.Category == "e2e-suite" || pkg.Category == "plugin-e2e-suite"
			if hasRealTestFiles(pkg.Dir, skipPlaywrightSpecs) {
				findings = append(findings, newFinding(
					DetectorUncoveredSurface,
					"AUDIT_SLEEPING_TEST_SUITE",
					SeverityWarning,
					pkg.Name,
					rel+"/package.json",
					0,
					fmt.Sprintf("Package %q (%s) contains test files but category %q has no automatic tasks.test variant.", pkg.Name, rel, pkg.Category),
					fmt.Sprintf("Add category %q to tasks.test in devkit.yaml or document why it is excluded.", pkg.Category),
				))
			}
		}

		if !hasActiveTaskVariant(lintTask, pkg) && strings.TrimSpace(scripts["lint"]) != "" {
			findings = append(findings, newFinding(
				DetectorUncoveredSurface,
				"AUDIT_SLEEPING_LINT_SCRIPT",
				SeverityWarning,
				pkg.Name,
				rel+"/package.json",
				0,
				fmt.Sprintf("Package %q (%s) defines a lint script but category %q has no automatic tasks.lint variant.", pkg.Name, rel, pkg.Category),
				fmt.Sprintf("Add category %q to tasks.lint in devkit.yaml once lint is green.", pkg.Category),
			))
		}

		if !hasActiveTaskVariant(typeCheckTask, pkg) && strings.TrimSpace(scripts["type-check"]) != "" {
			findings = append(findings, newFinding(
				DetectorUncoveredSurface,
				"AUDIT_SLEEPING_TYPECHECK_SCRIPT",
				SeverityWarning,
				pkg.Name,
				rel+"/package.json",
				0,
				fmt.Sprintf("Package %q (%s) defines a type-check script but category %q has no automatic tasks.type-check variant.", pkg.Name, rel, pkg.Category),
				fmt.Sprintf("Add category %q to tasks.type-check in devkit.yaml once type-check is green.", pkg.Category),
			))
		}
	}

	return findings, nil
}

func hasActiveTaskVariant(tc config.TaskConfig, pkg workspace.Package) bool {
	if len(tc) == 0 {
		return false
	}
	v := tc.ResolvePackageVariant(pkg.Category, pkg.Name)
	return v != nil && !v.ManualOnly
}

func hasManifest(dir string) bool {
	if _, err := os.Stat(filepath.Join(dir, "package.json")); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
		return true
	}
	return false
}

func isNestedUnderKnownUncovered(rel string, uncovered map[string]bool) bool {
	cur := rel
	for {
		parent := filepath.ToSlash(filepath.Dir(cur))
		if parent == "." || parent == cur {
			return false
		}
		if uncovered[parent] {
			return true
		}
		cur = parent
	}
}

func matchesAnyExclude(rel string, excludes []string) bool {
	rel = filepath.ToSlash(rel)
	for _, pat := range excludes {
		p := filepath.ToSlash(strings.TrimSuffix(pat, "/"))
		if p == "" {
			continue
		}
		if rel == p || strings.HasPrefix(rel, p+"/") {
			return true
		}
		if ok, err := filepath.Match(p, rel); err == nil && ok {
			return true
		}
		if strings.HasSuffix(p, "/*") {
			prefix := strings.TrimSuffix(p, "/*")
			if strings.HasPrefix(rel, prefix+"/") {
				rest := strings.TrimPrefix(rel, prefix+"/")
				if !strings.Contains(rest, "/") {
					return true
				}
			}
		}
		if strings.HasSuffix(p, "/**") {
			prefix := strings.TrimSuffix(p, "/**")
			if rel == prefix || strings.HasPrefix(rel, prefix+"/") {
				return true
			}
		}
	}
	return false
}

func hasRealTestFiles(pkgDir string, skipPlaywrightSpecs bool) bool {
	found := false
	_ = filepath.WalkDir(pkgDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || found {
			return filepath.SkipDir
		}
		name := d.Name()
		if d.IsDir() {
			if skippedWalkDirs[name] {
				return filepath.SkipDir
			}
			if skipPlaywrightSpecs && name == "specs" {
				return filepath.SkipDir
			}
			return nil
		}
		if isTestFilename(name) {
			found = true
			return fs.SkipAll
		}
		return nil
	})
	return found
}

func isTestFilename(name string) bool {
	for _, suffix := range []string{
		".test.ts", ".test.tsx", ".test.js", ".test.jsx", ".test.mjs", ".test.cjs",
		".spec.ts", ".spec.tsx", ".spec.js", ".spec.jsx", ".spec.mjs", ".spec.cjs",
	} {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}
