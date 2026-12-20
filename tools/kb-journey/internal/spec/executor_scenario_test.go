package spec

import (
	"context"
	"strings"
	"testing"
)

func testMultiScenarioSpec(t *testing.T) *JourneySpec {
	t.Helper()
	yamlSpec := `schema: kb.journey-spec/v1
name: multi-scenario
scenarios:
  - id: s1
    name: First scenario
    cases:
      - S-001.1
    steps:
      - id: step-1
        name: Hit first
        http:
          method: GET
          url: http://127.0.0.1:9999/one
        expect:
          status: 200
  - id: s2
    name: Second scenario
    cases:
      - S-002.1
    steps:
      - id: step-2
        name: Hit second
        http:
          method: GET
          url: http://127.0.0.1:9999/two
        expect:
          status: 200
  - id: s3
    name: Third scenario
    cases:
      - S-003.1
    steps:
      - id: step-3
        name: Hit third
        http:
          method: GET
          url: http://127.0.0.1:9999/three
        expect:
          status: 200
`
	sp, _, err := ParseAndValidateSpec("multi.journey.yaml", []byte(yamlSpec), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}
	return sp
}

func capturedURLs(inputs []map[string]any) []string {
	out := make([]string, 0, len(inputs))
	for _, in := range inputs {
		if u, ok := in["url"].(string); ok {
			out = append(out, u)
		}
	}
	return out
}

func TestExecutorScenarioSelection(t *testing.T) {
	t.Run("single scenario executes only matching scenario", func(t *testing.T) {
		sp := testMultiScenarioSpec(t)
		origLen := len(sp.Scenarios)
		capExec := &captureExecutor{out: map[string]any{"status": 200}}
		exec := &Executor{
			Primitives:  capExec,
			ScenarioIDs: []string{"s2"},
		}
		res, err := exec.RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if !res.Passed {
			t.Fatalf("expected pass, got report=%+v", res.Report)
		}
		urls := capturedURLs(capExec.inputs)
		if len(urls) != 1 || urls[0] != "http://127.0.0.1:9999/two" {
			t.Fatalf("expected only /two executed, got %v", urls)
		}
		if len(sp.Scenarios) != origLen || sp.Scenarios[0].ID != "s1" || sp.Scenarios[1].ID != "s2" || sp.Scenarios[2].ID != "s3" {
			t.Fatalf("sp.Scenarios was mutated: %+v", sp.Scenarios)
		}
	})

	t.Run("multiple scenarios trim dedupe and preserve spec order", func(t *testing.T) {
		sp := testMultiScenarioSpec(t)
		capExec := &captureExecutor{out: map[string]any{"status": 200}}
		exec := &Executor{
			Primitives:  capExec,
			ScenarioIDs: []string{" s3 ", "", "s1", "s3", "  "},
		}
		res, err := exec.RunSpec(context.Background(), sp, nil)
		if err != nil {
			t.Fatalf("RunSpec: %v", err)
		}
		if !res.Passed {
			t.Fatalf("expected pass, got report=%+v", res.Report)
		}
		urls := capturedURLs(capExec.inputs)
		want := []string{"http://127.0.0.1:9999/one", "http://127.0.0.1:9999/three"}
		if len(urls) != len(want) || urls[0] != want[0] || urls[1] != want[1] {
			t.Fatalf("expected %v, got %v", want, urls)
		}
		if len(sp.Scenarios) != 3 {
			t.Fatalf("sp.Scenarios was mutated: len=%d", len(sp.Scenarios))
		}
	})

	t.Run("unknown scenario ID fails fast listing available IDs", func(t *testing.T) {
		sp := testMultiScenarioSpec(t)
		capExec := &captureExecutor{out: map[string]any{"status": 200}}
		exec := &Executor{
			Primitives:  capExec,
			ScenarioIDs: []string{"s1", "does-not-exist"},
		}
		_, err := exec.RunSpec(context.Background(), sp, nil)
		if err == nil {
			t.Fatal("expected error for unknown scenario ID, got nil")
		}
		msg := err.Error()
		for _, want := range []string{"does-not-exist", "s1", "s2", "s3"} {
			if !strings.Contains(msg, want) {
				t.Errorf("error %q missing %q", msg, want)
			}
		}
		if len(capExec.inputs) != 0 {
			t.Fatalf("expected 0 primitive calls on unknown scenario ID, got %d", len(capExec.inputs))
		}
	})

	t.Run("empty and whitespace scenario filter runs all scenarios", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			ids  []string
		}{
			{name: "nil", ids: nil},
			{name: "empty slice", ids: []string{}},
			{name: "whitespace entries", ids: []string{"", "   "}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				sp := testMultiScenarioSpec(t)
				capExec := &captureExecutor{out: map[string]any{"status": 200}}
				exec := &Executor{
					Primitives:  capExec,
					ScenarioIDs: tc.ids,
				}
				res, err := exec.RunSpec(context.Background(), sp, nil)
				if err != nil {
					t.Fatalf("RunSpec: %v", err)
				}
				if !res.Passed {
					t.Fatalf("expected pass, got report=%+v", res.Report)
				}
				urls := capturedURLs(capExec.inputs)
				if len(urls) != 3 {
					t.Fatalf("expected all 3 scenarios executed, got %v", urls)
				}
			})
		}
	})
}
