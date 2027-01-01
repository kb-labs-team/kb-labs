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

var healthEndpointPathRE = regexp.MustCompile(`/(health|healthz|ready|readyz|live|livez|ping|metrics)$`)

var trivialContainsTokens = map[string]bool{
	"data":     true,
	"error":    true,
	"grants":   true,
	"ok":       true,
	"packages": true,
	"slots":    true,
	"status":   true,
}

// Narrow exemption for endpoints whose documented 200 contract is literally
// {"ok":true} with Set-Cookie headers.
var bareEnvelopePendingAllowlist = map[string]string{
	"auth/access-and-invites.journey.yaml::invite-activation-flow::activate-with-valid-password": "POST /auth/activate returns {\"ok\":true} with session Set-Cookie headers",
}

func isTrivialContainsToken(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 3 {
		return true
	}
	return trivialContainsTokens[strings.ToLower(trimmed)]
}

func isBareEnvelopeJSONPath(m map[string]any) bool {
	if len(m) == 0 {
		return true
	}
	for k, v := range m {
		if k != "ok" {
			return false
		}
		if _, isBool := v.(bool); !isBool {
			return false
		}
	}
	return true
}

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
	if raw, ok := exp["jsonPath"]; ok && raw != nil {
		if m, isMap := raw.(map[string]any); isMap && !isBareEnvelopeJSONPath(m) {
			return true
		}
	}
	if raw, ok := exp["contains"]; ok && raw != nil {
		if items, isSlice := raw.([]any); isSlice {
			for _, item := range items {
				if s, isStr := item.(string); isStr && !isTrivialContainsToken(s) {
					return true
				}
			}
		}
	}
	for _, key := range []string{
		"notContains",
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
			// Record case IDs that have at least one strong behavioral assertion
			// (or negative/FS/Playwright/PTY/Logs assertion) in this scenario, so
			// bare envelope mutation steps (jsonPath: {ok: true}) are allowed ONLY
			// when paired with a real follow-up verification step for every case they claim.
			strongCasesInScenario := make(map[string]bool)
			for _, st := range sc.Steps {
				if len(st.Cases) == 0 || st.Uses != "" {
					continue
				}
				strong := st.Playwright != nil || st.PTY != nil || st.FS != nil || st.Logs != nil || st.Git != nil ||
					isNegativeExpectation(st.Expect) || hasBehavioralAssertion(st.Expect)
				if strong {
					for _, cid := range st.Cases {
						strongCasesInScenario[cid] = true
					}
				}
			}
			for _, st := range sc.Steps {
				if len(st.Cases) == 0 || st.Uses != "" {
					continue
				}
				// Exempt non-HTTP/CLI assertion primitives and filesystem/git setup steps.
				if st.Playwright != nil || st.PTY != nil || st.FS != nil || st.Logs != nil || st.Git != nil {
					continue
				}
				// Non-HEAD HTTP 4xx/5xx and CLI allowNonZero steps must assert concrete
				// behavioral/error-code signals instead of only status/exitCode.
				// HTTP 3xx redirects remain exempt until expect.headers is supported.
				allowNonZero, _ := st.CLI["allowNonZero"].(bool)
				if isNegativeExpectation(st.Expect) {
					httpStatus, _ := st.Expect["status"].(int)
					httpMethod, _ := st.HTTP["method"].(string)
					isHead := strings.EqualFold(strings.TrimSpace(httpMethod), "HEAD")
					isHTTP4xx5xx := st.HTTP != nil && httpStatus >= 400 && !isHead
					if !isHTTP4xx5xx && !allowNonZero {
						continue
					}
					if !hasBehavioralAssertion(st.Expect) {
						violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed negative step lacks behavioral/error-code assertion (cases="+strings.Join(st.Cases, ",")+")")
					}
					continue
				}
				if allowNonZero {
					if !hasBehavioralAssertion(st.Expect) {
						violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed CLI allowNonZero step lacks behavioral/error-code assertion (cases="+strings.Join(st.Cases, ",")+")")
					}
					continue
				}
				// Fail if a claimed HTTP step targets a bare health/ready/live/ping/metrics endpoint.
				if st.HTTP != nil {
					if rawURL, ok := st.HTTP["url"].(string); ok && isHealthEndpointURL(rawURL) {
						violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed step hits health/readiness endpoint "+rawURL+" (cases="+strings.Join(st.Cases, ",")+")")
						continue
					}
				}
				// Fail if any contains token is shorter than 3 chars (e.g. ".").
				if rawContains, ok := st.Expect["contains"].([]any); ok {
					for _, item := range rawContains {
						if s, isStr := item.(string); isStr && len(strings.TrimSpace(s)) < 3 {
							violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed step has trivial contains token "+`"`+s+`"`+" (< 3 chars) (cases="+strings.Join(st.Cases, ",")+")")
						}
					}
				}
				// Fail if a claimed step only checks exitCode: 0 or status: 200/201/204
				// with zero behavioral content/JSON assertions (bare ok:true/ok:false or
				// bare "error"/"ok"/"status" strings do not count unless it is a bare
				// jsonPath:{ok:...} mutation step paired with a strong sibling step for
				// every claimed case ID in the same scenario).
				if !hasBehavioralAssertion(st.Expect) {
					jp, hasJP := st.Expect["jsonPath"].(map[string]any)
					allCasesVerifiedElsewhere := hasJP && isBareEnvelopeJSONPath(jp) && len(jp) > 0
					if allCasesVerifiedElsewhere {
						for _, cid := range st.Cases {
							if !strongCasesInScenario[cid] {
								allCasesVerifiedElsewhere = false
								break
							}
						}
					}
					if !allCasesVerifiedElsewhere {
						stepKey := relPath + "::" + sc.ID + "::" + st.ID
						if _, allowed := bareEnvelopePendingAllowlist[stepKey]; hasJP && isBareEnvelopeJSONPath(jp) && allowed {
							continue
						}
						violations = append(violations, relPath+"::"+sc.ID+"::"+st.ID+": claimed step lacks strong behavioral assertion (non-trivial jsonPath/contains/notContains/equals) (cases="+strings.Join(st.Cases, ",")+")")
					}
				}
			}
		}
	}

	if len(violations) > 0 {
		t.Fatalf("found %d weak claimed journey step(s):\n  - %s", len(violations), strings.Join(violations, "\n  - "))
	}
}
