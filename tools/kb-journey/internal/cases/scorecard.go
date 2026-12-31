package cases

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/kb-labs/kb-journey/internal/shards"
)

// ReleaseScorecardSchema is the schema identifier for kb-journey scorecard reports.
const ReleaseScorecardSchema = "kb.release-scorecard/v2"

var (
	scorecardCaseIDRe  = regexp.MustCompile(`^(S|PC)-(\d+)$`)
	scorecardStepRowRe = regexp.MustCompile(`^\|\s*((S|PC)-(\d+)\.(\d+))\s*\|`)
)

// ScorecardOptions configures BuildReleaseScorecard.
type ScorecardOptions struct {
	ReportsDir   string
	ScenariosDir string
	ShardsFile   string
	CandidateID  string
	SourceSHA    string
	AllowPlanned bool
}

// ScorecardSummary holds aggregate release verification counts.
type ScorecardSummary struct {
	TotalReleaseScenarios   int `json:"totalReleaseScenarios"`
	ActiveReleaseScenarios  int `json:"activeReleaseScenarios"`
	PlannedReleaseScenarios int `json:"plannedReleaseScenarios"`
	TotalReleaseSteps       int `json:"totalReleaseSteps"`
	PassedSteps             int `json:"passedSteps"`
	FailedSteps             int `json:"failedSteps"`
	NotRunSteps             int `json:"notRunSteps"`
	EvidenceFiles           int `json:"evidenceFiles"`
	InvalidEvidenceFiles    int `json:"invalidEvidenceFiles"`
	TotalClaims             int `json:"totalClaims"`
}

// OSBreakdown records pass/fail claim counts for one OS family.
type OSBreakdown struct {
	OS     string `json:"os"`
	Files  int    `json:"files"`
	Claims int    `json:"claims"`
	Passed int    `json:"passed"`
	Failed int    `json:"failed"`
}

// TierBreakdown records pass/fail claim counts for one tier ("core" or "plugin:<name>").
type TierBreakdown struct {
	Tier   string `json:"tier"`
	Plugin string `json:"plugin,omitempty"`
	Files  int    `json:"files"`
	Claims int    `json:"claims"`
	Passed int    `json:"passed"`
	Failed int    `json:"failed"`
}

// ScorecardStepEntry records a non-PASS release step (FAIL or NOT_RUN) for reporting.
type ScorecardStepEntry struct {
	CaseID string `json:"caseId"`
	StepID string `json:"stepId"`
	Status string `json:"status"`
	State  string `json:"state"` // active or planned
	Area   string `json:"area,omitempty"`
	File   string `json:"file"`
}

// ScorecardPlannedCase identifies a release:true scenario still in planned status.
type ScorecardPlannedCase struct {
	ID       string `json:"id"`
	Priority string `json:"priority,omitempty"`
	Area     string `json:"area,omitempty"`
	Title    string `json:"title,omitempty"`
	File     string `json:"file"`
}

// ReleaseScorecard is the fail-closed kb.release-scorecard/v2 report.
type ReleaseScorecard struct {
	Schema       string                 `json:"schema"`
	Passed       bool                   `json:"passed"`
	AllowPlanned bool                   `json:"allowPlanned,omitempty"`
	CandidateID  string                 `json:"candidateId,omitempty"`
	SourceSHA    string                 `json:"sourceSha,omitempty"`
	Summary      ScorecardSummary       `json:"summary"`
	ByOS         []OSBreakdown          `json:"byOs"`
	ByTier       []TierBreakdown        `json:"byTier"`
	FailedSteps  []ScorecardStepEntry   `json:"failedSteps"`
	NotRunSteps  []ScorecardStepEntry   `json:"notRunSteps"`
	PlannedCases []ScorecardPlannedCase `json:"plannedCases"`
	Errors       []string               `json:"errors,omitempty"`
}

type scorecardScenarioMeta struct {
	ID       string   `yaml:"id"`
	Title    string   `yaml:"title"`
	Area     string   `yaml:"area"`
	Priority string   `yaml:"priority"`
	Status   string   `yaml:"status"`
	Release  bool     `yaml:"release"`
	Modes    []string `yaml:"modes"`
}

