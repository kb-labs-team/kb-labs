package diag

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

const (
	// HostLogErrorLevelThreshold is the minimum numeric log level (pino ERROR=50,
	// FATAL=60) flagged by AssertHostLogClean unless explicitly allowlisted.
	HostLogErrorLevelThreshold = 50

	// DefaultHostLogMaxSamples caps sample entries included in diagnostics.
	DefaultHostLogMaxSamples = 5

	maxHostLogSampleMessageChars = 240
	maxHostLogSampleRawChars     = 400
)

var (
	hostLogSecretKeyRe = regexp.MustCompile(`(?i)(?:password|passwd|token|secret|api[-_]?key|private[-_]?key|access[-_]?key|authorization|cookie|credential)`)
	hostLogAuthHdrRe   = regexp.MustCompile(`(?i)\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:basic|bearer|digest|token)\s+)?)([^\s"',;\}]+)`)
	hostLogCookieHdrRe = regexp.MustCompile(`(?i)\b((?:set-)?cookie["']?\s*[:=]\s*["']?)([^;\r\n"',\}]+)`)
)

// HostLogViolationKind identifies why a host.jsonl entry was flagged.
type HostLogViolationKind string

const (
	// HostLogViolationErrorLevel indicates an entry with numeric level >= 50
	// (or string level ERROR/FATAL).
	HostLogViolationErrorLevel HostLogViolationKind = "error-level"

	// HostLogViolationDeadLetter indicates a dead-lettered workflow/cron job.
	HostLogViolationDeadLetter HostLogViolationKind = "dead-letter"

	// HostLogViolationAuthRequired indicates a KB_AUTH_REQUIRED entry emitted
	// while running in local mode.
	HostLogViolationAuthRequired HostLogViolationKind = "auth-required"

	// HostLogViolationMalformed indicates a non-blank line that is not valid
	// JSON (excluding a truncated final line without a trailing newline).
	HostLogViolationMalformed HostLogViolationKind = "malformed"
)

// HostLogCheckOptions configures CheckHostLog and AssertHostLogClean.
type HostLogCheckOptions struct {
	// LocalMode flags KB_AUTH_REQUIRED entries because local mode must not
	// enter authentication-required loops.
	LocalMode bool

	// AllowedErrorCodes exempts entries whose extracted error code matches any
	// entry here (case-insensitive exact match). Use only for negative-path
	// tests that intentionally provoke expected errors.
	AllowedErrorCodes []string

	// AllowedMessages exempts entries whose message/text (or raw line) contains
	// any substring here (case-insensitive). Use only for negative-path tests.
	AllowedMessages []string

	// AllowMissing treats a non-existent host.jsonl file as clean instead of
	// returning an error.
	AllowMissing bool

	// AllowMalformed ignores malformed non-blank JSONL lines instead of
	// reporting them as violations.
	AllowMalformed bool

	// MaxSamples limits the number of redacted sample findings retained in the
	// report and error message. Defaults to DefaultHostLogMaxSamples (5).
	MaxSamples int

	// Env supplies secret environment values for layer-1 literal redaction.
	Env map[string]string

	// ExtraSecrets supplies additional literal secrets to redact.
	ExtraSecrets []string
}

// HostLogViolation captures a single redacted finding from host.jsonl.
type HostLogViolation struct {
	Line    int                  `json:"line"`
	Kind    HostLogViolationKind `json:"kind"`
	Level   string               `json:"level,omitempty"`
	Code    string               `json:"code,omitempty"`
	Message string               `json:"message"`
	Raw     string               `json:"raw,omitempty"`
}

// HostLogCheckReport summarizes the result of scanning a host.jsonl file.
type HostLogCheckReport struct {
	Path               string             `json:"path"`
	LinesScanned       int                `json:"linesScanned"`
	ErrorCount         int                `json:"errorCount"`
	DeadLetterCount    int                `json:"deadLetterCount"`
	AuthRequiredCount  int                `json:"authRequiredCount"`
	MalformedCount     int                `json:"malformedCount"`
	AllowlistedCount   int                `json:"allowlistedCount"`
	TruncatedFinalLine bool               `json:"truncatedFinalLine,omitempty"`
	Samples            []HostLogViolation `json:"samples,omitempty"`
}

