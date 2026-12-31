package audit

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

type e2eZoneFile struct {
	Zone   string   `json:"zone"`
	Runner string   `json:"runner"`
	Watch  []string `json:"watch"`
	Ignore []string `json:"ignore"`
	Suites []string `json:"suites"`
}

func runZoneDriftDetector(ctx *auditContext) ([]Finding, error) {
	findings := make([]Finding, 0)
	if ctx.root == "" {
		return findings, nil
	}

	// 1. Validate devkit.yaml ciZones paths exist.
	if ctx.cfg != nil {
		for _, zone := range ctx.cfg.CIZones {
			if zone.ID == "unclassified" {
				continue
			}
			for _, p := range zone.Paths {
				full := filepath.Join(ctx.root, filepath.FromSlash(p))
				if _, err := os.Stat(full); err != nil {
					findings = append(findings, newFinding(
						DetectorZoneDrift,
						"AUDIT_STALE_CI_ZONE_PATH",
						SeverityError,
						fmt.Sprintf("ciZones.%s:%s", zone.ID, p),
						ctx.configRel,
						0,
						fmt.Sprintf("ciZones[%s] references non-existent path %q.", zone.ID, p),
						fmt.Sprintf("Remove %q from ciZones[%s].paths or restore the directory.", p, zone.ID),
					))
				}
			}
		}
	}

	// 2. Validate e2e/*/ci.zone.json watch/ignore paths and stub-only directories.
	zoneFiles, err := filepath.Glob(filepath.Join(ctx.root, "e2e", "*", "ci.zone.json"))
	if err != nil {
		return nil, err
	}
	sort.Strings(zoneFiles)

	pkgByRel := make(map[string]string)
	if ctx.ws != nil {
		for _, pkg := range ctx.ws.Packages {
			pkgByRel[filepath.ToSlash(pkg.RelPath)] = pkg.Category
		}
	}

	for _, zf := range zoneFiles {
		relZF, _ := filepath.Rel(ctx.root, zf)
		relZF = filepath.ToSlash(relZF)
		suiteRel := filepath.ToSlash(filepath.Dir(relZF))
		suiteName := filepath.Base(suiteRel)

		raw, readErr := os.ReadFile(zf)
		if readErr != nil {
			continue
		}
		var zone e2eZoneFile
		if unmarshalErr := json.Unmarshal(raw, &zone); unmarshalErr != nil {
			findings = append(findings, newFinding(
				DetectorZoneDrift,
				"AUDIT_INVALID_E2E_ZONE_FILE",
				SeverityError,
				relZF,
				relZF,
				0,
				fmt.Sprintf("Invalid JSON in %s: %v", relZF, unmarshalErr),
				fmt.Sprintf("Fix JSON syntax in %s.", relZF),
			))
			continue
		}

		for _, entry := range append(append([]string{}, zone.Watch...), zone.Ignore...) {
			pattern := strings.TrimSpace(entry)
			if pattern == "" {
				continue
			}
			if !globBaseExists(ctx.root, pattern) {
				findings = append(findings, newFinding(
					DetectorZoneDrift,
					"AUDIT_STALE_E2E_ZONE_PATH",
					SeverityError,
					relZF+":"+pattern,
					relZF,
					0,
					fmt.Sprintf("Zone file %s references non-existent path/pattern %q.", relZF, pattern),
					fmt.Sprintf("Remove or update %q in %s.", pattern, relZF),
				))
				continue
			}

			baseDir := staticGlobPrefix(pattern)
			if baseDir != "" && baseDir != "." {
				full := filepath.Join(ctx.root, filepath.FromSlash(baseDir))
				if info, statErr := os.Stat(full); statErr == nil && info.IsDir() {
					// Only flag top-level plugin roots (plugins/<name>), not nested src/ subdirs.
					parts := strings.Split(baseDir, "/")
					if len(parts) == 2 && parts[0] == "plugins" && isStubOnlyDir(full) {
						findings = append(findings, newFinding(
							DetectorZoneDrift,
							"AUDIT_STUB_ONLY_DIR",
							SeverityWarning,
							relZF+":"+pattern,
							relZF,
							0,
							fmt.Sprintf("Zone file %s watches stub-only directory %q (no package.json, go.mod, or src/).", relZF, baseDir),
							fmt.Sprintf("Remove stale watch pattern %q from %s.", pattern, relZF),
						))
					}
				}
			}
		}

		// Check drift between e2e/*/ci.zone.json and devkit.yaml categories.
		if ctx.ws != nil && suiteName != "_global" && suiteName != "kb-create" {
			if _, ok := pkgByRel[suiteRel]; !ok {
				findings = append(findings, newFinding(
					DetectorZoneDrift,
					"AUDIT_E2E_ZONE_DRIFT",
					SeverityWarning,
					suiteRel,
					relZF,
					0,
					fmt.Sprintf("E2E zone %s is not discovered in devkit.yaml workspace.categories.", suiteRel),
					fmt.Sprintf("Add %q to the matching E2E category in devkit.yaml or remove stale %s.", suiteRel, relZF),
				))
			}
		}
	}

	return findings, nil
}