type scorecardScenario struct {
	Meta  scorecardScenarioMeta
	File  string
	Steps []string
}

func isIgnoredScorecardJSON(name string) bool {
	if name == "service-journey.json" || name == "release-scorecard.json" {
		return true
	}
	if strings.HasPrefix(name, "timing-") || strings.HasPrefix(name, "phase-") {
		return true
	}
	return false
}

func normalizeOSFamily(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "":
		return "unknown"
	case strings.Contains(lower, "darwin") || strings.Contains(lower, "mac"):
		return "macos"
	case strings.Contains(lower, "linux") || strings.Contains(lower, "ubuntu"):
		return "linux"
	case strings.Contains(lower, "win"):
		return "windows"
	default:
		return lower
	}
}

func parseScorecardScenarios(dir string) ([]scorecardScenario, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("stat scenarios dir %q: %w", dir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("scenarios path %q is not a directory", dir)
	}

	var files []string
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".md") {
			return nil
		}
		files = append(files, path)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk scenarios dir %q: %w", dir, err)
	}
	sort.Strings(files)

	var out []scorecardScenario
	for _, fullPath := range files {
		raw, err := os.ReadFile(fullPath)
		if err != nil {
			return nil, fmt.Errorf("read scenario %q: %w", fullPath, err)
		}
		sc, ok, err := parseOneScorecardScenario(raw, fullPath, dir)
		if err != nil {
			return nil, err
		}
		if ok {
			out = append(out, sc)
		}
	}
	return out, nil
}

