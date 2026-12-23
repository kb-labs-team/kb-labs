package spec

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// JourneyAuditSchema is the schema identifier for kb-journey audit JSON reports.
const JourneyAuditSchema = "kb.journey-audit/v1"

var (
	scenarioCaseIDRe   = regexp.MustCompile(`^(S|PC)-(\d+)$`)
	scenarioStepRowRe  = regexp.MustCompile(`^\|\s*((S|PC)-(\d+)\.(\d+))\s*\|`)
	claimStepIDParseRe = regexp.MustCompile(`^(S|PC)-(\d+)(?:\.(\d+))?$`)
	pythonCasesBlockRe = regexp.MustCompile(`(?s)\bcases\s*=\s*(?:\[([^\]]*)\]|\(([^)]*)\))`)
	pythonCaseStringRe = regexp.MustCompile(`['"]((?:S|PC)-\d+\.\d+)['"]`)
	goClaimCallRe      = regexp.MustCompile(`(?s)suite\.(?:Flow|Step)\([^)]*\[\]string\{([^}]*)\}`)
	goClaimStringRe    = regexp.MustCompile(`"((?:S|PC)-\d+(?:\.\d+)?)"`)
	studioTagRe        = regexp.MustCompile(`@((?:S|PC)-\d+\.\d+)\b`)
)

// AuditOptions configures a bidirectional product-case <-> Journey coverage audit.
type AuditOptions struct {
	SpecPath         string
	StepsDir         string
	ScenariosDir     string
	LegacyJourneyDir string
	StudioE2EDir     string
}

// AuditReport is the deterministic, sorted kb.journey-audit/v1 report.
type AuditReport struct {
	Schema  string       `json:"schema"`
	Summary AuditSummary `json:"summary"`
	Forward AuditForward `json:"forward"`
	Reverse AuditReverse `json:"reverse"`
}

// AuditSummary holds high-level coverage and drift counts.
type AuditSummary struct {
	TotalScenarios        int `json:"totalScenarios"`
	TotalReleaseSteps     int `json:"totalReleaseSteps"`
	CoveredYamlSteps      int `json:"coveredYamlSteps"`
	CoveredGoSteps        int `json:"coveredGoSteps"`
	CoveredStudioSteps    int `json:"coveredStudioSteps,omitempty"`
	UncoveredReleaseSteps int `json:"uncoveredReleaseSteps"`
	StaleClaims           int `json:"staleClaims"`
	UnusedSteps           int `json:"unusedSteps"`
	DuplicateYamlClaims   int `json:"duplicateYamlClaims"`
	MigratedFromLegacy    int `json:"migratedFromLegacy"`
}

// AuditForward reports product-case steps missing declarative YAML coverage.
type AuditForward struct {
	UncoveredReleaseSteps []UncoveredStep `json:"uncoveredReleaseSteps"`
}

// UncoveredStep identifies an active/planned release product-case step with no YAML claim.
type UncoveredStep struct {
	CaseID string   `json:"caseId"`
	StepID string   `json:"stepId"`
	Status string   `json:"status"`
	Modes  []string `json:"modes"`
	File   string   `json:"file"`
}

// AuditReverse reports drift, dead steps, duplicates, and legacy migration overlap.
type AuditReverse struct {
	StaleClaims         []StaleClaim          `json:"staleClaims"`
	UnusedSteps         []UnusedStep          `json:"unusedSteps"`
	DuplicateYamlClaims []DuplicateYamlClaim  `json:"duplicateYamlClaims"`
	MigratedFromLegacy  []MigratedLegacyClaim `json:"migratedFromLegacy"`
}

// StaleClaim identifies a YAML claim pointing at an unknown, deprecated, or retired case/step.
type StaleClaim struct {
	ClaimID    string `json:"claimId"`
	Reason     string `json:"reason"`
	File       string `json:"file"`
	ScenarioID string `json:"scenarioId"`
}

// UnusedStep identifies a composite *.step.yaml file never referenced by `uses:`.
type UnusedStep struct {
	Name string `json:"name"`
	File string `json:"file"`
}

// ClaimReference identifies a single scenario within a *.journey.yaml file.
type ClaimReference struct {
	File       string `json:"file"`
	ScenarioID string `json:"scenarioId"`
}

