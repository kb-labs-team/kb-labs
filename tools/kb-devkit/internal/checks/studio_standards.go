package checks

import (
	"bufio"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

// StudioStandardsRule enforces Studio UI Kit, token, motion, and feedback standards
// across studio/app/src and plugins/*/src/studio.
type StudioStandardsRule struct{}

func (r *StudioStandardsRule) Name() string { return "studio-standards" }

func (r *StudioStandardsRule) AppliesToPackage(pkg workspace.Package) bool {
	if pkg.RelPath == "studio/app" || pkg.Category == "spa" {
		return true
	}
	info, err := os.Stat(filepath.Join(pkg.Dir, "src", "studio"))
	return err == nil && info.IsDir()
}

var (
	reDirectAntdImport   = regexp.MustCompile(`\bfrom\s+['"](?:antd(?:/[^'"]*)?|@ant-design/[^'"]+)['"]`)
	reRawSelect          = regexp.MustCompile(`<select[\s>]`)
	reBlockUISpin        = regexp.MustCompile(`<UISpin\b([^>]*)>`)
	reUISpinTagStart     = regexp.MustCompile(`<UISpin\b`)
	reSmallSize          = regexp.MustCompile(`size\s*=\s*(?:\{\s*)?['"]small['"](?:\s*\})?`)
	reUIPopconfirm       = regexp.MustCompile(`<UIPopconfirm\b`)
	reHardcodedTransCSS  = regexp.MustCompile(`transition(?:-duration)?\s*:\s*[^;\n]*\b\d+(?:\.\d+)?(?:ms|s)\b`)
	reHexInCSSProp       = regexp.MustCompile(`:\s*[^;\n]*#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b`)
	reHexInQuotedLiteral = regexp.MustCompile(`['"][^'"]*#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b[^'"]*['"]`)
	reHexValue           = regexp.MustCompile(`#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b`)
	reHexSkipAttr        = regexp.MustCompile(`(?:href|id|url\()\s*=?`)
)

func (r *StudioStandardsRule) Check(pkg workspace.Package, _ config.Preset) []Issue {
	isPlugin := pkg.RelPath != "studio/app" && pkg.Category != "spa"
	scanRoot := filepath.Join(pkg.Dir, "src")
	if isPlugin {
		scanRoot = filepath.Join(pkg.Dir, "src", "studio")
	}
	if _, err := os.Stat(scanRoot); err != nil {
		return nil
	}

	var issues []Issue
	_ = filepath.WalkDir(scanRoot, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == "node_modules" || name == "dist" || name == "__tests__" || name == "coverage" {
				return filepath.SkipDir
			}
			return nil
		}
		if !shouldScanStudioFile(scanRoot, path) {
			return nil
		}
		issues = append(issues, scanStudioFile(r.Name(), path, isPlugin)...)
		return nil
	})
	return issues
}

func shouldScanStudioFile(scanRoot, path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	if ext != ".ts" && ext != ".tsx" && ext != ".css" {
		return false
	}
	lower := strings.ToLower(filepath.Base(path))
	if strings.HasSuffix(lower, ".d.ts") ||
		strings.Contains(lower, ".test.") ||
		strings.Contains(lower, ".spec.") ||
		strings.Contains(lower, ".stories.") {
		return false
	}
	rel, err := filepath.Rel(scanRoot, path)
	if err != nil {
		return true
	}
	relSlash := filepath.ToSlash(rel)
	if strings.Contains(relSlash, "styles/tokens") ||
		strings.Contains(relSlash, "styles/variables") ||
		strings.Contains(relSlash, "theme-adapter") {
		return false
	}
	return true
}

