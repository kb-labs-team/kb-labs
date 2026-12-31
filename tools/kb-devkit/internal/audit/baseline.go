package audit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
)

// DefaultBaselinePath is the default workspace-relative audit baseline file.
const DefaultBaselinePath = ".kb/devkit-audit-baseline.json"

// BaselineVersion is the schema version for persisted audit baseline files.
const BaselineVersion = 1

// BaselineEntry represents a single suppressed pre-existing audit finding.
type BaselineEntry struct {
	Fingerprint string `json:"fingerprint"`
	ID          string `json:"id"`
	Detector    string `json:"detector"`
	Target      string `json:"target"`
	Message     string `json:"message"`
}

// BaselineFile stores known pre-existing governance audit debt in a shrink-only format.
type BaselineFile struct {
	Version int             `json:"version"`
	Entries []BaselineEntry `json:"entries"`
}

// LoadBaseline reads and validates a JSON baseline file from disk.
func LoadBaseline(path string) (*BaselineFile, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read audit baseline %s: %w", path, err)
	}
	var base BaselineFile
	if err := json.Unmarshal(data, &base); err != nil {
		return nil, fmt.Errorf("parse audit baseline %s: %w", path, err)
	}
	if base.Entries == nil {
		base.Entries = []BaselineEntry{}
	}
	return &base, nil
}

// ApplyBaseline marks findings matching a baseline entry as baselined and returns
// the sorted list of stale entry fingerprints no longer present among findings.
// Only entries belonging to selectedDetectors are eligible to be marked stale so
// partial runs (--only / --exclude) never falsely report unselected detectors.
func ApplyBaseline(findings []Finding, base *BaselineFile, selectedDetectors []string) []string {
	if base == nil || len(base.Entries) == 0 {
		return []string{}
	}

	selected := make(map[string]bool, len(selectedDetectors))
	for _, id := range selectedDetectors {
		selected[id] = true
	}

	known := make(map[string]struct{}, len(base.Entries))
	for _, entry := range base.Entries {
		if entry.Fingerprint != "" {
			known[entry.Fingerprint] = struct{}{}
		}
	}

	matched := make(map[string]bool, len(known))
	for i := range findings {
		fp := findings[i].Fingerprint
		if _, ok := known[fp]; ok {
			findings[i].Baselined = true
			matched[fp] = true
		}
	}

	stale := make([]string, 0)
	seenStale := make(map[string]bool)
	for _, entry := range base.Entries {
		if entry.Fingerprint == "" || matched[entry.Fingerprint] || seenStale[entry.Fingerprint] {
			continue
		}
		if len(selected) > 0 && !selected[entry.Detector] {
			continue
		}
		seenStale[entry.Fingerprint] = true
		stale = append(stale, entry.Fingerprint)
	}
	sort.Strings(stale)
	return stale
}

// PruneBaseline removes the given stale entry fingerprints from existing without
// ever adding new findings (shrink-only).
func PruneBaseline(existing *BaselineFile, stale []string) *BaselineFile {
	staleSet := make(map[string]bool, len(stale))
	for _, fp := range stale {
		staleSet[fp] = true
	}
	entries := make([]BaselineEntry, 0, len(existing.Entries))
	for _, entry := range existing.Entries {
		if staleSet[entry.Fingerprint] {
			continue
		}
		entries = append(entries, entry)
	}
	sortBaselineEntries(entries)
	return &BaselineFile{
		Version: BaselineVersion,
		Entries: entries,
	}
}

// BuildBaseline constructs a deterministic BaselineFile from findings.
// If existing is non-nil and selectedDetectors does not contain every detector,
// entries for unselected detectors are preserved.
func BuildBaseline(findings []Finding, existing *BaselineFile, selectedDetectors []string) *BaselineFile {
	selected := make(map[string]bool, len(selectedDetectors))
	for _, id := range selectedDetectors {
		selected[id] = true
	}

	byFP := make(map[string]BaselineEntry, len(findings))
	if existing != nil {
		for _, entry := range existing.Entries {
			if entry.Fingerprint == "" {
				continue
			}
			if !selected[entry.Detector] {
				byFP[entry.Fingerprint] = entry
			}
		}
	}

	for _, f := range findings {
		byFP[f.Fingerprint] = BaselineEntry{
			Fingerprint: f.Fingerprint,
			ID:          f.ID,
			Detector:    f.Detector,
			Target:      f.Target,
			Message:     f.Message,
		}
	}

	entries := make([]BaselineEntry, 0, len(byFP))
	for _, entry := range byFP {
		entries = append(entries, entry)
	}
	sortBaselineEntries(entries)

	return &BaselineFile{
		Version: BaselineVersion,
		Entries: entries,
	}
}

func sortBaselineEntries(entries []BaselineEntry) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Detector != entries[j].Detector {
			return entries[i].Detector < entries[j].Detector
		}
		if entries[i].ID != entries[j].ID {
			return entries[i].ID < entries[j].ID
		}
		if entries[i].Target != entries[j].Target {
			return entries[i].Target < entries[j].Target
		}
		return entries[i].Fingerprint < entries[j].Fingerprint
	})
}

// SaveBaseline writes a BaselineFile deterministically to disk.
func SaveBaseline(path string, base *BaselineFile) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create baseline directory for %s: %w", path, err)
	}
	data, err := json.MarshalIndent(base, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal audit baseline: %w", err)
	}
	data = append(data, '\n')
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return fmt.Errorf("write audit baseline %s: %w", path, err)
	}
	return nil
}
