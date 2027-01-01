// Package shards loads, validates, and filters vertical shard manifests
// mapping declarative *.journey.yaml specs into disjoint execution groups.
package shards

import (
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// ManifestSchema is the required schema identifier for shards.yaml manifests.
const ManifestSchema = "kb.journey-shards/v1"

var shardNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
var pluginPackageRe = regexp.MustCompile(`^@kb-labs/[a-z0-9][a-z0-9-]*$`)

// Valid shard tier values.
const (
	TierCore    = "core"
	TierPlugin  = "plugin"
	TierHarness = "harness"
)

// Manifest describes a disjoint partition of *.journey.yaml specs into vertical shards.
type Manifest struct {
	Schema string  `yaml:"schema" json:"schema"`
	Shards []Shard `yaml:"shards" json:"shards"`

	// BaseDir is the directory containing the loaded manifest file.
	BaseDir string `yaml:"-" json:"-"`
}

// Shard defines a named vertical execution shard and its assigned spec paths.
type Shard struct {
	Name        string   `yaml:"name" json:"name"`
	Description string   `yaml:"description,omitempty" json:"description,omitempty"`
	Tier        string   `yaml:"tier,omitempty" json:"tier,omitempty"`
	Plugin      string   `yaml:"plugin,omitempty" json:"plugin,omitempty"`
	Specs       []string `yaml:"specs" json:"specs"`
}

// Load reads, strictly parses, and validates a shard manifest from path.
func Load(path string) (*Manifest, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve shards manifest path %q: %w", path, err)
	}
	raw, err := os.ReadFile(absPath)
	if err != nil {
		return nil, fmt.Errorf("read shards manifest %q: %w", absPath, err)
	}
	m, err := Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	m.BaseDir = filepath.Dir(absPath)
	return m, nil
}

// Parse strictly decodes and validates raw YAML bytes for a shard manifest.
// It rejects unknown fields, invalid schema, duplicate/invalid shard names,
// empty shards, unsafe paths, non-.journey.yaml entries, and duplicate spec
// assignments across or within shards.
func Parse(raw []byte) (*Manifest, error) {
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	dec.KnownFields(true)

	var m Manifest
	if err := dec.Decode(&m); err != nil {
		return nil, fmt.Errorf("decode shards manifest: %w", err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, fmt.Errorf("shards manifest must contain a single YAML document")
	}

	if m.Schema != ManifestSchema {
		return nil, fmt.Errorf("invalid schema %q (expected %q)", m.Schema, ManifestSchema)
	}
	if len(m.Shards) == 0 {
		return nil, fmt.Errorf("shards manifest must define at least one shard")
	}

	seenShards := make(map[string]bool, len(m.Shards))
	seenSpecs := make(map[string]string)
	for i := range m.Shards {
		sh := &m.Shards[i]
		if !shardNameRe.MatchString(sh.Name) {
			return nil, fmt.Errorf("shards[%d].name %q is invalid (must match %s)", i, sh.Name, shardNameRe.String())
		}
		if seenShards[sh.Name] {
			return nil, fmt.Errorf("duplicate shard name %q", sh.Name)
		}
		seenShards[sh.Name] = true

		if sh.Tier != "" && sh.Tier != TierCore && sh.Tier != TierPlugin && sh.Tier != TierHarness {
			return nil, fmt.Errorf("shard %q tier %q is invalid (expected %q, %q, or %q)", sh.Name, sh.Tier, TierCore, TierPlugin, TierHarness)
		}
		if sh.Plugin != "" {
			if sh.Tier != TierPlugin {
				return nil, fmt.Errorf("shard %q sets plugin %q but tier must be %q (got %q)", sh.Name, sh.Plugin, TierPlugin, sh.Tier)
			}
			if !pluginPackageRe.MatchString(sh.Plugin) {
				return nil, fmt.Errorf("shard %q plugin %q is invalid (must match %s)", sh.Name, sh.Plugin, pluginPackageRe.String())
			}
		}

		if len(sh.Specs) == 0 {
			return nil, fmt.Errorf("shard %q must declare at least one spec", sh.Name)
		}

		for j, rawSpec := range sh.Specs {
			norm, err := normalizeSpecPath(rawSpec)
			if err != nil {
				return nil, fmt.Errorf("shard %q specs[%d]: %w", sh.Name, j, err)
			}
			sh.Specs[j] = norm
			if prevShard, exists := seenSpecs[norm]; exists {
				return nil, fmt.Errorf("spec %q is assigned more than once (shards %q and %q)", norm, prevShard, sh.Name)
			}
			seenSpecs[norm] = sh.Name
		}
	}

	return &m, nil
}

func normalizeSpecPath(p string) (string, error) {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return "", fmt.Errorf("spec path must not be empty")
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") {
		return "", fmt.Errorf("spec path %q must be relative to the manifest directory", p)
	}
	cleaned := filepath.ToSlash(filepath.Clean(filepath.FromSlash(trimmed)))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("spec path %q must stay within the manifest directory", p)
	}
	if !strings.HasSuffix(cleaned, ".journey.yaml") {
		return "", fmt.Errorf("spec path %q must end with .journey.yaml", p)
	}
	return cleaned, nil
}