// TotalViolations returns the total count of non-allowlisted findings.
func (r HostLogCheckReport) TotalViolations() int {
	return r.ErrorCount + r.DeadLetterCount + r.AuthRequiredCount + r.MalformedCount
}

// HostLogCheckError is returned by AssertHostLogClean when one or more
// non-allowlisted violations are detected in host.jsonl.
type HostLogCheckError struct {
	Report HostLogCheckReport
}

func (e *HostLogCheckError) Error() string {
	r := e.Report
	var parts []string
	if r.ErrorCount > 0 {
		parts = append(parts, fmt.Sprintf("errorLevel=%d", r.ErrorCount))
	}
	if r.DeadLetterCount > 0 {
		parts = append(parts, fmt.Sprintf("deadLetter=%d", r.DeadLetterCount))
	}
	if r.AuthRequiredCount > 0 {
		parts = append(parts, fmt.Sprintf("authRequired=%d", r.AuthRequiredCount))
	}
	if r.MalformedCount > 0 {
		parts = append(parts, fmt.Sprintf("malformed=%d", r.MalformedCount))
	}

	var b strings.Builder
	fmt.Fprintf(&b, "host.jsonl check failed for %s (%s; scanned=%d", r.Path, strings.Join(parts, ", "), r.LinesScanned)
	if r.AllowlistedCount > 0 {
		fmt.Fprintf(&b, ", allowlisted=%d", r.AllowlistedCount)
	}
	if r.TruncatedFinalLine {
		b.WriteString(", truncatedFinalLine=true")
	}
	b.WriteByte(')')

	if len(r.Samples) > 0 {
		b.WriteString("\nsamples:")
		for _, s := range r.Samples {
			fmt.Fprintf(&b, "\n  - line %d [%s]", s.Line, s.Kind)
			if s.Level != "" {
				fmt.Fprintf(&b, " level=%s", s.Level)
			}
			if s.Code != "" {
				fmt.Fprintf(&b, " code=%s", s.Code)
			}
			if s.Message != "" {
				fmt.Fprintf(&b, " msg=%q", s.Message)
			}
			if s.Raw != "" && s.Raw != s.Message {
				fmt.Fprintf(&b, " raw=%s", s.Raw)
			}
		}
	}
	return b.String()
}

// AssertHostLogClean scans hostLogPath (structured JSONL logs) and fails with
// *HostLogCheckError if it contains any non-allowlisted:
//   - entries with numeric level >= 50 (or string level ERROR/FATAL),
//   - dead-lettered workflow/cron jobs ("dead-letter"),
//   - KB_AUTH_REQUIRED entries when opts.LocalMode is true, or
//   - malformed non-blank JSONL lines (a truncated final line without a
//     trailing newline is tolerated unless opts.AllowMalformed is false and it
//     is not the final line).
func AssertHostLogClean(hostLogPath string, opts HostLogCheckOptions) error {
	report, err := CheckHostLog(hostLogPath, opts)
	if err != nil {
		return err
	}
	if report.TotalViolations() > 0 {
		return &HostLogCheckError{Report: report}
	}
	return nil
}

