package installer

import (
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