// Names returns shard names in manifest declaration order.
func (m *Manifest) Names() []string {
	out := make([]string, len(m.Shards))
	for i, sh := range m.Shards {
		out[i] = sh.Name
	}
	return out
}

// Lookup returns the shard matching name, or an error listing valid shard names.
func (m *Manifest) Lookup(name string) (Shard, error) {
	trimmed := strings.TrimSpace(name)
	for _, sh := range m.Shards {
		if sh.Name == trimmed {
			cp := sh
			cp.Specs = append([]string(nil), sh.Specs...)
			return cp, nil
		}
	}
	return Shard{}, fmt.Errorf("unknown shard %q (available: %s)", name, strings.Join(m.Names(), ", "))
}

// FilterByTier returns defensive copies of shards matching tier ("all", "", "core", "plugin", or "harness").
func (m *Manifest) FilterByTier(tier string) ([]Shard, error) {
	normalized := strings.ToLower(strings.TrimSpace(tier))
	if normalized == "" || normalized == "all" {
		out := make([]Shard, len(m.Shards))
		for i, sh := range m.Shards {
			cp := sh
			cp.Specs = append([]string(nil), sh.Specs...)
			out[i] = cp
		}
		return out, nil
	}
	if normalized != TierCore && normalized != TierPlugin && normalized != TierHarness {
		return nil, fmt.Errorf("invalid tier %q (expected all, %s, %s, or %s)", tier, TierCore, TierPlugin, TierHarness)
	}
	out := make([]Shard, 0, len(m.Shards))
	for _, sh := range m.Shards {
		if sh.Tier == normalized {
			cp := sh
			cp.Specs = append([]string(nil), sh.Specs...)
			out = append(out, cp)
		}
	}
	return out, nil
}

// ResolveSpecs returns absolute filesystem paths (relative to BaseDir when set)
// for all specs assigned to the named shard, preserving manifest order.
func (m *Manifest) ResolveSpecs(name string) ([]string, error) {
	sh, err := m.Lookup(name)
	if err != nil {
		return nil, err
	}
	out := make([]string, len(sh.Specs))
	for i, rel := range sh.Specs {
		if m.BaseDir != "" {
			out[i] = filepath.Join(m.BaseDir, filepath.FromSlash(rel))
		} else {
			out[i] = filepath.FromSlash(rel)
		}
	}
	return out, nil
}

// SpecDirs returns sorted unique relative parent directories for the specs
// assigned to the named shard (for example, "suites/installer").
func (m *Manifest) SpecDirs(name string) ([]string, error) {
	sh, err := m.Lookup(name)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool)
	var dirs []string
	for _, rel := range sh.Specs {
		d := filepath.ToSlash(filepath.Dir(filepath.FromSlash(rel)))
		if !seen[d] {
			seen[d] = true
			dirs = append(dirs, d)
		}
	}
	sort.Strings(dirs)
	return dirs, nil
}

