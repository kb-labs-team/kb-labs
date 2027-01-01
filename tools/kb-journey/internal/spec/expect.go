package spec

import (
	"encoding/json"
	"fmt"
	"math/big"
	"reflect"
	"sort"
	"strconv"
	"strings"

	"github.com/kb-labs/kb-journey/internal/diag"
)

// EvaluateExpect checks all declarative assertions in exp against a step's
// output map, redacting sensitive values from failure messages.
func EvaluateExpect(exp *ExpectSpec, out map[string]any, env map[string]string, extraSecrets ...string) error {
	if exp == nil {
		return nil
	}

	if exp.ExitCode != nil {
		got, ok := lookupInt(out, "exitCode")
		if !ok {
			return fmt.Errorf("expect.exitCode=%d failed: step output has no numeric exitCode", *exp.ExitCode)
		}
		if got != *exp.ExitCode {
			return fmt.Errorf("expect.exitCode=%d failed: got %d", *exp.ExitCode, got)
		}
	}

	if exp.Status != nil {
		got, ok := lookupInt(out, "status")
		if !ok {
			return fmt.Errorf("expect.status=%d failed: step output has no numeric status", *exp.Status)
		}
		if got != *exp.Status {
			return fmt.Errorf("expect.status=%d failed: got %d", *exp.Status, got)
		}
	}

	var rendered string
	renderedOnce := false
	getRendered := func() string {
		if !renderedOnce {
			rendered = renderOutputText(out)
			renderedOnce = true
		}
		return rendered
	}

	for _, needle := range exp.Contains {
		if !strings.Contains(getRendered(), needle) {
			return fmt.Errorf("expect.contains failed: output does not contain %q", needle)
		}
	}

	for _, needle := range exp.NotContains {
		if strings.Contains(getRendered(), needle) {
			return fmt.Errorf("expect.notContains failed: output unexpectedly contains %q", needle)
		}
	}

	if len(exp.Equals) > 0 {
		keys := make([]string, 0, len(exp.Equals))
		for k := range exp.Equals {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			want := exp.Equals[k]
			got, exists := out[k]
			if !exists {
				return fmt.Errorf("expect.equals.%s failed: key not present in step output", k)
			}
			if !valuesEqual(got, want) {
				return fmt.Errorf("expect.equals.%s failed: got %v (%T), want %v (%T)", k, got, got, want, want)
			}
		}
	}

	if len(exp.JSONPath) > 0 {
		doc := extractJSONDocument(out)
		keys := make([]string, 0, len(exp.JSONPath))
		for k := range exp.JSONPath {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, path := range keys {
			want := exp.JSONPath[path]
			got, ok := lookupDotPath(doc, path)
			if !ok {
				return fmt.Errorf("expect.jsonPath[%q] failed: path not found", path)
			}
			if !valuesEqual(got, want) {
				return fmt.Errorf("expect.jsonPath[%q] failed: got %v (%T), want %v (%T)", path, got, got, want, want)
			}
		}
	}

	if exp.NoSecret != nil && *exp.NoSecret {
		secrets := diag.CollectSecrets(env, extraSecrets)
		rawText := getRendered()
		for _, sec := range secrets {
			if strings.Contains(rawText, sec) {
				return fmt.Errorf("expect.noSecret failed: step output leaked a secret value")
			}
		}
		if hasUnredactedSecretPattern(out, env, extraSecrets...) {
			return fmt.Errorf("expect.noSecret failed: step output contains an unredacted secret pattern")
		}
	}

	return nil
}

func hasUnredactedSecretPattern(v any, env map[string]string, extraSecrets ...string) bool {
	switch typed := v.(type) {
	case string:
		return typed != "" && diag.RedactText(typed, env, extraSecrets...) != typed
	case map[string]any:
		for _, val := range typed {
			if hasUnredactedSecretPattern(val, env, extraSecrets...) {
				return true
			}
		}
	case map[string]string:
		for _, val := range typed {
			if hasUnredactedSecretPattern(val, env, extraSecrets...) {
				return true
			}
		}
	case []any:
		for _, item := range typed {
			if hasUnredactedSecretPattern(item, env, extraSecrets...) {
				return true
			}
		}
	case []string:
		for _, item := range typed {
			if hasUnredactedSecretPattern(item, env, extraSecrets...) {
				return true
			}
		}
	}
	return false
}

func renderOutputText(out map[string]any) string {
	if out == nil {
		return ""
	}
	var parts []string
	for _, key := range []string{"stdout", "stderr", "body", "output", "text", "message"} {
		if v, ok := out[key]; ok {
			if s, isStr := v.(string); isStr && s != "" {
				parts = append(parts, s)
			}
		}
	}
	if raw, err := json.Marshal(out); err == nil {
		parts = append(parts, string(raw))
	}
	return strings.Join(parts, "\n")
}

func extractJSONDocument(out map[string]any) any {
	if out == nil {
		return nil
	}
	for _, key := range []string{"json", "body", "stdout", "output"} {
		v, ok := out[key]
		if !ok {
			continue
		}
		switch typed := v.(type) {
		case map[string]any, []any:
			return typed
		case string:
			trimmed := strings.TrimSpace(typed)
			if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
				var parsed any
				if json.Unmarshal([]byte(trimmed), &parsed) == nil {
					return parsed
				}
			}
			if strings.Contains(trimmed, "\n") {
				if parsed, ok := parseNDJSONTerminalDocument(trimmed); ok {
					return parsed
				}
			}
		}
	}
	return out
}