// DuplicateYamlClaim identifies a step ID claimed by more than one YAML scenario.
type DuplicateYamlClaim struct {
	ClaimID    string           `json:"claimId"`
	References []ClaimReference `json:"references"`
}

// MigratedLegacyClaim identifies a step ID claimed by both legacy Python and YAML specs.
type MigratedLegacyClaim struct {
	ClaimID     string           `json:"claimId"`
	YamlRefs    []ClaimReference `json:"yamlRefs"`
	LegacyFiles []string         `json:"legacyFiles"`
}

type parsedScenario struct {
	ID      string
	Status  string
	Release bool
	Modes   []string
	File    string
	Steps   []string
	StepSet map[string]bool
}

type scenarioFrontmatter struct {
	ID      string   `yaml:"id"`
	Status  string   `yaml:"status"`
	Release bool     `yaml:"release"`
	Modes   []string `yaml:"modes"`
}

// Audit executes the bidirectional product-case <-> YAML spec coverage audit.
func Audit(opts AuditOptions) (*AuditReport, error) {
	if strings.TrimSpace(opts.SpecPath) == "" {
		return nil, errors.New("spec path is required")
	}
	if strings.TrimSpace(opts.ScenariosDir) == "" {
		return nil, errors.New("scenarios directory is required")
	}

	scenarios, err := loadScenarios(opts.ScenariosDir)
	if err != nil {
		return nil, err
	}

	stepsDir := opts.StepsDir
	if stepsDir == "" {
		cand := ResolveStepsDir(opts.SpecPath)
		if fi, statErr := os.Stat(cand); statErr == nil && fi.IsDir() {
			stepsDir = cand
		}
		if fi, statErr := os.Stat(opts.SpecPath); statErr == nil && fi.IsDir() {
			dirCand := filepath.Join(opts.SpecPath, "steps")
			if dfi, dErr := os.Stat(dirCand); dErr == nil && dfi.IsDir() {
				stepsDir = dirCand
			}
		}
	}

	compositeSteps, err := loadCompositeStepsDir(stepsDir)
	if err != nil {
		return nil, err
	}

	journeySpecs, specBaseDir, err := loadJourneySpecs(opts.SpecPath, stepsDir)
	if err != nil {
		return nil, err
	}

	var legacyClaims map[string][]string
	if strings.TrimSpace(opts.LegacyJourneyDir) != "" {
		legacyClaims, err = scanLegacyPythonClaims(opts.LegacyJourneyDir)
		if err != nil {
			return nil, err
		}
	}

	var goClaimRefs map[string][]ClaimReference
	if specInfo, statErr := os.Stat(opts.SpecPath); statErr == nil && specInfo.IsDir() {
		goClaimRefs, err = scanGoSuiteClaims(opts.SpecPath)
		if err != nil {
			return nil, err
		}
	}

	var studioClaims map[string][]string
	if strings.TrimSpace(opts.StudioE2EDir) != "" {
		studioClaims, err = scanStudioE2EClaims(opts.StudioE2EDir)
		if err != nil {
			return nil, err
		}
	}

	report := &AuditReport{
		Schema: JourneyAuditSchema,
		Forward: AuditForward{
			UncoveredReleaseSteps: []UncoveredStep{},
		},
		Reverse: AuditReverse{
			StaleClaims:         []StaleClaim{},
			UnusedSteps:         []UnusedStep{},
			DuplicateYamlClaims: []DuplicateYamlClaim{},
			MigratedFromLegacy:  []MigratedLegacyClaim{},
		},
	}

	usedCompositeStems := make(map[string]bool)
	yamlClaimRefs := make(map[string][]ClaimReference)
	yamlClaimedSteps := make(map[string]bool)
	goClaimedSteps := make(map[string]bool)
	studioClaimedSteps := make(map[string]bool)
	staleSeen := make(map[string]bool)

	recordStale := func(claimID, reason, relFile, scenarioID string) {
		key := claimID + "\x00" + reason + "\x00" + relFile + "\x00" + scenarioID
		if staleSeen[key] {
			return
		}
		staleSeen[key] = true
		report.Reverse.StaleClaims = append(report.Reverse.StaleClaims, StaleClaim{
			ClaimID:    claimID,
			Reason:     reason,
			File:       relFile,
			ScenarioID: scenarioID,
		})
	}

	checkClaim := func(claimID, relFile, scenarioID string) bool {
		parentID, hasStep := splitClaimID(claimID)
		sc, ok := scenarios[parentID]
		if !ok {
			recordStale(claimID, "unknown-case", relFile, scenarioID)
			return false
		}
		switch strings.ToLower(strings.TrimSpace(sc.Status)) {
		case "deprecated":
			recordStale(claimID, "deprecated", relFile, scenarioID)
			return false
		case "retired":
			recordStale(claimID, "retired", relFile, scenarioID)
			return false
		}
		if hasStep && !sc.StepSet[claimID] {
			recordStale(claimID, "unknown-step", relFile, scenarioID)
			return false
		}
		return true
	}

	for _, sp := range journeySpecs {
		relFile := relativeSlashPath(specBaseDir, sp.FilePath)
		scenarioClaimedInFile := make(map[string]bool)

		for _, sc := range sp.Scenarios {
			scClaimSet := make(map[string]bool)
			for _, cid := range sc.Cases {
				scClaimSet[cid] = true
				scenarioClaimedInFile[cid] = true
			}
			for _, st := range sc.Steps {
				for _, cid := range st.Cases {
					scClaimSet[cid] = true
					scenarioClaimedInFile[cid] = true
				}
				if st.Action() == "uses" && strings.HasPrefix(st.Uses, "steps/") {
					usedCompositeStems[strings.TrimPrefix(st.Uses, "steps/")] = true
				}
			}

			cids := make([]string, 0, len(scClaimSet))
			for cid := range scClaimSet {
				cids = append(cids, cid)
			}
			sort.Slice(cids, func(i, j int) bool { return compareCaseID(cids[i], cids[j]) < 0 })

			for _, cid := range cids {
				ref := ClaimReference{File: relFile, ScenarioID: sc.ID}
				yamlClaimRefs[cid] = append(yamlClaimRefs[cid], ref)
				valid := checkClaim(cid, relFile, sc.ID)
				if valid && strings.Contains(cid, ".") {
					yamlClaimedSteps[cid] = true
				}
			}
		}

		// Also check top-level file cases not already attributed to a scenario.
		for _, cid := range sp.Cases {
			if scenarioClaimedInFile[cid] {
				continue
			}
			valid := checkClaim(cid, relFile, "")
			if valid && strings.Contains(cid, ".") {
				yamlClaimedSteps[cid] = true
			}
		}
	}

	for cid, refs := range goClaimRefs {
		for _, ref := range refs {
			valid := checkClaim(cid, ref.File, ref.ScenarioID)
			if valid && strings.Contains(cid, ".") {
				goClaimedSteps[cid] = true
			}
		}
	}

	for cid := range studioClaims {
		parentID, hasStep := splitClaimID(cid)
		if !hasStep {
			continue
		}
		sc, ok := scenarios[parentID]
		if !ok || isInactiveScenarioStatus(sc.Status) || !sc.StepSet[cid] {
			continue
		}
		studioClaimedSteps[cid] = true
	}

	// Forward coverage across active/planned release scenarios.
	caseIDs := make([]string, 0, len(scenarios))
	for id := range scenarios {
		caseIDs = append(caseIDs, id)
	}
	sort.Slice(caseIDs, func(i, j int) bool { return compareCaseID(caseIDs[i], caseIDs[j]) < 0 })

	totalReleaseSteps := 0
	for _, caseID := range caseIDs {
		sc := scenarios[caseID]
		if !sc.Release || isInactiveScenarioStatus(sc.Status) {
			continue
		}
		for _, stepID := range sc.Steps {
			totalReleaseSteps++
			if !yamlClaimedSteps[stepID] && len(yamlClaimRefs[stepID]) == 0 && !goClaimedSteps[stepID] && !studioClaimedSteps[stepID] {
				modes := make([]string, len(sc.Modes))
				copy(modes, sc.Modes)
				report.Forward.UncoveredReleaseSteps = append(report.Forward.UncoveredReleaseSteps, UncoveredStep{
					CaseID: sc.ID,
					StepID: stepID,
					Status: sc.Status,
					Modes:  modes,
					File:   sc.File,
				})
			}
		}
	}

	// Reverse: unused composite steps.
	for _, cs := range compositeSteps {
		stem := strings.TrimSuffix(filepath.Base(cs.FilePath), ".step.yaml")
		if !usedCompositeStems[stem] {
			report.Reverse.UnusedSteps = append(report.Reverse.UnusedSteps, UnusedStep{
				Name: cs.Name,
				File: relativeSlashPath(stepsDir, cs.FilePath),
			})
		}
	}
	sort.Slice(report.Reverse.UnusedSteps, func(i, j int) bool {
		if report.Reverse.UnusedSteps[i].File != report.Reverse.UnusedSteps[j].File {
			return report.Reverse.UnusedSteps[i].File < report.Reverse.UnusedSteps[j].File
		}
		return report.Reverse.UnusedSteps[i].Name < report.Reverse.UnusedSteps[j].Name
	})

	// Reverse: duplicate YAML claims across distinct (file, scenarioId) pairs.
	allClaimIDs := make([]string, 0, len(yamlClaimRefs))
	for cid := range yamlClaimRefs {
		allClaimIDs = append(allClaimIDs, cid)
	}
	sort.Slice(allClaimIDs, func(i, j int) bool { return compareCaseID(allClaimIDs[i], allClaimIDs[j]) < 0 })

	for _, cid := range allClaimIDs {
		refs := dedupeAndSortRefs(yamlClaimRefs[cid])
		if len(refs) > 1 && strings.Contains(cid, ".") {
			report.Reverse.DuplicateYamlClaims = append(report.Reverse.DuplicateYamlClaims, DuplicateYamlClaim{
				ClaimID:    cid,
				References: refs,
			})
		}
		if len(legacyClaims) > 0 && strings.Contains(cid, ".") {
			if pyFiles, ok := legacyClaims[cid]; ok && len(pyFiles) > 0 {
				report.Reverse.MigratedFromLegacy = append(report.Reverse.MigratedFromLegacy, MigratedLegacyClaim{
					ClaimID:     cid,
					YamlRefs:    refs,
					LegacyFiles: pyFiles,
				})
			}
		}
	}

	// Deterministic sort for stale claims.
	sort.Slice(report.Reverse.StaleClaims, func(i, j int) bool {
		a, b := report.Reverse.StaleClaims[i], report.Reverse.StaleClaims[j]
		if cmp := compareCaseID(a.ClaimID, b.ClaimID); cmp != 0 {
			return cmp < 0
		}
		if a.File != b.File {
			return a.File < b.File
		}
		if a.ScenarioID != b.ScenarioID {
			return a.ScenarioID < b.ScenarioID
		}
		return a.Reason < b.Reason
	})

	// Forward list is already sorted by case ID then step ID.
	report.Summary = AuditSummary{
		TotalScenarios:        len(scenarios),
		TotalReleaseSteps:     totalReleaseSteps,
		CoveredYamlSteps:      len(yamlClaimedSteps),
		CoveredGoSteps:        len(goClaimedSteps),
		CoveredStudioSteps:    len(studioClaimedSteps),
		UncoveredReleaseSteps: len(report.Forward.UncoveredReleaseSteps),
		StaleClaims:           len(report.Reverse.StaleClaims),
		UnusedSteps:           len(report.Reverse.UnusedSteps),
		DuplicateYamlClaims:   len(report.Reverse.DuplicateYamlClaims),
		MigratedFromLegacy:    len(report.Reverse.MigratedFromLegacy),
	}

	return report, nil
}

func isInactiveScenarioStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "deprecated", "retired", "historical":
		return true
	default:
		return false
	}
}

func splitClaimID(claimID string) (parent string, hasStep bool) {
	if idx := strings.IndexByte(claimID, '.'); idx > 0 {
		return claimID[:idx], true
	}
	return claimID, false
}

func loadScenarios(scenariosDir string) (map[string]*parsedScenario, error) {
	info, err := os.Stat(scenariosDir)
	if err != nil {
		return nil, fmt.Errorf("stat scenarios dir %s: %w", scenariosDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("scenarios path %s is not a directory", scenariosDir)
	}

	result := make(map[string]*parsedScenario)
	err = filepath.WalkDir(scenariosDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".md") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("read scenario %s: %w", path, readErr)
		}
		sc, ok := parseScenarioMarkdown(raw, relativeSlashPath(scenariosDir, path))
		if !ok {
			return nil
		}
		if existing, dup := result[sc.ID]; dup {
			return fmt.Errorf("duplicate scenario id %q in %s and %s", sc.ID, existing.File, sc.File)
		}
		result[sc.ID] = sc
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func parseScenarioMarkdown(raw []byte, relPath string) (*parsedScenario, bool) {
	fmBytes, body, ok := splitFrontmatter(raw)
	if !ok {
		return nil, false
	}
	var fm scenarioFrontmatter
	if err := yaml.Unmarshal(fmBytes, &fm); err != nil {
		return nil, false
	}
	id := strings.TrimSpace(fm.ID)
	if !scenarioCaseIDRe.MatchString(id) {
		return nil, false
	}

	stepSet := make(map[string]bool)
	for _, line := range strings.Split(string(body), "\n") {
		trimmed := strings.TrimSpace(line)
		m := scenarioStepRowRe.FindStringSubmatch(trimmed)
		if m == nil {
			continue
		}
		stepID := m[1]
		stepSet[stepID] = true
	}

	steps := make([]string, 0, len(stepSet))
	for sid := range stepSet {
		steps = append(steps, sid)
	}
	sort.Slice(steps, func(i, j int) bool { return compareCaseID(steps[i], steps[j]) < 0 })

	modes := fm.Modes
	if modes == nil {
		modes = []string{}
	}

	return &parsedScenario{
		ID:      id,
		Status:  strings.TrimSpace(fm.Status),
		Release: fm.Release,
		Modes:   modes,
		File:    relPath,
		Steps:   steps,
		StepSet: stepSet,
	}, true
}

func splitFrontmatter(raw []byte) (frontmatter, body []byte, ok bool) {
	// Normalize CRLF to LF for consistent frontmatter delimiting.
	normalized := bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	if !bytes.HasPrefix(normalized, []byte("---\n")) {
		return nil, nil, false
	}
	rest := normalized[4:]
	endIdx := bytes.Index(rest, []byte("\n---\n"))
	if endIdx >= 0 {
		return rest[:endIdx], rest[endIdx+5:], true
	}
	if bytes.HasSuffix(rest, []byte("\n---")) {
		return rest[:len(rest)-4], nil, true
	}
	return nil, nil, false
}

func loadCompositeStepsDir(stepsDir string) ([]*CompositeStepSpec, error) {
	if strings.TrimSpace(stepsDir) == "" {
		return nil, nil
	}
	info, err := os.Stat(stepsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("stat steps dir %s: %w", stepsDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("steps path %s is not a directory", stepsDir)
	}

	var files []string
	err = filepath.WalkDir(stepsDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasSuffix(path, ".step.yaml") {
			files = append(files, path)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(files)

	specs := make([]*CompositeStepSpec, 0, len(files))
	for _, f := range files {
		cs, err := LoadAndValidateStep(f)
		if err != nil {
			return nil, err
		}
		specs = append(specs, cs)
	}
	return specs, nil
}

func loadJourneySpecs(specPath, stepsDir string) ([]*JourneySpec, string, error) {
	info, err := os.Stat(specPath)
	if err != nil {
		return nil, "", fmt.Errorf("stat spec path %s: %w", specPath, err)
	}

	var files []string
	baseDir := specPath
	if !info.IsDir() {
		if !strings.HasSuffix(specPath, ".journey.yaml") {
			return nil, "", fmt.Errorf("expected *.journey.yaml file or directory, got %q", specPath)
		}
		files = []string{specPath}
		baseDir = filepath.Dir(specPath)
	} else {
		err = filepath.WalkDir(specPath, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				return nil
			}
			if strings.HasSuffix(path, ".journey.yaml") {
				files = append(files, path)
			}
			return nil
		})
		if err != nil {
			return nil, "", err
		}
	}
	sort.Strings(files)

	specs := make([]*JourneySpec, 0, len(files))
	for _, f := range files {
		sp, _, err := LoadAndValidateSpec(f, stepsDir)
		if err != nil {
			return nil, "", err
		}
		specs = append(specs, sp)
	}
	return specs, baseDir, nil
}

func scanLegacyPythonClaims(dir string) (map[string][]string, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("stat legacy journey dir %s: %w", dir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("legacy journey path %s is not a directory", dir)
	}

	claimFiles := make(map[string]map[string]bool)
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if d.Name() == "__pycache__" {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".py") || strings.HasPrefix(name, "test_") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("read legacy python file %s: %w", path, readErr)
		}
		rel := relativeSlashPath(dir, path)
		for _, block := range pythonCasesBlockRe.FindAllStringSubmatch(string(raw), -1) {
			inner := block[1]
			if inner == "" {
				inner = block[2]
			}
			for _, m := range pythonCaseStringRe.FindAllStringSubmatch(inner, -1) {
				cid := m[1]
				if claimFiles[cid] == nil {
					claimFiles[cid] = make(map[string]bool)
				}
				claimFiles[cid][rel] = true
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	out := make(map[string][]string, len(claimFiles))
	for cid, set := range claimFiles {
		list := make([]string, 0, len(set))
		for f := range set {
			list = append(list, f)
		}
		sort.Strings(list)
		out[cid] = list
	}
	return out, nil
}

func scanGoSuiteClaims(specRoot string) (map[string][]ClaimReference, error) {
	refs := make(map[string][]ClaimReference)
	err := filepath.WalkDir(specRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("read Go suite file %s: %w", path, readErr)
		}
		rel := relativeSlashPath(specRoot, path)
		for _, block := range goClaimCallRe.FindAllStringSubmatch(string(raw), -1) {
			for _, m := range goClaimStringRe.FindAllStringSubmatch(block[1], -1) {
				cid := m[1]
				refs[cid] = append(refs[cid], ClaimReference{File: rel, ScenarioID: "go-suite"})
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return refs, nil
}

func scanStudioE2EClaims(dir string) (map[string][]string, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return nil, fmt.Errorf("stat studio e2e dir %s: %w", dir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("studio e2e path %s is not a directory", dir)
	}

	claimFiles := make(map[string]map[string]bool)
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if d.Name() == "node_modules" || d.Name() == "dist" || d.Name() == "test-results" || d.Name() == "playwright-report" {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".ts") && !strings.HasSuffix(name, ".tsx") && !strings.HasSuffix(name, ".mjs") && !strings.HasSuffix(name, ".js") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return fmt.Errorf("read studio e2e file %s: %w", path, readErr)
		}
		rel := relativeSlashPath(dir, path)
		for _, m := range studioTagRe.FindAllStringSubmatch(string(raw), -1) {
			cid := m[1]
			if claimFiles[cid] == nil {
				claimFiles[cid] = make(map[string]bool)
			}
			claimFiles[cid][rel] = true
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	out := make(map[string][]string, len(claimFiles))
	for cid, set := range claimFiles {
		list := make([]string, 0, len(set))
		for f := range set {
			list = append(list, f)
		}
		sort.Strings(list)
		out[cid] = list
	}
	return out, nil
}

func relativeSlashPath(baseDir, fullPath string) string {
	if baseDir == "" {
		return filepath.ToSlash(fullPath)
	}
	rel, err := filepath.Rel(baseDir, fullPath)
	if err != nil {
		return filepath.ToSlash(fullPath)
	}
	return filepath.ToSlash(rel)
}

func dedupeAndSortRefs(refs []ClaimReference) []ClaimReference {
	seen := make(map[ClaimReference]bool, len(refs))
	out := make([]ClaimReference, 0, len(refs))
	for _, r := range refs {
		if seen[r] {
			continue
		}
		seen[r] = true
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].File != out[j].File {
			return out[i].File < out[j].File
		}
		return out[i].ScenarioID < out[j].ScenarioID
	})
	return out
}

func compareCaseID(a, b string) int {
	ma := claimStepIDParseRe.FindStringSubmatch(a)
	mb := claimStepIDParseRe.FindStringSubmatch(b)
	if ma == nil || mb == nil {
		return strings.Compare(a, b)
	}
	if ma[1] != mb[1] {
		return strings.Compare(ma[1], mb[1])
	}
	ca, _ := strconv.Atoi(ma[2])
	cb, _ := strconv.Atoi(mb[2])
	if ca != cb {
		if ca < cb {
			return -1
		}
		return 1
	}
	hasA, hasB := ma[3] != "", mb[3] != ""
	if hasA != hasB {
		if !hasA {
			return -1
		}
		return 1
	}
	if hasA {
		sa, _ := strconv.Atoi(ma[3])
		sb, _ := strconv.Atoi(mb[3])
		if sa != sb {
			if sa < sb {
				return -1
			}
			return 1
		}
	}
	return strings.Compare(a, b)
}
