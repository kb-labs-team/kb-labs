// Package diag provides 3-layer secret redaction and failure diagnostic
// bundling for KB Labs Journey runs.
package diag

import (
	"regexp"
	"strings"

	clikitdiag "github.com/kb-labs/clikit/diag"
	creatediag "github.com/kb-labs/create/v2/diagnostics"
)

const (
	// MinSecretValueLength guards global literal replacement so short values
	// such as exit codes, IDs, or URL fragments do not corrupt useful evidence.
	MinSecretValueLength = 12

	// Redacted is the canonical replacement token across all three redaction layers.
	Redacted = "[REDACTED]"
)

var (
	secretArgNamePattern = `(?:password|token|secret|api[-_]?key|private[-_]?key)`
	secretArgFlagRe      = regexp.MustCompile(`(?i)^--` + secretArgNamePattern + `$`)
	secretArgTextRe      = regexp.MustCompile(`(?i)(--` + secretArgNamePattern + `(?:=\s*|\s+))([^\s,;]+)`)
	secretAssignRe       = regexp.MustCompile(`(?i)(\b[A-Z0-9_]*(?:PASSWORD|TOKEN|SECRET|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*\s*=\s*)[^\s&]+`)
	secretJSONValueRe    = regexp.MustCompile(`(?i)(["'](?:[a-z0-9_-]*(?:password|token|secret)|api[-_]?key|private[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key)["']\s*:\s*|\b(?:[a-z0-9_-]*(?:password|token|secret)|api[-_]?key|private[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key)\s*:\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^,}\]\s]+)`)
	secretJSONKeyRe      = regexp.MustCompile(`(?i)(?:password|token|secret|api[-_]?key|private[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key|client[-_]?secret)`)
	oneTimeAuthPathRe     = regexp.MustCompile(`(?i)(/(?:activate|reset-password)/)[^/?#\s"'<>]+`)
	bearerTokenRe         = regexp.MustCompile(`(?i)(\bBearer\s+)[^\s"',;]+`)
	pemPrivateKeyBlockRe  = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	pemPrivateKeyHeaderRe = regexp.MustCompile(`-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----`)
	skAPIKeyRe            = regexp.MustCompile(`\bsk-(?:ant-|proj-|svcacct-|live-|test-)[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9]{32,}\b`)
	envPlaceholderRe      = regexp.MustCompile(`\$\{[A-Z][A-Z0-9_]*\}`)
)

// IsSecretKey reports whether an environment key carries a secret value.
func IsSecretKey(key string) bool {
	upper := strings.ToUpper(key)
	for _, part := range []string{"PASSWORD", "TOKEN", "SECRET", "API_KEY", "PRIVATE_KEY"} {
		if strings.Contains(upper, part) {
			return true
		}
	}
	return false
}

