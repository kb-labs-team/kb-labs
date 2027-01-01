package installer

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

func TestNewReleaseBoundariesSuiteClaimsAllMigratedCases(t *testing.T) {
	suite := NewReleaseBoundariesSuite()
	if suite.Name != "release-boundaries" {
		t.Fatalf("suite.Name = %q, want release-boundaries", suite.Name)
	}
	steps := suite.Steps()
	if len(steps) != 15 {
		t.Fatalf("len(suite.Steps()) = %d, want 15", len(steps))
	}
	pattern := regexp.MustCompile(`^S-37[57]\.[0-9]+$`)
	seen := make(map[string]bool, len(steps))
	for _, step := range steps {
		if len(step.ClaimIDs) != 1 {
			t.Fatalf("step %q claims %v, want exactly 1 claim ID", step.Name, step.ClaimIDs)
		}
		id := step.ClaimIDs[0]
		if !pattern.MatchString(id) {
			t.Fatalf("unexpected claim ID %q in step %q", id, step.Name)
		}
		if seen[id] {
			t.Fatalf("duplicate claim ID %q", id)
		}
		seen[id] = true
	}
}

func TestFindCandidateRepoRoot(t *testing.T) {
	t.Run("prefers KB_JOURNEY_REPO_ROOT when workspace marker exists", func(t *testing.T) {
		root := t.TempDir()
		if err := os.WriteFile(filepath.Join(root, "pnpm-workspace.yaml"), []byte("packages: []\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("KB_JOURNEY_REPO_ROOT", root)
		t.Setenv("GITHUB_WORKSPACE", "")
		if got := findCandidateRepoRoot(); got != filepath.Clean(root) {
			t.Fatalf("findCandidateRepoRoot() = %q, want %q", got, filepath.Clean(root))
		}
	})

	t.Run("uses GITHUB_WORKSPACE when KB_JOURNEY_REPO_ROOT unset", func(t *testing.T) {
		root := t.TempDir()
		if err := os.WriteFile(filepath.Join(root, "pnpm-workspace.yaml"), []byte("packages: []\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("KB_JOURNEY_REPO_ROOT", "")
		t.Setenv("GITHUB_WORKSPACE", root)
		if got := findCandidateRepoRoot(); got != filepath.Clean(root) {
			t.Fatalf("findCandidateRepoRoot() = %q, want %q", got, filepath.Clean(root))
		}
	})

	t.Run("walks up from working directory to pnpm-workspace.yaml", func(t *testing.T) {
		root := t.TempDir()
		if resolved, err := filepath.EvalSymlinks(root); err == nil {
			root = resolved
		}
		sub := filepath.Join(root, "a", "b", "c")
		if err := os.MkdirAll(sub, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "pnpm-workspace.yaml"), []byte("packages: []\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		origWD, err := os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chdir(origWD) })
		if err := os.Chdir(sub); err != nil {
			t.Fatal(err)
		}
		t.Setenv("KB_JOURNEY_REPO_ROOT", "")
		t.Setenv("GITHUB_WORKSPACE", "")
		if got := findCandidateRepoRoot(); got != filepath.Clean(root) {
			t.Fatalf("findCandidateRepoRoot() = %q, want %q", got, filepath.Clean(root))
		}
	})
}