func parseOneScorecardScenario(raw []byte, fullPath, baseDir string) (scorecardScenario, bool, error) {
	text := string(bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n")))
	if !strings.HasPrefix(text, "---\n") {
		return scorecardScenario{}, false, nil
	}
	rest := text[4:]
	endIdx := strings.Index(rest, "\n---\n")
	if endIdx < 0 {
		return scorecardScenario{}, false, nil
	}
	var meta scorecardScenarioMeta
	if err := yaml.Unmarshal([]byte(rest[:endIdx]), &meta); err != nil {
		return scorecardScenario{}, false, fmt.Errorf("parse frontmatter in %q: %w", fullPath, err)
	}
	if !scorecardCaseIDRe.MatchString(meta.ID) {
		return scorecardScenario{}, false, nil
	}
	meta.Status = strings.ToLower(strings.TrimSpace(meta.Status))

	body := rest[endIdx+5:]
	stepSet := make(map[string]bool)
	var steps []string
	for _, line := range strings.Split(body, "\n") {
		m := scorecardStepRowRe.FindStringSubmatch(line)
		if len(m) >= 2 && strings.HasPrefix(m[1], meta.ID+".") && !stepSet[m[1]] {
			stepSet[m[1]] = true
			steps = append(steps, m[1])
		}
	}

	rel := fullPath
	if r, err := filepath.Rel(baseDir, fullPath); err == nil {
		rel = filepath.ToSlash(r)
	}
	return scorecardScenario{Meta: meta, File: rel, Steps: steps}, true, nil
}

func classifyEvidenceTier(relPath string, runID string, manifest *shards.Manifest) (string, string) {
	if manifest != nil {
		combined := strings.ToLower(relPath + "/" + runID)
		for _, sh := range manifest.Shards {
			needle := strings.ToLower(sh.Name)
			if strings.Contains(combined, needle) {
				if sh.Tier == shards.TierPlugin && sh.Plugin != "" {
					return "plugin:" + sh.Plugin, sh.Plugin
				}
				if sh.Tier == shards.TierPlugin {
					return "plugin:" + sh.Name, ""
				}
				if sh.Tier == shards.TierCore {
					return shards.TierCore, ""
				}
				if sh.Tier == shards.TierHarness {
					return shards.TierHarness, ""
				}
			}
		}
	}
	lower := strings.ToLower(relPath + "/" + runID)
	if idx := strings.Index(lower, "plugin-"); idx >= 0 {
		seg := lower[idx+len("plugin-"):]
		for i, ch := range seg {
			if !((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-') {
				seg = seg[:i]
				break
			}
		}
		if seg != "" {
			return "plugin:@kb-labs/" + seg, "@kb-labs/" + seg
		}
	}
	return shards.TierCore, ""
}

// BuildReleaseScorecard scans ReportsDir for kb.qa-case-run/v3 evidence files,
// strictly validates every record and artifact digest, reconciles release:true
// scenarios from ScenariosDir, and groups evidence by OS and tier (core vs plugin).
func BuildReleaseScorecard(opts ScorecardOptions) (ReleaseScorecard, error) {
	sc := ReleaseScorecard{
		Schema:       ReleaseScorecardSchema,
		AllowPlanned: opts.AllowPlanned,
		CandidateID:  strings.TrimSpace(opts.CandidateID),
		SourceSHA:    strings.TrimSpace(opts.SourceSHA),
		ByOS:         []OSBreakdown{},
		ByTier:       []TierBreakdown{},
		FailedSteps:  []ScorecardStepEntry{},
		NotRunSteps:  []ScorecardStepEntry{},
		PlannedCases: []ScorecardPlannedCase{},
	}

	reportsDir := strings.TrimSpace(opts.ReportsDir)
	if reportsDir == "" {
		return sc, errors.New("reports directory is required")
	}
	scenariosDir := strings.TrimSpace(opts.ScenariosDir)
	if scenariosDir == "" {
		return sc, errors.New("scenarios directory is required")
	}

	var manifest *shards.Manifest
	if trimmedShards := strings.TrimSpace(opts.ShardsFile); trimmedShards != "" {
		m, err := shards.Load(trimmedShards)
		if err != nil {
			return sc, err
		}
		manifest = m
	}

	scenarios, err := parseScorecardScenarios(scenariosDir)
	if err != nil {
		return sc, err
	}

	info, err := os.Stat(reportsDir)
	if err != nil {
		return sc, fmt.Errorf("stat reports dir %q: %w", reportsDir, err)
	}
	if !info.IsDir() {
		return sc, fmt.Errorf("reports path %q is not a directory", reportsDir)
	}

	var candidates []string
	walkErr := filepath.WalkDir(reportsDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path != reportsDir && nonEvidenceDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".json") || isIgnoredScorecardJSON(name) {
			return nil
		}
		candidates = append(candidates, path)
		return nil
	})
	if walkErr != nil {
		return sc, fmt.Errorf("scan reports dir %q: %w", reportsDir, walkErr)
	}
	sort.Strings(candidates)

	stepStatus := make(map[string]string)
	osMap := make(map[string]*OSBreakdown)
	tierMap := make(map[string]*TierBreakdown)

	for _, fullPath := range candidates {
		relPath := fullPath
		if r, err := filepath.Rel(reportsDir, fullPath); err == nil {
			relPath = filepath.ToSlash(r)
		}
		data, err := os.ReadFile(fullPath)
		if err != nil {
			sc.Summary.InvalidEvidenceFiles++
			sc.Errors = append(sc.Errors, fmt.Sprintf("%s: read evidence file: %v", relPath, err))
			continue
		}
		parsed, err := ValidateCaseRunRawJSON(data, filepath.Dir(fullPath))
		if err != nil {
			sc.Summary.InvalidEvidenceFiles++
			sc.Errors = append(sc.Errors, fmt.Sprintf("%s: invalid %s evidence: %v", relPath, CaseRunSchema, err))
			continue
		}
		sc.Summary.EvidenceFiles++

		osFamily := normalizeOSFamily(parsed.Profile["os"])
		osEntry, ok := osMap[osFamily]
		if !ok {
			osEntry = &OSBreakdown{OS: osFamily}
			osMap[osFamily] = osEntry
		}
		osEntry.Files++

		tierKey, pluginName := classifyEvidenceTier(relPath, parsed.RunID, manifest)
		tierEntry, ok := tierMap[tierKey]
		if !ok {
			tierEntry = &TierBreakdown{Tier: tierKey, Plugin: pluginName}
			tierMap[tierKey] = tierEntry
		}
		tierEntry.Files++

		for _, claim := range parsed.Claims {
			sc.Summary.TotalClaims++
			osEntry.Claims++
			tierEntry.Claims++
			switch claim.Status {
			case "PASS":
				osEntry.Passed++
				tierEntry.Passed++
				if stepStatus[claim.ClaimID] != "FAIL" {
					stepStatus[claim.ClaimID] = "PASS"
				}
			case "FAIL":
				osEntry.Failed++
				tierEntry.Failed++
				stepStatus[claim.ClaimID] = "FAIL"
			default:
				osEntry.Failed++
				tierEntry.Failed++
				stepStatus[claim.ClaimID] = "FAIL"
			}
		}
	}

	// Reconcile release:true scenarios.
	for _, s := range scenarios {
		if !s.Meta.Release {
			continue
		}
		if s.Meta.Status == "historical" || s.Meta.Status == "draft" {
			continue
		}
		sc.Summary.TotalReleaseScenarios++
		switch s.Meta.Status {
		case "active":
			sc.Summary.ActiveReleaseScenarios++
		case "planned":
			sc.Summary.PlannedReleaseScenarios++
			sc.PlannedCases = append(sc.PlannedCases, ScorecardPlannedCase{
				ID:       s.Meta.ID,
				Priority: s.Meta.Priority,
				Area:     s.Meta.Area,
				Title:    s.Meta.Title,
				File:     s.File,
			})
		}

		for _, stepID := range s.Steps {
			sc.Summary.TotalReleaseSteps++
			switch stepStatus[stepID] {
			case "PASS":
				sc.Summary.PassedSteps++
			case "FAIL":
				sc.Summary.FailedSteps++
				sc.FailedSteps = append(sc.FailedSteps, ScorecardStepEntry{
					CaseID: s.Meta.ID,
					StepID: stepID,
					Status: "FAIL",
					State:  s.Meta.Status,
					Area:   s.Meta.Area,
					File:   s.File,
				})
			default:
				sc.Summary.NotRunSteps++
				sc.NotRunSteps = append(sc.NotRunSteps, ScorecardStepEntry{
					CaseID: s.Meta.ID,
					StepID: stepID,
					Status: "NOT_RUN",
					State:  s.Meta.Status,
					Area:   s.Meta.Area,
					File:   s.File,
				})
			}
		}
	}

	osKeys := make([]string, 0, len(osMap))
	for k := range osMap {
		osKeys = append(osKeys, k)
	}
	sort.Strings(osKeys)
	for _, k := range osKeys {
		sc.ByOS = append(sc.ByOS, *osMap[k])
	}

	tierKeys := make([]string, 0, len(tierMap))
	for k := range tierMap {
		tierKeys = append(tierKeys, k)
	}
	sort.Slice(tierKeys, func(i, j int) bool {
		if tierKeys[i] == shards.TierCore {
			return true
		}
		if tierKeys[j] == shards.TierCore {
			return false
		}
		return tierKeys[i] < tierKeys[j]
	})
	for _, k := range tierKeys {
		sc.ByTier = append(sc.ByTier, *tierMap[k])
	}

	if sc.Summary.EvidenceFiles == 0 && len(sc.Errors) == 0 {
		sc.Errors = append(sc.Errors, fmt.Sprintf("no %s evidence files found in %q", CaseRunSchema, reportsDir))
	}

	sc.Passed = sc.Summary.InvalidEvidenceFiles == 0 &&
		sc.Summary.EvidenceFiles > 0 &&
		sc.Summary.FailedSteps == 0 &&
		sc.Summary.NotRunSteps == 0 &&
		(opts.AllowPlanned || sc.Summary.PlannedReleaseScenarios == 0)

	return sc, nil
}