func parseNDJSONTerminalDocument(trimmed string) (any, bool) {
	lines := strings.Split(trimmed, "\n")
	var lastDoc any
	lastIdx := -1
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || (!strings.HasPrefix(line, "{") && !strings.HasPrefix(line, "[")) {
			continue
		}
		var parsed any
		if json.Unmarshal([]byte(line), &parsed) == nil {
			lastDoc = parsed
			lastIdx = i
			break
		}
	}
	if lastIdx < 0 {
		return nil, false
	}
	if termMap, isObj := lastDoc.(map[string]any); isObj {
		if dataVal, hasData := termMap["data"]; hasData && dataVal == nil {
			termOK, hasTermOK := termMap["ok"]
			for i := lastIdx - 1; i >= 0; i-- {
				line := strings.TrimSpace(lines[i])
				if line == "" || !strings.HasPrefix(line, "{") {
					continue
				}
				var prev map[string]any
				if json.Unmarshal([]byte(line), &prev) != nil {
					continue
				}
				prevData, hasPrevData := prev["data"]
				if !hasPrevData || prevData == nil {
					continue
				}
				if hasTermOK {
					prevOK, hasPrevOK := prev["ok"]
					if !hasPrevOK || !reflect.DeepEqual(prevOK, termOK) {
						continue
					}
				}
				merged := make(map[string]any, len(termMap))
				for k, v := range termMap {
					merged[k] = v
				}
				merged["data"] = prevData
				return merged, true
			}
		}
	}
	return lastDoc, true
}

// lookupDotPath resolves a simple dot-separated path (e.g., "data.items.0.id")
// with zero wildcards, filters, or expression syntax.
func lookupDotPath(doc any, path string) (any, bool) {
	if doc == nil {
		return nil, false
	}
	clean := strings.TrimPrefix(path, "$.")
	if clean == "" {
		return nil, false
	}
	parts := strings.Split(clean, ".")
	cur := doc
	for _, part := range parts {
		if part == "" {
			return nil, false
		}
		switch node := cur.(type) {
		case map[string]any:
			next, ok := node[part]
			if !ok {
				return nil, false
			}
			cur = next
		case []any:
			idx, err := strconv.Atoi(part)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			cur = node[idx]
		default:
			return nil, false
		}
	}
	return cur, true
}

func lookupInt(out map[string]any, key string) (int, bool) {
	if out == nil {
		return 0, false
	}
	v, ok := out[key]
	if !ok {
		return 0, false
	}
	switch n := v.(type) {
	case int:
		return n, true
	case int64:
		return int(n), true
	case uint64:
		return int(n), true
	case float64:
		if n == float64(int(n)) {
			return int(n), true
		}
	}
	return 0, false
}

func valuesEqual(a, b any) bool {
	if ar, aok := asBigRat(a); aok {
		if br, bok := asBigRat(b); bok {
			return ar.Cmp(br) == 0
		}
	}
	return reflect.DeepEqual(a, b)
}

func asBigRat(v any) (*big.Rat, bool) {
	switch n := v.(type) {
	case json.Number:
		r, ok := new(big.Rat).SetString(strings.TrimSpace(n.String()))
		return r, ok
	case int:
		return big.NewRat(int64(n), 1), true
	case int64:
		return big.NewRat(n, 1), true
	case uint64:
		return new(big.Rat).SetInt(new(big.Int).SetUint64(n)), true
	case float64:
		r := new(big.Rat).SetFloat64(n)
		return r, r != nil
	case float32:
		r := new(big.Rat).SetFloat64(float64(n))
		return r, r != nil
	default:
		return nil, false
	}
}
