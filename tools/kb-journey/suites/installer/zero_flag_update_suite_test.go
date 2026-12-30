package installer

import "testing"

func TestNewZeroFlagUpdateSuiteRegistersAllS468Steps(t *testing.T) {
	suite := NewZeroFlagUpdateSuite(ZeroFlagUpdateConfig{})
	steps := suite.Steps()
	if got := len(steps); got != 12 {
		t.Fatalf("expected 12 steps, got %d", got)
	}
	want := []string{
		"S-468.1", "S-468.2", "S-468.3", "S-468.4", "S-468.5", "S-468.6",
		"S-468.7", "S-468.8", "S-468.9", "S-468.10", "S-468.11", "S-468.12",
	}
	for i, step := range steps {
		if len(step.ClaimIDs) != 1 || step.ClaimIDs[0] != want[i] {
			t.Fatalf("step %d claimIDs=%v, want [%s]", i, step.ClaimIDs, want[i])
		}
	}
}