// CollectSecrets extracts secret values of at least MinSecretValueLength from
// env and extra, deduplicating entries.
func CollectSecrets(env map[string]string, extra []string) []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(v string) {
		if len(v) < MinSecretValueLength {
			return
		}
		if _, exists := seen[v]; exists {
			return
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	for k, v := range env {
		if IsSecretKey(k) {
			add(v)
		}
	}
	for _, v := range extra {
		add(v)
	}
	return out
}

// RedactText applies all three redaction layers:
//  1. Value-aware literal replacement via kb-create/v2/diagnostics.Redact
//  2. Shared launcher text redaction via clikit/diag.RedactText
//  3. Regex + forward-scan parity with e2e/journey/redaction.py
func RedactText(value string, env map[string]string, extraSecrets ...string) string {
	if value == "" {
		return ""
	}
	secrets := CollectSecrets(env, extraSecrets)
	// Preserve literal ${ENV_VAR} placeholders (e.g. `Bearer ${KB_MCP_TOKEN}`)
	// so config-rendering specs remain verifiable while real secret values are
	// always redacted across all three layers.
	var placeholders []string
	out := envPlaceholderRe.ReplaceAllStringFunc(value, func(m string) string {
		idx := len(placeholders)
		placeholders = append(placeholders, m)
		return "\x00KBENVPLACEHOLDER" + string(rune('A'+idx%26)) + "_" + strings.Repeat("X", idx/26+1) + "\x00"
	})
	// Layer 1: exact secret values from kb-create diagnostics.
	out = creatediag.Redact(out, secrets)
	// Layer 2: shared clikit diagnostic redactor (run before query-aware layer
	// while avoiding swallowing subsequent URL query parameters after '&').
	out = applyClikitRedact(out)
	// Layer 3: e2e/journey/redaction.py parity (flags, assignments, JSON,
	// PEM private keys, sk-* API keys, one-time auth path tokens, and forward-scan URL userinfo).
	out = pemPrivateKeyBlockRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
	out = pemPrivateKeyHeaderRe.ReplaceAllString(out, "[REDACTED PRIVATE KEY]")
	out = skAPIKeyRe.ReplaceAllString(out, Redacted)
	out = secretAssignRe.ReplaceAllString(out, "${1}"+Redacted)
	out = secretJSONValueRe.ReplaceAllStringFunc(out, func(match string) string {
		parts := secretJSONValueRe.FindStringSubmatch(match)
		if len(parts) != 3 {
			return match
		}
		switch strings.ToLower(strings.TrimSpace(parts[2])) {
		case "true", "false", "null":
			return match
		}
		return parts[1] + `"` + Redacted + `"`
	})
	out = secretArgTextRe.ReplaceAllString(out, "${1}"+Redacted)
	out = bearerTokenRe.ReplaceAllStringFunc(out, func(match string) string {
		if strings.Contains(match, "\x00KBENVPLACEHOLDER") {
			return match
		}
		return bearerTokenRe.ReplaceAllString(match, "${1}"+Redacted)
	})
	out = oneTimeAuthPathRe.ReplaceAllString(out, "${1}"+Redacted)
	out = redactURLUserinfo(out)
	for i, orig := range placeholders {
		tok := "\x00KBENVPLACEHOLDER" + string(rune('A'+i%26)) + "_" + strings.Repeat("X", i/26+1) + "\x00"
		out = strings.ReplaceAll(out, tok, orig)
	}
	return out
}

// applyClikitRedact invokes clikit/diag.RedactText while keeping '&'-separated
// URL query parameters intact (clikit's assignment regex consumes through
// whitespace, which would otherwise swallow trailing non-secret query keys).
func applyClikitRedact(value string) string {
	if !strings.ContainsRune(value, '&') {
		return clikitdiag.RedactText(value)
	}
	parts := strings.Split(value, "&")
	for i, part := range parts {
		// Preserve JSON/quoted strings that contain literal "&&" or "&".
		if strings.ContainsAny(part, `"'`) {
			return clikitdiag.RedactText(secretAssignRe.ReplaceAllString(value, "${1}"+Redacted))
		}
		parts[i] = clikitdiag.RedactText(part)
	}
	return strings.Join(parts, "&")
}

// RedactURLUserinfo redacts credentials in any RFC 3986 scheme URL authority
// using a single linear forward scan (safe on very long lines).
func redactURLUserinfo(value string) string {
	n := len(value)
	var b strings.Builder
	copied := 0
	i := 0
	for i < n {
		c := value[i]
		if !isASCIIAlpha(c) {
			i++
			continue
		}
		schemeEnd := i + 1
		for schemeEnd < n && isSchemeChar(value[schemeEnd]) {
			schemeEnd++
		}
		if schemeEnd+3 > n || value[schemeEnd:schemeEnd+3] != "://" {
			if schemeEnd < n && value[schemeEnd] == ':' {
				i = schemeEnd + 1
			} else {
				i = schemeEnd
			}
			continue
		}
		authorityStart := schemeEnd + 3
		authorityEnd := authorityStart
		for authorityEnd < n {
			switch value[authorityEnd] {
			case '/', '\\', '?', '#', ' ', '\t', '\r', '\n', '\v', '\f', '"', '\'', ',', '}', ']', ')', '<', '>', ';':
				goto endAuthority
			}
			authorityEnd++
		}
	endAuthority:
		if at := strings.IndexByte(value[authorityStart:authorityEnd], '@'); at >= 0 {
			if copied == 0 {
				b.Grow(n)
			}
			b.WriteString(value[copied:authorityStart])
			b.WriteString(Redacted + "@")
			copied = authorityStart + at + 1
		}
		i = authorityEnd
	}
	if copied == 0 {
		return value
	}
	b.WriteString(value[copied:])
	return b.String()
}

func isASCIIAlpha(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isSchemeChar(c byte) bool {
	return isASCIIAlpha(c) || (c >= '0' && c <= '9') || c == '+' || c == '.' || c == '-'
}

// RedactArgv redacts secret values passed as separate or inline --flag arguments
// as well as any remaining text patterns.
func RedactArgv(argv []string, env map[string]string, extraSecrets ...string) []string {
	out := make([]string, 0, len(argv))
	redactNext := false
	for _, arg := range argv {
		if redactNext {
			out = append(out, Redacted)
			redactNext = false
			continue
		}
		if strings.HasPrefix(arg, "--") {
			flag, _, hasEq := strings.Cut(arg, "=")
			if secretArgFlagRe.MatchString(flag) {
				if hasEq {
					out = append(out, flag+"="+Redacted)
				} else {
					out = append(out, arg)
					redactNext = true
				}
				continue
			}
		}
		out = append(out, RedactText(arg, env, extraSecrets...))
	}
	return out
}

// RedactJSON recursively replaces secret-carrying string/composite values stored
// under secret-named map keys. Non-string scalar flags/counters (e.g.
// `"hasSecret": true`) are preserved intact so boolean assertions work.
func RedactJSON(value any) any {
	switch v := value.(type) {
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, item := range v {
			if secretJSONKeyRe.MatchString(k) {
				switch item.(type) {
				case bool, int, int64, int32, uint, uint64, uint32, float64, float32, nil:
					out[k] = item
				default:
					out[k] = Redacted
				}
			} else {
				out[k] = RedactJSON(item)
			}
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = RedactJSON(item)
		}
		return out
	default:
		return value
	}
}

// RedactReportValue redacts strings, argv arrays, and secret-keyed JSON fields
// recursively before evidence is written to disk.
func RedactReportValue(value any, env map[string]string, extraSecrets ...string) any {
	switch v := value.(type) {
	case string:
		return RedactText(v, env, extraSecrets...)
	case []string:
		out := make([]string, len(v))
		for i, item := range v {
			out[i] = RedactText(item, env, extraSecrets...)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, item := range v {
			if strings.EqualFold(k, "argv") {
				switch a := item.(type) {
				case []string:
					out[k] = RedactArgv(a, env, extraSecrets...)
					continue
				case []any:
					strs := make([]string, len(a))
					for i, raw := range a {
						if s, ok := raw.(string); ok {
							strs[i] = s
						} else {
							strs[i] = ""
						}
					}
					redacted := RedactArgv(strs, env, extraSecrets...)
					asAny := make([]any, len(redacted))
					for i, s := range redacted {
						asAny[i] = s
					}
					out[k] = asAny
					continue
				}
			}
			out[k] = RedactReportValue(item, env, extraSecrets...)
		}
		return RedactJSON(out)
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = RedactReportValue(item, env, extraSecrets...)
		}
		return out
	default:
		return value
	}
}