func staticGlobPrefix(pattern string) string {
	p := filepath.ToSlash(pattern)
	metaIdx := -1
	for _, meta := range []string{"*", "?", "[", "{"} {
		if idx := strings.Index(p, meta); idx >= 0 && (metaIdx == -1 || idx < metaIdx) {
			metaIdx = idx
		}
	}
	if metaIdx >= 0 {
		// Trim to the directory containing the first wildcard segment.
		p = p[:metaIdx]
		if slash := strings.LastIndex(p, "/"); slash >= 0 {
			p = p[:slash]
		} else {
			p = ""
		}
	}
	p = strings.TrimRight(p, "/")
	if p == "" {
		return "."
	}
	return p
}

func globBaseExists(root, pattern string) bool {
	p := filepath.ToSlash(strings.TrimSpace(pattern))
	if p == "" {
		return false
	}
	if !strings.ContainsAny(p, "*?[") {
		_, err := os.Stat(filepath.Join(root, filepath.FromSlash(p)))
		return err == nil
	}
	prefix := staticGlobPrefix(p)
	fullPrefix := root
	if prefix != "" && prefix != "." {
		fullPrefix = filepath.Join(root, filepath.FromSlash(prefix))
		if _, err := os.Stat(fullPrefix); err != nil {
			return false
		}
	}
	// Fast path: plain "<dir>/**" or "<dir>/*" succeeds once the directory exists and is non-empty (or exists for watch roots).
	if p == prefix+"/**" || p == prefix+"/*" {
		return true
	}
	// Real glob evaluation (including ** double-star patterns).
	re, err := compileGlobRegexp(p)
	if err != nil {
		return false
	}
	matched := false
	_ = filepath.WalkDir(fullPrefix, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || matched {
			return filepath.SkipDir
		}
		if d.IsDir() {
			switch d.Name() {
			case "node_modules", ".git", "dist", "coverage", ".worktrees":
				return filepath.SkipDir
			}
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil || rel == "." {
			return nil
		}
		if re.MatchString(filepath.ToSlash(rel)) {
			matched = true
			return fs.SkipAll
		}
		return nil
	})
	return matched
}

func compileGlobRegexp(pattern string) (*regexp.Regexp, error) {
	var b strings.Builder
	b.WriteString("^")
	p := filepath.ToSlash(pattern)
	for i := 0; i < len(p); i++ {
		c := p[i]
		if c == '*' {
			if i+1 < len(p) && p[i+1] == '*' {
				if i+2 < len(p) && p[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 2
				} else {
					b.WriteString(".*")
					i++
				}
			} else {
				b.WriteString("[^/]*")
			}
			continue
		}
		if c == '?' {
			b.WriteString("[^/]")
			continue
		}
		b.WriteString(regexp.QuoteMeta(string(c)))
	}
	b.WriteString("$")
	return regexp.Compile(b.String())
}

func isStubOnlyDir(dir string) bool {
	if _, err := os.Stat(filepath.Join(dir, "package.json")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "src")); err == nil {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	// Check one level deeper for subpackages (e.g. plugins/<id>/daemon/package.json).
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		sub := filepath.Join(dir, entry.Name())
		if _, err := os.Stat(filepath.Join(sub, "package.json")); err == nil {
			return false
		}
		if _, err := os.Stat(filepath.Join(sub, "src")); err == nil {
			return false
		}
	}
	return true
}
