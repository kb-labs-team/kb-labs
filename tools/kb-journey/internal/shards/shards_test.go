package shards

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestRepoShardsManifestCoversEverySuiteExactlyOnce(t *testing.T) {
	manifestPath := filepath.Join("..", "..", "shards.yaml")
	suitesDir := filepath.Join("..", "..", "suites")

	m, err := Load(manifestPath)
	if err != nil {
		t.Fatalf("Load(%s) failed: %v", manifestPath, err)
	}
	if err := m.ValidateCoverage(suitesDir); err != nil {
		t.Fatalf("ValidateCoverage(%s) failed: %v", suitesDir, err)
	}

	// Verify exact disjoint count against discovered specs.
	discovered, err := DiscoverSpecs(suitesDir)
	if err != nil {
		t.Fatalf("DiscoverSpecs failed: %v", err)
	}
	if len(discovered) == 0 {
		t.Fatalf("expected at least one discovered *.journey.yaml spec")
	}
	seen := make(map[string]string)
	for _, sh := range m.Shards {
		for _, spec := range sh.Specs {
			if prev, exists := seen[spec]; exists {
				t.Fatalf("spec %q appears in both shard %q and shard %q", spec, prev, sh.Name)
			}
			seen[spec] = sh.Name
		}
	}
	if len(seen) != len(discovered) {
		t.Fatalf("manifest assigns %d specs, but suites/ contains %d", len(seen), len(discovered))
	}

	// Verify deterministic shard names list.
	wantNames := []string{
		"foundation",
		"platform",
		"platform-cli",
		"auth-secured",
		"auth-secured-quotas",
		"marketplace",
		"marketplace-trust",
		"runtime-mcp",
		"runtime-workflows",
		"studio-live-agents",
		"studio-live-ui",
		"studio-live-ui-extended",
		"foreign-repo-smoke",
		"plugin-mind",
		"plugin-commit",
		"plugin-agents",
		"plugin-release",
		"plugin-analytics",
		"plugin-ops",
		"plugin-finops",
		"workspace-harnesses",
	}
	if got := m.Names(); !reflect.DeepEqual(got, wantNames) {
		t.Fatalf("shard names mismatch: got %v, want %v", got, wantNames)
	}

	coreShards, err := m.FilterByTier(TierCore)
	if err != nil {
		t.Fatalf("FilterByTier(core) failed: %v", err)
	}
	if len(coreShards) != 13 {
		t.Fatalf("expected 13 core shards, got %d: %+v", len(coreShards), coreShards)
	}
	pluginShards, err := m.FilterByTier(TierPlugin)
	if err != nil {
		t.Fatalf("FilterByTier(plugin) failed: %v", err)
	}
	if len(pluginShards) != 7 || pluginShards[0].Name != "plugin-mind" || pluginShards[0].Plugin != "@kb-labs/mind" {
		t.Fatalf("unexpected plugin shards: %+v", pluginShards)
	}
	harnessShards, err := m.FilterByTier(TierHarness)
	if err != nil {
		t.Fatalf("FilterByTier(harness) failed: %v", err)
	}
	if len(harnessShards) != 1 || harnessShards[0].Name != "workspace-harnesses" || len(harnessShards[0].Specs) != 6 {
		t.Fatalf("unexpected harness shards: %+v", harnessShards)
	}
	if _, err := m.FilterByTier("unknown"); err == nil {
		t.Fatalf("expected FilterByTier(unknown) to fail")
	}
}

func TestLookupUnknownShardFailsLoudly(t *testing.T) {
	m, err := Parse([]byte(`
schema: kb.journey-shards/v1
shards:
  - name: alpha
    specs:
      - suites/alpha/a.journey.yaml
  - name: beta
    specs:
      - suites/beta/b.journey.yaml
`))
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}

	sh, err := m.Lookup("alpha")
	if err != nil {
		t.Fatalf("Lookup(alpha) failed: %v", err)
	}
	if sh.Name != "alpha" || !reflect.DeepEqual(sh.Specs, []string{"suites/alpha/a.journey.yaml"}) {
		t.Fatalf("unexpected shard: %+v", sh)
	}

	// Returned slice must be defensive copy.
	sh.Specs[0] = "mutated.journey.yaml"
	again, err := m.Lookup("alpha")
	if err != nil || again.Specs[0] != "suites/alpha/a.journey.yaml" {
		t.Fatalf("Lookup returned mutable slice reference: %+v (err=%v)", again, err)
	}

	_, err = m.Lookup("nonexistent")
	if err == nil {
		t.Fatalf("expected Lookup(nonexistent) to fail")
	}
	if !strings.Contains(err.Error(), "nonexistent") || !strings.Contains(err.Error(), "alpha, beta") {
		t.Fatalf("expected error to include unknown name and available shards, got: %v", err)
	}
}

