package cases

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// nonEvidenceDirs are subdirectories written by kb-journey that hold raw
// artifacts, failure diagnostic bundles, or host dossiers rather than
// kb.qa-case-run/v3 evidence records.
var nonEvidenceDirs = map[string]bool{
	"qa-evidence":  true,
	"diag":         true,
	"host-dossier": true,
}

// EvidenceSummary reports the aggregated result of verifying all
// kb.qa-case-run/v3 evidence files inside a shard report directory.
//
// Note: kb.qa-case-run/v3 only allows claim statuses "PASS" and "FAIL"
// (skipped specs are omitted by producers rather than emitted as claims),
// so there is no Skipped counter.
type EvidenceSummary struct {
	Files       int      `json:"files"`
	TotalClaims int      `json:"totalClaims"`
	Passed      int      `json:"passed"`
	Failed      int      `json:"failed"`
	CaseIDs     []string `json:"caseIds"`
	FilePaths   []string `json:"filePaths"`
}

// VerifyShardEvidence recursively scans reportDir for kb.qa-case-run/v3
// evidence JSON files and fails closed if:
//   - reportDir does not exist, cannot be read, or is not a directory
//   - zero kb.qa-case-run/v3 evidence files are found
//   - any candidate JSON file cannot be read, fails to parse, violates the
//     strict kb.qa-case-run/v3 schema, or has invalid/mismatched evidence refs
//   - any evidence file records zero claims (or total claims == 0), so a
//     vacuous run cannot pass silently
//   - any claim has status "FAIL" or any status other than "PASS"
//
// Artifact subdirectories (qa-evidence, diag, host-dossier) and sibling
// service-journey.json (kb.service-journey/v1) wrappers written by kb-journey
// are skipped. When an error is returned, EvidenceSummary still contains
// counts collected from files that parsed successfully.
func VerifyShardEvidence(reportDir string) (EvidenceSummary, error) {
	var summary EvidenceSummary
	trimmed := strings.TrimSpace(reportDir)
	if trimmed == "" {
		return summary, errors.New("report directory path is required")
	}

	info, err := os.Stat(trimmed)
	if err != nil {
		return summary, fmt.Errorf("stat report directory %q: %w", trimmed, err)
	}
	if !info.IsDir() {
		return summary, fmt.Errorf("report path %q is not a directory", trimmed)
	}

	var candidates []string
	walkErr := filepath.WalkDir(trimmed, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if path != trimmed && nonEvidenceDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".json") {
			return nil
		}
		if name == "service-journey.json" {
			return nil
		}
		candidates = append(candidates, path)
		return nil
	})
	if walkErr != nil {
		return summary, fmt.Errorf("scan report directory %q: %w", trimmed, walkErr)
	}

	if len(candidates) == 0 {
		return summary, fmt.Errorf("no %s evidence files found in %q", CaseRunSchema, trimmed)
	}

	sort.Strings(candidates)

	caseIDSet := make(map[string]struct{})
	var problems []error

	for _, fullPath := range candidates {
		relPath := fullPath
		if rel, err := filepath.Rel(trimmed, fullPath); err == nil {
			relPath = filepath.ToSlash(rel)
		}

		data, err := os.ReadFile(fullPath)
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: read evidence file: %w", relPath, err))
			continue
		}

		parsed, err := ValidateCaseRunRawJSON(data, filepath.Dir(fullPath))
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: invalid %s evidence: %w", relPath, CaseRunSchema, err))
			continue
		}

		summary.Files++
		summary.FilePaths = append(summary.FilePaths, relPath)

		if len(parsed.Claims) == 0 {
			problems = append(problems, fmt.Errorf("%s: evidence file contains 0 claims (runId=%q)", relPath, parsed.RunID))
			continue
		}

		var failingInFile []string
		for _, claim := range parsed.Claims {
			summary.TotalClaims++
			caseIDSet[claim.ClaimID] = struct{}{}
			switch claim.Status {
			case "PASS":
				summary.Passed++
			case "FAIL":
				summary.Failed++
				failingInFile = append(failingInFile, claim.ClaimID)
			default:
				summary.Failed++
				failingInFile = append(failingInFile, fmt.Sprintf("%s(status=%s)", claim.ClaimID, claim.Status))
			}
		}

		if len(failingInFile) > 0 {
			sort.Strings(failingInFile)
			problems = append(problems, fmt.Errorf("%s: failing claim(s): %s (runId=%q)", relPath, strings.Join(failingInFile, ", "), parsed.RunID))
		}
	}

	if len(caseIDSet) > 0 {
		summary.CaseIDs = make([]string, 0, len(caseIDSet))
		for id := range caseIDSet {
			summary.CaseIDs = append(summary.CaseIDs, id)
		}
		sort.Strings(summary.CaseIDs)
	}

	if summary.Files == 0 && len(problems) == 0 {
		return summary, fmt.Errorf("no %s evidence files found in %q", CaseRunSchema, trimmed)
	}
	if summary.TotalClaims == 0 && len(problems) == 0 {
		return summary, fmt.Errorf("total claims is 0 across %d %s evidence file(s) in %q", summary.Files, CaseRunSchema, trimmed)
	}
	if len(problems) > 0 {
		return summary, errors.Join(problems...)
	}

	return summary, nil
}
