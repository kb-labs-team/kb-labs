package spec_test

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

var healthEndpointPathRE = regexp.MustCompile(`/(health|ready|live|ping)$`)

type strengthCheckSpec struct {
	Scenarios []struct {
		ID    string `yaml:"id"`
		Steps []struct {
			ID         string         `yaml:"id"`
			Cases      []string       `yaml:"cases"`
			Uses       string         `yaml:"uses"`
			CLI        map[string]any `yaml:"cli"`
			HTTP       map[string]any `yaml:"http"`
			MCP        map[string]any `yaml:"mcp"`
			PTY        map[string]any `yaml:"pty"`
			Host       map[string]any `yaml:"host"`
			Git        map[string]any `yaml:"git"`
			FS         map[string]any `yaml:"fs"`
			Logs       map[string]any `yaml:"logs"`
			Playwright map[string]any `yaml:"playwright"`
			Expect     map[string]any `yaml:"expect"`
		} `yaml:"steps"`
	} `yaml:"scenarios"`
}

func isHealthEndpointURL(rawURL string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return false
	}
	if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	trimmed = strings.TrimRight(trimmed, "/")
	return healthEndpointPathRE.MatchString(trimmed)
}

func hasBehavioralAssertion(exp map[string]any) bool {
	if exp == nil {
		return false
	}
	for _, key := range []string{
		"jsonPath",
		"contains",
		"notContains",
		"matches",
		"fileExists",
		"fileContains",
		"notExists",
		"equals",
	} {
		val, ok := exp[key]
		if !ok || val == nil {
			continue
		}
		switch typed := val.(type) {
		case []any:
			if len(typed) > 0 {
				return true
			}
		case map[string]any:
			if len(typed) > 0 {
				return true
			}
		case string:
			if strings.TrimSpace(typed) != "" {
				return true
			}
		default:
			return true
		}
	}
	return false
}

func isNegativeExpectation(exp map[string]any) bool {
	if exp == nil {
		return false
	}
	if ec, ok := exp["exitCode"].(int); ok && ec != 0 {
		return true
	}
	if st, ok := exp["status"].(int); ok && st != 200 && st != 201 && st != 204 {
		return true
	}
	return false
}

func TestJourneySpecsHaveStrongClaimedAssertions(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	suitesDir := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "suites"))

	var specFiles []string
	err := filepath.WalkDir(suitesDir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !d.IsDir() && strings.HasSuffix(path, ".journey.yaml") {
			specFiles = append(specFiles, path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk suites dir %s: %v", suitesDir, err)
	}
	if len(specFiles) == 0 {
		t.Fatalf("no *.journey.yaml specs found under %s", suitesDir)
	}

	var violations []string
	for _, specPath := range specFiles {
		raw, readErr := os.ReadFile(specPath)
		if readErr != nil {
			t.Fatalf("read %s: %v", specPath, readErr)
		}
		var sp strengthCheckSpec
		if unmarshalErr := yaml.Unmarshal(raw, &sp); unmarshalErr != nil {
			t.Fatalf("parse %s: %v", specPath, unmarshalErr)
		}
		relPath, _ := filepath.Rel(suitesDir, specPath)
		for _, sc := range sp.Scenarios {
			for _, st := range sc.Steps {
				if len(st.Cases) == 0 || st.Uses != "" {
					continue
				}
				// Exempt non-HTTP/CLI assertion primitives and filesystem/git setup steps.
				if st.Playwright != nil || st.PTY != nil || st.FS != nil || st.Logs != nil || st.Git != nil {
					continue
				}
				// Negative exit-code / non-2xx checks (e.g. 401/403/404/409) are intentional assertions.
				if isNegativeExpectation(st.Expect) {
					continue
				}
				// Fail if a claimed HTTP step targets a bare health/ready/live/ping endpoint.
				if st.HTTP != nil {
					if rawURL, ok := st.HTTP["url"].(string); ok && isHealthEndpointURL(rawURL) {
						violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed step hits health/readiness endpoint "+rawURL+" (cases="+strings.Join(st.Cases, ",")+")")
						continue
					}
				}
				// Fail if a claimed step only checks exitCode: 0 or status: 200/201/204
				// with zero behavioral content/JSON/file/regex assertions.
				if !hasBehavioralAssertion(st.Expect) {
					violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed step lacks behavioral assertion (jsonPath/contains/notContains/equals) (cases="+strings.Join(st.Cases, ",")+")")
				}
			}
		}
	}

	if len(violations) > 0 {
		t.Fatalf("found %d weak claimed journey step(s):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}