func TestParseRejectsInvalidManifests(t *testing.T) {
	tests := []struct {
		name    string
		yaml    string
		wantErr string
	}{
		{
			name:    "wrong schema",
			yaml:    "schema: wrong/v1\nshards:\n  - name: a\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "invalid schema",
		},
		{
			name:    "unknown field",
			yaml:    "schema: kb.journey-shards/v1\nextra: true\nshards:\n  - name: a\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "field extra not found",
		},
		{
			name:    "no shards",
			yaml:    "schema: kb.journey-shards/v1\nshards: []\n",
			wantErr: "at least one shard",
		},
		{
			name:    "invalid shard name",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: Bad_Name\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "is invalid",
		},
		{
			name:    "duplicate shard name",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: dup\n    specs: [suites/a/x.journey.yaml]\n  - name: dup\n    specs: [suites/b/y.journey.yaml]\n",
			wantErr: "duplicate shard name",
		},
		{
			name:    "empty specs",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: empty\n    specs: []\n",
			wantErr: "at least one spec",
		},
		{
			name:    "duplicate spec across shards",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    specs: [suites/x/one.journey.yaml]\n  - name: b\n    specs: [suites/x/one.journey.yaml]\n",
			wantErr: "assigned more than once",
		},
		{
			name:    "duplicate spec within shard via unclean path",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    specs: [suites/x/one.journey.yaml, ./suites/x/../x/one.journey.yaml]\n",
			wantErr: "assigned more than once",
		},
		{
			name:    "parent traversal rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    specs: [../outside.journey.yaml]\n",
			wantErr: "must stay within",
		},
		{
			name:    "absolute path rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    specs: [/abs/one.journey.yaml]\n",
			wantErr: "must be relative",
		},
		{
			name:    "non journey yaml rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    specs: [steps/auth-login.step.yaml]\n",
			wantErr: "must end with .journey.yaml",
		},
		{
			name:    "invalid tier rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    tier: experimental\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "tier \"experimental\" is invalid",
		},
		{
			name:    "plugin on core shard rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    tier: core\n    plugin: \"@kb-labs/mind\"\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "tier must be \"plugin\"",
		},
		{
			name:    "invalid plugin package name rejected",
			yaml:    "schema: kb.journey-shards/v1\nshards:\n  - name: a\n    tier: plugin\n    plugin: \"mind\"\n    specs: [suites/a/x.journey.yaml]\n",
			wantErr: "plugin \"mind\" is invalid",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse([]byte(tc.yaml))
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got %q", tc.wantErr, err.Error())
			}
		})
	}
}

func TestValidateCoverageDetectsOrphansMissingAndOutside(t *testing.T) {
	root := t.TempDir()
	suitesDir := filepath.Join(root, "suites")
	writeFile(t, filepath.Join(suitesDir, "a", "one.journey.yaml"))
	writeFile(t, filepath.Join(suitesDir, "b", "orphan.journey.yaml"))
	writeFile(t, filepath.Join(root, "other", "outside.journey.yaml"))

	manifestPath := filepath.Join(root, "shards.yaml")
	content := `schema: kb.journey-shards/v1
shards:
  - name: first
    specs:
      - suites/a/one.journey.yaml
      - suites/a/missing.journey.yaml
      - other/outside.journey.yaml
`
	if err := os.WriteFile(manifestPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	m, err := Load(manifestPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}

	err = m.ValidateCoverage(suitesDir)
	if err == nil {
		t.Fatalf("expected ValidateCoverage to fail")
	}
	for _, want := range []string{
		"unassigned orphan specs: suites/b/orphan.journey.yaml",
		"missing specs referenced by manifest: suites/a/missing.journey.yaml",
		"specs outside suites dir: other/outside.journey.yaml",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("expected error to contain %q, got: %v", want, err)
		}
	}
}

func TestResolveSpecsAndSpecDirsDeterministic(t *testing.T) {
	root := t.TempDir()
	manifestPath := filepath.Join(root, "shards.yaml")
	content := `schema: kb.journey-shards/v1
shards:
  - name: platform
    specs:
      - suites/projects/multi.journey.yaml
      - suites/cli/help.journey.yaml
      - suites/projects/worktree.journey.yaml
`
	if err := os.WriteFile(manifestPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	m, err := Load(manifestPath)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}

	resolved, err := m.ResolveSpecs("platform")
	if err != nil {
		t.Fatalf("ResolveSpecs failed: %v", err)
	}
	wantResolved := []string{
		filepath.Join(root, "suites", "projects", "multi.journey.yaml"),
		filepath.Join(root, "suites", "cli", "help.journey.yaml"),
		filepath.Join(root, "suites", "projects", "worktree.journey.yaml"),
	}
	if !reflect.DeepEqual(resolved, wantResolved) {
		t.Fatalf("ResolveSpecs mismatch: got %v, want %v", resolved, wantResolved)
	}

	dirs, err := m.SpecDirs("platform")
	if err != nil {
		t.Fatalf("SpecDirs failed: %v", err)
	}
	wantDirs := []string{"suites/cli", "suites/projects"}
	if !reflect.DeepEqual(dirs, wantDirs) {
		t.Fatalf("SpecDirs mismatch: got %v, want %v", dirs, wantDirs)
	}
}

func writeFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte("schema: kb.journey-spec/v1\n"), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