// CheckHostLog parses hostLogPath and returns structured violation counts and
// redacted sample entries. It returns an error only for invalid input or I/O
// failures (including a missing file when opts.AllowMissing is false).
func CheckHostLog(hostLogPath string, opts HostLogCheckOptions) (HostLogCheckReport, error) {
	path := strings.TrimSpace(hostLogPath)
	if path == "" {
		return HostLogCheckReport{}, errors.New("host log path is required")
	}
	report := HostLogCheckReport{Path: path}

	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && opts.AllowMissing {
			return report, nil
		}
		return report, fmt.Errorf("open host log %q: %w", path, err)
	}
	defer file.Close()

	maxSamples := opts.MaxSamples
	if maxSamples <= 0 {
		maxSamples = DefaultHostLogMaxSamples
	}
	allow := newHostLogAllowlist(opts.AllowedErrorCodes, opts.AllowedMessages)

	reader := bufio.NewReader(file)
	lineNum := 0
	for {
		rawLine, readErr := reader.ReadString('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return report, fmt.Errorf("read host log %q at line %d: %w", path, lineNum+1, readErr)
		}
		hasNewline := strings.HasSuffix(rawLine, "\n")
		isEOF := errors.Is(readErr, io.EOF)

		if rawLine == "" && isEOF {
			break
		}
		lineNum++
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			if isEOF {
				break
			}
			continue
		}
		report.LinesScanned++

		var obj map[string]any
		if unmarshalErr := json.Unmarshal([]byte(trimmed), &obj); unmarshalErr != nil {
			// Tolerate a truncated final line flushed mid-write on shutdown.
			if isEOF && !hasNewline {
				report.TruncatedFinalLine = true
				break
			}
			if !opts.AllowMalformed {
				report.MalformedCount++
				if len(report.Samples) < maxSamples {
					redacted := truncateChars(redactHostLogText(trimmed, opts.Env, opts.ExtraSecrets...), maxHostLogSampleRawChars)
					report.Samples = append(report.Samples, HostLogViolation{
						Line:    lineNum,
						Kind:    HostLogViolationMalformed,
						Message: "malformed JSONL entry",
						Raw:     redacted,
					})
				}
			}
			if isEOF {
				break
			}
			continue
		}

		levelStr, isErrLevel := parseHostLogLevel(obj)
		codes := extractHostLogCodes(obj)
		msg := extractHostLogMessage(obj)
		isDeadLetter := containsFold(msg, "dead-letter") || containsFold(trimmed, "dead-letter")
		isAuthRequired := opts.LocalMode && isAuthRequiredEntry(codes, trimmed)

		if !isErrLevel && !isDeadLetter && !isAuthRequired {
			if isEOF {
				break
			}
			continue
		}

		if allow.matches(codes, msg, trimmed) {
			report.AllowlistedCount++
			if isEOF {
				break
			}
			continue
		}

		if isErrLevel {
			report.ErrorCount++
		}
		if isDeadLetter {
			report.DeadLetterCount++
		}
		if isAuthRequired {
			report.AuthRequiredCount++
		}

		if len(report.Samples) < maxSamples {
			kind := HostLogViolationErrorLevel
			switch {
			case isDeadLetter:
				kind = HostLogViolationDeadLetter
			case isAuthRequired:
				kind = HostLogViolationAuthRequired
			}
			primaryCode := ""
			if len(codes) > 0 {
				primaryCode = codes[0]
			}
			if isAuthRequired && primaryCode == "" {
				primaryCode = "KB_AUTH_REQUIRED"
			}
			redactedMsg := truncateChars(redactHostLogText(msg, opts.Env, opts.ExtraSecrets...), maxHostLogSampleMessageChars)
			redactedRaw := redactHostLogJSON(obj, opts.Env, opts.ExtraSecrets...)
			report.Samples = append(report.Samples, HostLogViolation{
				Line:    lineNum,
				Kind:    kind,
				Level:   levelStr,
				Code:    primaryCode,
				Message: redactedMsg,
				Raw:     truncateChars(redactedRaw, maxHostLogSampleRawChars),
			})
		}

		if isEOF {
			break
		}
	}

	return report, nil
}

type hostLogAllowlist struct {
	codes    map[string]struct{}
	messages []string
}

func newHostLogAllowlist(codes, messages []string) hostLogAllowlist {
	al := hostLogAllowlist{}
	if len(codes) > 0 {
		al.codes = make(map[string]struct{}, len(codes))
		for _, c := range codes {
			if norm := strings.ToUpper(strings.TrimSpace(c)); norm != "" {
				al.codes[norm] = struct{}{}
			}
		}
	}
	for _, m := range messages {
		if norm := strings.ToLower(strings.TrimSpace(m)); norm != "" {
			al.messages = append(al.messages, norm)
		}
	}
	return al
}

