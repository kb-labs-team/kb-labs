// Package audit implements read-only workspace governance auditing for kb-devkit.
package audit

import (
	"crypto/sha256"
	"fmt"
	"sort"
	"strings"
)

// Fixed canonical detector IDs and execution order.
const (
	DetectorDeadChecks       = "dead-checks"
	DetectorUncoveredSurface = "uncovered-surface"
	DetectorZoneDrift        = "zone-drift"
	DetectorCISemantics      = "ci-semantics"
)

// Canonical severity levels.
const (
	SeverityError   = "error"
	SeverityWarning = "warning"
	SeverityInfo    = "info"
)

// Canonical detector statuses.
const (
	StatusError   = "error"
	StatusWarning = "warning"
	StatusClean   = "clean"
)

// AllDetectors lists every registered detector in canonical output order.
var AllDetectors = []string{
	DetectorDeadChecks,
	DetectorUncoveredSurface,
	DetectorZoneDrift,
	DetectorCISemantics,
}

// Finding represents a single governance audit finding.
type Finding struct {
	ID          string `json:"id"`
	Detector    string `json:"detector"`
	Severity    string `json:"severity"`
	Target      string `json:"target"`
	File        string `json:"file,omitempty"`
	Line        int    `json:"line,omitempty"`
	Message     string `json:"message"`
	Fix         string `json:"fix,omitempty"`
	Fingerprint string `json:"fingerprint"`
	Baselined   bool   `json:"baselined"`
}

// DetectorReport aggregates findings and status for a single detector.
type DetectorReport struct {
	ID        string    `json:"id"`
	Status    string    `json:"status"`
	Errors    int       `json:"errors"`
	Warnings  int       `json:"warnings"`
	Info      int       `json:"info"`
	Baselined int       `json:"baselined"`
	Findings  []Finding `json:"findings"`
}

// Summary aggregates active (non-baselined) counts across the report.
type Summary struct {
	Total          int            `json:"total"`
	Errors         int            `json:"errors"`
	Warnings       int            `json:"warnings"`
	Info           int            `json:"info"`
	Baselined      int            `json:"baselined"`
	StaleBaseline  int            `json:"staleBaseline"`
	DetectorsTotal int            `json:"detectorsTotal"`
	DetectorsClean int            `json:"detectorsClean"`
	ByDetector     map[string]int `json:"byDetector"`
}

// Report is the canonical payload emitted by `kb-devkit audit --json`.
type Report struct {
	OK                   bool             `json:"ok"`
	Strict               bool             `json:"strict"`
	BaselinePath         string           `json:"baselinePath"`
	Detectors            []DetectorReport `json:"detectors"`
	Findings             []Finding        `json:"findings"`
	StaleBaselineEntries []string         `json:"staleBaselineEntries"`
	Summary              Summary          `json:"summary"`
}

// ComputeFingerprint builds a stable line-independent sha256 fingerprint.
func ComputeFingerprint(detector, id, target, file string) string {
	h := sha256.Sum256([]byte(detector + "\x00" + id + "\x00" + target + "\x00" + file))
	return fmt.Sprintf("sha256:%x", h)
}

func newFinding(detector, id, severity, target, file string, line int, message, fix string) Finding {
	file = strings.ReplaceAll(file, "\\", "/")
	target = strings.ReplaceAll(target, "\\", "/")
	return Finding{
		ID:          id,
		Detector:    detector,
		Severity:    severity,
		Target:      target,
		File:        file,
		Line:        line,
		Message:     message,
		Fix:         fix,
		Fingerprint: ComputeFingerprint(detector, id, target, file),
	}
}

// ResolveDetectors validates and filters detector IDs while preserving canonical order.
func ResolveDetectors(only, exclude []string) ([]string, error) {
	known := make(map[string]bool, len(AllDetectors))
	for _, id := range AllDetectors {
		known[id] = true
	}

	onlySet := make(map[string]bool)
	for _, raw := range only {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if !known[id] {
			return nil, fmt.Errorf("unknown audit detector %q (valid: %s)", id, strings.Join(AllDetectors, ", "))
		}
		onlySet[id] = true
	}

	excludeSet := make(map[string]bool)
	for _, raw := range exclude {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if !known[id] {
			return nil, fmt.Errorf("unknown audit detector %q (valid: %s)", id, strings.Join(AllDetectors, ", "))
		}
		excludeSet[id] = true
	}

	selected := make([]string, 0, len(AllDetectors))
	for _, id := range AllDetectors {
		if len(onlySet) > 0 && !onlySet[id] {
			continue
		}
		if excludeSet[id] {
			continue
		}
		selected = append(selected, id)
	}
	if len(selected) == 0 {
		return nil, fmt.Errorf("no audit detectors selected after applying --only/--exclude")
	}
	return selected, nil
}

func sortFindings(findings []Finding) {
	detectorOrder := make(map[string]int, len(AllDetectors))
	for i, id := range AllDetectors {
		detectorOrder[id] = i
	}
	sort.Slice(findings, func(i, j int) bool {
		if di, dj := detectorOrder[findings[i].Detector], detectorOrder[findings[j].Detector]; di != dj {
			return di < dj
		}
		if findings[i].Severity != findings[j].Severity {
			return severityRank(findings[i].Severity) < severityRank(findings[j].Severity)
		}
		if findings[i].ID != findings[j].ID {
			return findings[i].ID < findings[j].ID
		}
		if findings[i].File != findings[j].File {
			return findings[i].File < findings[j].File
		}
		if findings[i].Line != findings[j].Line {
			return findings[i].Line < findings[j].Line
		}
		if findings[i].Target != findings[j].Target {
			return findings[i].Target < findings[j].Target
		}
		return findings[i].Fingerprint < findings[j].Fingerprint
	})
}

func severityRank(severity string) int {
	switch severity {
	case SeverityError:
		return 0
	case SeverityWarning:
		return 1
	case SeverityInfo:
		return 2
	default:
		return 3
	}
}