// WriteScorecardJSON atomically writes a ReleaseScorecard JSON file.
func WriteScorecardJSON(path string, sc ReleaseScorecard) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return fmt.Errorf("create scorecard output dir: %w", err)
	}
	data, err := json.MarshalIndent(sc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal scorecard JSON: %w", err)
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp scorecard file: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("write temp scorecard file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("close temp scorecard file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("rename scorecard file: %w", err)
	}
	return nil
}

// RenderScorecardMarkdown renders a compact Release Readiness Scorecard summary table.
func RenderScorecardMarkdown(sc ReleaseScorecard) string {
	var b strings.Builder
	verdict := "FAIL"
	if sc.Passed {
		verdict = "PASS"
	}
	fmt.Fprintf(&b, "## Release Readiness Scorecard (`%s`)\n\n", sc.Schema)
	fmt.Fprintf(&b, "- **Verdict:** **%s**\n", verdict)
	if sc.CandidateID != "" {
		fmt.Fprintf(&b, "- **Candidate:** `%s`\n", sc.CandidateID)
	}
	if sc.SourceSHA != "" {
		fmt.Fprintf(&b, "- **Source SHA:** `%s`\n", sc.SourceSHA)
	}
	fmt.Fprintf(&b, "- **Release scenarios:** %d total (`%d` active, `%d` planned)\n",
		sc.Summary.TotalReleaseScenarios, sc.Summary.ActiveReleaseScenarios, sc.Summary.PlannedReleaseScenarios)
	fmt.Fprintf(&b, "- **Release steps:** %d total (`%d` PASS, `%d` FAIL, `%d` NOT_RUN)\n",
		sc.Summary.TotalReleaseSteps, sc.Summary.PassedSteps, sc.Summary.FailedSteps, sc.Summary.NotRunSteps)
	fmt.Fprintf(&b, "- **Evidence files:** %d valid, %d invalid (%d claims)\n\n",
		sc.Summary.EvidenceFiles, sc.Summary.InvalidEvidenceFiles, sc.Summary.TotalClaims)

	b.WriteString("### By Tier (Core vs Official Plugins)\n\n")
	b.WriteString("| Tier | Files | Claims | PASS | FAIL |\n")
	b.WriteString("| --- | ---: | ---: | ---: | ---: |\n")
	if len(sc.ByTier) == 0 {
		b.WriteString("| _none_ | 0 | 0 | 0 | 0 |\n")
	} else {
		for _, t := range sc.ByTier {
			fmt.Fprintf(&b, "| `%s` | %d | %d | %d | %d |\n", t.Tier, t.Files, t.Claims, t.Passed, t.Failed)
		}
	}

	b.WriteString("\n### By OS\n\n")
	b.WriteString("| OS | Files | Claims | PASS | FAIL |\n")
	b.WriteString("| --- | ---: | ---: | ---: | ---: |\n")
	if len(sc.ByOS) == 0 {
		b.WriteString("| _none_ | 0 | 0 | 0 | 0 |\n")
	} else {
		for _, o := range sc.ByOS {
			fmt.Fprintf(&b, "| `%s` | %d | %d | %d | %d |\n", o.OS, o.Files, o.Claims, o.Passed, o.Failed)
		}
	}

	if len(sc.FailedSteps) > 0 {
		b.WriteString("\n### Failing release steps\n\n")
		limit := len(sc.FailedSteps)
		if limit > 25 {
			limit = 25
		}
		for _, s := range sc.FailedSteps[:limit] {
			fmt.Fprintf(&b, "- `%s` (`%s`, `%s`) — %s\n", s.StepID, s.Area, s.State, s.File)
		}
		if len(sc.FailedSteps) > limit {
			fmt.Fprintf(&b, "- ...and %d more failing step(s)\n", len(sc.FailedSteps)-limit)
		}
	}

	if len(sc.NotRunSteps) > 0 {
		b.WriteString("\n### Not-run release steps\n\n")
		limit := len(sc.NotRunSteps)
		if limit > 25 {
			limit = 25
		}
		for _, s := range sc.NotRunSteps[:limit] {
			fmt.Fprintf(&b, "- `%s` (`%s`, `%s`) — %s\n", s.StepID, s.Area, s.State, s.File)
		}
		if len(sc.NotRunSteps) > limit {
			fmt.Fprintf(&b, "- ...and %d more not-run step(s)\n", len(sc.NotRunSteps)-limit)
		}
	}

	if len(sc.PlannedCases) > 0 {
		b.WriteString("\n### Planned release scenarios\n\n")
		for _, p := range sc.PlannedCases {
			fmt.Fprintf(&b, "- `%s` [%s] (`%s`): %s\n", p.ID, p.Priority, p.Area, p.Title)
		}
	}

	if len(sc.Errors) > 0 {
		b.WriteString("\n### Evidence errors\n\n")
		for _, e := range sc.Errors {
			fmt.Fprintf(&b, "- %s\n", e)
		}
	}

	return b.String()
}