func (a hostLogAllowlist) matches(codes []string, texts ...string) bool {
	if len(a.codes) > 0 {
		for _, code := range codes {
			if _, ok := a.codes[strings.ToUpper(strings.TrimSpace(code))]; ok {
				return true
			}
		}
	}
	if len(a.messages) > 0 {
		for _, text := range texts {
			if text == "" {
				continue
			}
			lower := strings.ToLower(text)
			for _, needle := range a.messages {
				if strings.Contains(lower, needle) {
					return true
				}
			}
		}
	}
	return false
}

func parseHostLogLevel(obj map[string]any) (string, bool) {
	raw, ok := obj["level"]
	if !ok || raw == nil {
		return "", false
	}
	switch v := raw.(type) {
	case float64:
		return fmt.Sprintf("%.0f", v), v >= HostLogErrorLevelThreshold
	case string:
		trimmed := strings.TrimSpace(v)
		upper := strings.ToUpper(trimmed)
		if upper == "ERROR" || upper == "FATAL" {
			return trimmed, true
		}
		return trimmed, false
	default:
		return fmt.Sprint(v), false
	}
}

func extractHostLogCodes(obj map[string]any) []string {
	var codes []string
	seen := make(map[string]struct{})
	add := func(raw any) {
		s, ok := raw.(string)
		if !ok {
			return
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			return
		}
		if _, exists := seen[trimmed]; exists {
			return
		}
		seen[trimmed] = struct{}{}
		codes = append(codes, trimmed)
	}

	add(obj["code"])
	add(obj["errorCode"])
	add(obj["error_code"])
	for _, nestedKey := range []string{"err", "error", "details", "meta"} {
		if m, ok := obj[nestedKey].(map[string]any); ok {
			add(m["code"])
			add(m["errorCode"])
			add(m["error_code"])
		}
	}
	if data, ok := obj["data"].(map[string]any); ok {
		if errObj, ok := data["error"].(map[string]any); ok {
			add(errObj["code"])
		}
	}
	return codes
}

func extractHostLogMessage(obj map[string]any) string {
	for _, key := range []string{"msg", "message"} {
		if s, ok := obj[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	for _, key := range []string{"err", "error"} {
		switch v := obj[key].(type) {
		case string:
			if strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		case map[string]any:
			if s, ok := v["message"].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
			if s, ok := v["msg"].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func isAuthRequiredEntry(codes []string, rawLine string) bool {
	for _, c := range codes {
		if strings.EqualFold(c, "KB_AUTH_REQUIRED") {
			return true
		}
	}
	return containsFold(rawLine, "KB_AUTH_REQUIRED")
}

func containsFold(haystack, needle string) bool {
	if haystack == "" || needle == "" {
		return false
	}
	return strings.Contains(strings.ToLower(haystack), strings.ToLower(needle))
}

func redactHostLogText(value string, env map[string]string, extraSecrets ...string) string {
	if value == "" {
		return ""
	}
	out := RedactText(value, env, extraSecrets...)
	out = hostLogAuthHdrRe.ReplaceAllString(out, "${1}"+Redacted)
	out = hostLogCookieHdrRe.ReplaceAllString(out, "${1}"+Redacted)
	return out
}

func redactHostLogValue(value any, env map[string]string, extraSecrets ...string) any {
	switch v := value.(type) {
	case string:
		return redactHostLogText(v, env, extraSecrets...)
	case map[string]any:
		out := make(map[string]any, len(v))
		for k, item := range v {
			if hostLogSecretKeyRe.MatchString(k) {
				out[k] = Redacted
				continue
			}
			out[k] = redactHostLogValue(item, env, extraSecrets...)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = redactHostLogValue(item, env, extraSecrets...)
		}
		return out
	default:
		return value
	}
}

func redactHostLogJSON(obj map[string]any, env map[string]string, extraSecrets ...string) string {
	redacted := redactHostLogValue(obj, env, extraSecrets...)
	encoded, err := json.Marshal(redacted)
	if err != nil {
		return ""
	}
	return string(encoded)
}
