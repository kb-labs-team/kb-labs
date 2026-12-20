// Package guard enforces honesty and uniqueness invariants across tools/kb-journey/suites/.
package guard_test

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/spec"
)

var (
	caseStepClaimRe = regexp.MustCompile(`\b(?:S|PC)-\d+\.\d+\b`)
	goClaimCallRe   = regexp.MustCompile(`(?:suite\.(?:Flow|Step)\([^)]*\[\]string\{([^}]*)\})`)
	fakeMarkerRe    = regexp.MustCompile(`\b(?:fakePlatformState|newFakePlatformState|TestFakeWizardHelperProcess|fakeSnapshot|installerDiagError|loadRegistryStrict|resolveProjectForCommand|workflowStore|workflowRun|activityRoot)\b`)
	realHarnessRe   = regexp.MustCompile(`\b(?:exec\.Command|exec\.CommandContext|host\.NewSession|pty\.Start)\b`)
)

func suitesRootDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "suites"))
}

func stepsRootDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "steps"))
}

type fakeSimulatorFinding struct {
	file    string
	markers []string
	claims  []string
}

func scanFakeSimulators(suitesDir string) ([]fakeSimulatorFinding, error) {
	var findings []fakeSimulatorFinding
	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		src := string(raw)
		claims := uniqueSorted(caseStepClaimRe.FindAllString(src, -1))
		if len(claims) == 0 {
			return nil
		}
		markers := uniqueSorted(fakeMarkerRe.FindAllString(src, -1))
		// Fail whenever a Go suite file claims S-###.n / PC-###.n while defining
		// fake/mock platform or workflow state, or without executing any real binary/harness.
		hasRealHarness := realHarnessRe.MatchString(src)
		if len(markers) > 0 || !hasRealHarness {
			rel, _ := filepath.Rel(suitesDir, path)
			findings = append(findings, fakeSimulatorFinding{
				file:    filepath.ToSlash(rel),
				markers: markers,
				claims:  claims,
			})
		}
		return nil
	})
	return findings, err
}

func scanDuplicateSuiteClaims(suitesDir, stepsDir string) (map[string][]string, error) {
	refs := make(map[string][]string)

	// 1. Collect declarative YAML scenario claims.
	err := filepath.WalkDir(suitesDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(suitesDir, path)
		relSlash := filepath.ToSlash(rel)

		switch {
		case strings.HasSuffix(d.Name(), ".journey.yaml"):
			sp, _, parseErr := spec.LoadAndValidateSpec(path, stepsDir)
			if parseErr != nil {
				return fmt.Errorf("parse %s: %w", relSlash, parseErr)
			}
			for _, sc := range sp.Scenarios {
				seen := make(map[string]bool)
				for _, cid := range sc.Cases {
					seen[cid] = true
				}
				for _, st := range sc.Steps {
					for _, cid := range st.Cases {
						seen[cid] = true
					}
				}
				for cid := range seen {
					if caseStepClaimRe.MatchString(cid) {
						refs[cid] = append(refs[cid], relSlash+"#"+sc.ID)
					}
				}
			}
		case strings.HasSuffix(d.Name(), "_test.go"):
			raw, readErr := os.ReadFile(path)
			if readErr != nil {
				return readErr
			}
			for _, m := range goClaimCallRe.FindAllStringSubmatch(string(raw), -1) {
				for _, cid := range uniqueSorted(caseStepClaimRe.FindAllString(m[1], -1)) {
					refs[cid] = append(refs[cid], relSlash)
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	dups := make(map[string][]string)
	for cid, locations := range refs {
		sort.Strings(locations)
		if len(locations) > 1 {
			dups[cid] = locations
		}
	}
	return dups, nil
}

func uniqueSorted(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

func TestNoFakeSimulatorsClaimingCasesInSuites(t *testing.T) {
	findings, err := scanFakeSimulators(suitesRootDir(t))
	if err != nil {
		t.Fatalf("scanFakeSimulators failed: %v", err)
	}
	if len(findings) > 0 {
		var b strings.Builder
		for _, f := range findings {
			fmt.Fprintf(&b, "\n  - %s: claims=%v fakeMarkers=%v", f.file, f.claims, f.markers)
		}
		t.Fatalf("detected fake/unbacked Go simulator(s) claiming product cases in tools/kb-journey/suites/:%s", b.String())
	}
}

func TestNoDuplicateStepClaimsInSuites(t *testing.T) {
	dups, err := scanDuplicateSuiteClaims(suitesRootDir(t), stepsRootDir(t))
	if err != nil {
		t.Fatalf("scanDuplicateSuiteClaims failed: %v", err)
	}
	if len(dups) > 0 {
		ids := make([]string, 0, len(dups))
		for id := range dups {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		var b strings.Builder
		for _, id := range ids {
			fmt.Fprintf(&b, "\n  - %s: %v", id, dups[id])
		}
		t.Fatalf("detected %d duplicate step claim(s) across tools/kb-journey/suites/:%s", len(dups), b.String())
	}
}

func TestGuardsCatchSyntheticViolations(t *testing.T) {
	t.Run("catches fake simulator claiming product case", func(t *testing.T) {
		dir := t.TempDir()
		bad := `package bad_test
type fakePlatformState struct{}
func TestFake(t *testing.T) {
	suite.Flow("fake", []string{"S-999.1"})
}
`
		if err := os.WriteFile(filepath.Join(dir, "bad_test.go"), []byte(bad), 0o600); err != nil {
			t.Fatal(err)
		}
		findings, err := scanFakeSimulators(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 1 {
			t.Fatalf("expected 1 finding, got %+v", findings)
		}
	})

	t.Run("catches duplicate claim across YAML and Go", func(t *testing.T) {
		dir := t.TempDir()
		y := `schema: kb.journey-spec/v1
name: dup-demo
scenarios:
  - id: s1
    name: s1
    cases: [S-900.1]
    steps:
      - name: check
        cli: {command: kb, args: [status]}
`
		g := `package dup_test
func TestDup() {
	suite.Flow("dup", []string{"S-900.1"})
}
`
		if err := os.WriteFile(filepath.Join(dir, "a.journey.yaml"), []byte(y), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "b_test.go"), []byte(g), 0o600); err != nil {
			t.Fatal(err)
		}
		dups, err := scanDuplicateSuiteClaims(dir, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(dups["S-900.1"]) != 2 {
			t.Fatalf("expected S-900.1 duplicate across YAML and Go, got %+v", dups)
		}
	})
}