func scanStudioFile(checkName, path string, isPlugin bool) []Issue {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()

	ext := strings.ToLower(filepath.Ext(path))
	isTSX := ext == ".tsx"
	isCSS := ext == ".css"

	var issues []Issue
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)

	lineNum := 0
	inBlockComment := false
	for scanner.Scan() {
		lineNum++
		line := scanner.Text()
		trimmed := strings.TrimSpace(line)

		if strings.Contains(line, "studio-standards-ignore") {
			continue
		}

		// Basic block comment tracking
		if inBlockComment {
			if strings.Contains(trimmed, "*/") {
				inBlockComment = false
			}
			continue
		}
		if strings.HasPrefix(trimmed, "/*") {
			if !strings.Contains(trimmed, "*/") {
				inBlockComment = true
			}
			continue
		}
		if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") {
			continue
		}

		if isPlugin && (isTSX || ext == ".ts") && reDirectAntdImport.MatchString(line) {
			issues = append(issues, Issue{
				Check:    checkName,
				Severity: SeverityError,
				Message:  "direct antd/@ant-design import in plugin Studio code",
				File:     path,
				Line:     lineNum,
				Fix:      "Import UI components, types, and icons from '@kb-labs/sdk/studio' instead of antd directly.",
			})
		}

		if isTSX && reRawSelect.MatchString(line) {
			issues = append(issues, Issue{
				Check:    checkName,
				Severity: SeverityError,
				Message:  "raw <select> element used instead of UISelect",
				File:     path,
				Line:     lineNum,
				Fix:      "Use UISelect from '@kb-labs/studio-ui-kit' (or '@kb-labs/sdk/studio').",
			})
		}

		if isTSX && reUIPopconfirm.MatchString(line) {
			issues = append(issues, Issue{
				Check:    checkName,
				Severity: SeverityError,
				Message:  "deprecated <UIPopconfirm> used instead of UIConfirmModal",
				File:     path,
				Line:     lineNum,
				Fix:      "Use <UIConfirmModal /> for destructive or important confirmations.",
			})
		}

		if isTSX && reUISpinTagStart.MatchString(line) && !strings.Contains(line, "<UISpinIndicator") {
			isSmall := reSmallSize.MatchString(line)
			if match := reBlockUISpin.FindStringSubmatch(line); match != nil {
				isSmall = reSmallSize.MatchString(match[1])
			}
			if !isSmall {
				issues = append(issues, Issue{
					Check:    checkName,
					Severity: SeverityError,
					Message:  "block <UISpin> loader used instead of <UISkeleton />",
					File:     path,
					Line:     lineNum,
					Fix:      "Use <UISkeleton /> for section/page loading; reserve <UISpin size=\"small\" /> for tiny inline indicators.",
				})
			}
		}

		if reHardcodedTransCSS.MatchString(line) && !strings.Contains(line, "var(--motion-") {
			issues = append(issues, Issue{
				Check:    checkName,
				Severity: SeverityError,
				Message:  "hardcoded transition duration instead of motion tokens",
				File:     path,
				Line:     lineNum,
				Fix:      "Use var(--motion-instant|--motion-fast|--motion-normal|--motion-slow) and var(--ease-*).",
			})
		}

		if hasHardcodedHexColor(line, isCSS) {
			issues = append(issues, Issue{
				Check:    checkName,
				Severity: SeverityError,
				Message:  "hardcoded hex color outside token files",
				File:     path,
				Line:     lineNum,
				Fix:      "Use semantic CSS variables (--text-*, --bg-*, --border-*, --accent-*) or useTheme() tokens.",
			})
		}
	}
	return issues
}

func hasHardcodedHexColor(line string, isCSS bool) bool {
	if !strings.Contains(line, "#") {
		return false
	}
	// Avoid false positives on URLs/fragments/anchor IDs/SVG url(#grad)
	if reHexSkipAttr.MatchString(line) && strings.Contains(line, "url(#") {
		return false
	}
	if strings.Contains(line, "href=\"#") || strings.Contains(line, "href='#") || strings.Contains(line, "http://") || strings.Contains(line, "https://") {
		return false
	}
	if isCSS {
		return reHexInCSSProp.MatchString(line)
	}
	for _, match := range reHexInQuotedLiteral.FindAllString(line, -1) {
		trimmed := strings.Trim(match, `'"`)
		// Skip CSS/DOM selector literals like "#root" or bare id fragments starting with non-hex
		if reHexValue.MatchString(trimmed) {
			return true
		}
	}
	return false
}