// DiscoverSpecs recursively finds all *.journey.yaml files under suitesDir,
// returning sorted clean absolute paths.
func DiscoverSpecs(suitesDir string) ([]string, error) {
	absRoot, err := filepath.Abs(suitesDir)
	if err != nil {
		return nil, fmt.Errorf("resolve suites dir %q: %w", suitesDir, err)
	}
	info, err := os.Stat(absRoot)
	if err != nil {
		return nil, fmt.Errorf("stat suites dir %q: %w", absRoot, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("suites path %q is not a directory", absRoot)
	}

	var found []string
	err = filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasSuffix(p, ".journey.yaml") {
			found = append(found, filepath.Clean(p))
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk suites dir %q: %w", absRoot, err)
	}
	sort.Strings(found)
	return found, nil
}

// ValidateCoverage verifies that every *.journey.yaml spec under suitesDir is
// assigned to exactly one shard, and that every spec listed in the manifest
// exists under suitesDir.
func (m *Manifest) ValidateCoverage(suitesDir string) error {
	absSuites, err := filepath.Abs(suitesDir)
	if err != nil {
		return fmt.Errorf("resolve suites dir %q: %w", suitesDir, err)
	}
	absSuites = filepath.Clean(absSuites)

	discovered, err := DiscoverSpecs(absSuites)
	if err != nil {
		return err
	}
	discoveredSet := make(map[string]bool, len(discovered))
	for _, p := range discovered {
		discoveredSet[p] = true
	}

	baseDir := m.BaseDir
	if baseDir == "" {
		baseDir = filepath.Dir(absSuites)
	}
	baseDir, err = filepath.Abs(baseDir)
	if err != nil {
		return fmt.Errorf("resolve manifest base dir %q: %w", baseDir, err)
	}

	assigned := make(map[string]string)
	var (
		duplicates []string
		missing    []string
		outside    []string
	)

	for _, sh := range m.Shards {
		for _, rel := range sh.Specs {
			absSpec := filepath.Clean(filepath.Join(baseDir, filepath.FromSlash(rel)))
			if prev, exists := assigned[absSpec]; exists {
				duplicates = append(duplicates, fmt.Sprintf("%s (shards %q and %q)", rel, prev, sh.Name))
				continue
			}
			assigned[absSpec] = sh.Name

			relToSuites, relErr := filepath.Rel(absSuites, absSpec)
			if relErr != nil || relToSuites == ".." || strings.HasPrefix(relToSuites, ".."+string(os.PathSeparator)) {
				outside = append(outside, fmt.Sprintf("%s (shard %q)", rel, sh.Name))
				continue
			}
			if !discoveredSet[absSpec] {
				missing = append(missing, fmt.Sprintf("%s (shard %q)", rel, sh.Name))
			}
		}
	}

	var orphans []string
	for _, p := range discovered {
		if _, ok := assigned[p]; !ok {
			display := p
			if rel, relErr := filepath.Rel(baseDir, p); relErr == nil {
				display = filepath.ToSlash(rel)
			}
			orphans = append(orphans, display)
		}
	}

	sort.Strings(duplicates)
	sort.Strings(missing)
	sort.Strings(outside)
	sort.Strings(orphans)

	var problems []string
	if len(duplicates) > 0 {
		problems = append(problems, "duplicate spec assignments: "+strings.Join(duplicates, ", "))
	}
	if len(orphans) > 0 {
		problems = append(problems, "unassigned orphan specs: "+strings.Join(orphans, ", "))
	}
	if len(missing) > 0 {
		problems = append(problems, "missing specs referenced by manifest: "+strings.Join(missing, ", "))
	}
	if len(outside) > 0 {
		problems = append(problems, "specs outside suites dir: "+strings.Join(outside, ", "))
	}
	if len(problems) > 0 {
		return fmt.Errorf("shard coverage validation failed: %s", strings.Join(problems, "; "))
	}
	return nil
}
