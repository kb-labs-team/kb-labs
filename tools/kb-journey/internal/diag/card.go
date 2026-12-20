package diag

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// CardKindStep identifies a card built from a step diagnostic bundle.
	CardKindStep = "step"

	// CardKindHostDossier identifies a card built from a standalone host dossier.
	CardKindHostDossier = "host-dossier"

	maxExcerptLines          = 20
	maxExcerptChars          = 1500
	maxHostErrorLines        = 8
	maxHostResidueLines      = 15
	maxEnvelopeTextChars     = 1000
	maxSummaryMarkdownBytes  = 48 * 1024
	hostDossierDefaultStatus = "DOSSIER"
)

// ErrorEnvelopeExcerpt holds concise ADR-0049 error envelope fields extracted
// from a subprocess invocation's stdout or stderr.
type ErrorEnvelopeExcerpt struct {
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Hint    string `json:"hint,omitempty"`
}

// InvocationExcerpt captures the most relevant subprocess invocation from a
// failed step diagnostic bundle.
type InvocationExcerpt struct {
	Command       string                `json:"command,omitempty"`
	Argv          []string              `json:"argv,omitempty"`
	ExitCode      int                   `json:"exitCode"`
	StdoutExcerpt string                `json:"stdoutExcerpt,omitempty"`
	StderrExcerpt string                `json:"stderrExcerpt,omitempty"`
	ErrorEnvelope *ErrorEnvelopeExcerpt `json:"errorEnvelope,omitempty"`
}

// FailureCard is a compact, redacted, one-glance summary of a failed step
// diagnostic bundle or host dossier.
type FailureCard struct {
	Kind         string             `json:"kind"`
	RunID        string             `json:"runId,omitempty"`
	StepName     string             `json:"stepName,omitempty"`
	StepSlug     string             `json:"stepSlug,omitempty"`
	ClaimIDs     []string           `json:"claimIds,omitempty"`
	Status       string             `json:"status,omitempty"`
	DurationMs   int64              `json:"durationMs,omitempty"`
	StartedAt    time.Time          `json:"startedAt,omitempty"`
	Error        string             `json:"error,omitempty"`
	BundlePath   string             `json:"bundlePath"`
	Invocation   *InvocationExcerpt `json:"invocation,omitempty"`
	HostErrors   []string           `json:"hostErrors,omitempty"`
	HostResidue  []string           `json:"hostResidue,omitempty"`
	PortsSummary string             `json:"portsSummary,omitempty"`
}

// CollectFailureCards scans reportDir recursively for failed step diagnostic
// bundles (diag/<run>/<step>/summary.json) and unreferenced host dossiers
// (directories containing ports.json and host.log), returning deterministically
// sorted FailureCards. A missing reportDir returns (nil, nil).
func CollectFailureCards(reportDir string) ([]FailureCard, error) {
	if strings.TrimSpace(reportDir) == "" {
		return nil, nil
	}
	info, err := os.Stat(reportDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("stat report directory %q: %w", reportDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("report path %q is not a directory", reportDir)
	}

	absReport, err := filepath.Abs(reportDir)
	if err != nil {
		absReport = filepath.Clean(reportDir)
	}

	type dossierCandidate struct {
		dir     string
		relPath string
	}

	var (
		cards         []FailureCard
		stepDirs      = make(map[string]struct{})
		dossierDirs   []dossierCandidate
		referencedRaw []string
	)

	walkErr := filepath.WalkDir(absReport, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		base := d.Name()
		if base != "summary.json" && base != "ports.json" {
			return nil
		}
		dir := filepath.Dir(path)
		relDir, relErr := filepath.Rel(absReport, dir)
		if relErr != nil {
			relDir = dir
		}
		relDirSlash := filepath.ToSlash(relDir)

		if base == "summary.json" {
			sum, ok, parseErr := readDiagSummary(path, relDirSlash)
			if parseErr != nil {
				return nil
			}
			if !ok {
				return nil
			}
			stepDirs[filepath.Clean(dir)] = struct{}{}
			if sum.Error != "" {
				referencedRaw = append(referencedRaw, sum.Error)
			}
			if strings.ToUpper(strings.TrimSpace(sum.Status)) == "PASS" && strings.TrimSpace(sum.Error) == "" {
				return nil
			}
			card := buildStepCard(dir, relDirSlash, sum)
			cards = append(cards, card)
			return nil
		}

		// Record potential host dossiers (must contain sibling host.log).
		if fileExists(filepath.Join(dir, "host.log")) {
			dossierDirs = append(dossierDirs, dossierCandidate{
				dir:     filepath.Clean(dir),
				relPath: relDirSlash,
			})
		}
		return nil
	})
	if walkErr != nil {
		return nil, fmt.Errorf("walk report directory %q: %w", reportDir, walkErr)
	}

	for _, cand := range dossierDirs {
		if _, isStep := stepDirs[cand.dir]; isStep {
			continue
		}
		if isDossierReferenced(cand.dir, cand.relPath, referencedRaw) {
			continue
		}
		card, ok := buildHostDossierCard(cand.dir, cand.relPath)
		if ok {
			cards = append(cards, card)
		}
	}

	sort.Slice(cards, func(i, j int) bool {
		a, b := cards[i], cards[j]
		if !a.StartedAt.Equal(b.StartedAt) {
			if a.StartedAt.IsZero() != b.StartedAt.IsZero() {
				return !a.StartedAt.IsZero()
			}
			return a.StartedAt.Before(b.StartedAt)
		}
		if a.StepSlug != b.StepSlug {
			return a.StepSlug < b.StepSlug
		}
		return a.BundlePath < b.BundlePath
	})

	return cards, nil
}

// RenderFailureSummaryFromDir scans reportDir for failure cards and renders
// them as compact Markdown suitable for $GITHUB_STEP_SUMMARY or terminal output.
func RenderFailureSummaryFromDir(reportDir string) (string, int, error) {
	cards, err := CollectFailureCards(reportDir)
	if err != nil {
		return "", 0, err
	}
	return RenderFailureSummaryMarkdown(cards), len(cards), nil
}

// RenderFailureSummaryMarkdown formats failure cards into compact, redacted
// Markdown capped to fit comfortably inside GitHub Step Summary limits.
// Returns an empty string when cards is empty.
func RenderFailureSummaryMarkdown(cards []FailureCard) string {
	if len(cards) == 0 {
		return ""
	}

	var out strings.Builder
	header := fmt.Sprintf("## Journey Failures (%d)\n", len(cards))
	out.WriteString(header)

	included := 0
	for i, card := range cards {
		section := renderSingleCard(card)
		remaining := len(cards) - (i + 1)
		reserve := 0
		if remaining > 0 {
			reserve = len(truncationNotice(i+1, len(cards)))
		}
		if out.Len()+len(section)+reserve <= maxSummaryMarkdownBytes {
			out.WriteString(section)
			included++
			continue
		}
		if included == 0 {
			notice := truncationNotice(1, len(cards))
			budget := maxSummaryMarkdownBytes - out.Len() - len(notice)
			if budget > 0 {
				out.WriteString(truncateUTF8(section, budget))
				if !strings.HasSuffix(out.String(), "\n") {
					out.WriteByte('\n')
				}
				included = 1
			}
		}
		out.WriteString(truncationNotice(included, len(cards)))
		break
	}
	return out.String()
}

func truncationNotice(shown, total int) string {
	return fmt.Sprintf("\n> **Truncated:** showing %d of %d failure cards (output capped at %d KB). See uploaded diagnostic artifacts for full details.\n", shown, total, maxSummaryMarkdownBytes/1024)
}

func renderSingleCard(card FailureCard) string {
	var b strings.Builder
	title := strings.TrimSpace(card.StepName)
	if title == "" {
		title = strings.TrimSpace(card.StepSlug)
	}
	if title == "" {
		title = card.BundlePath
	}
	title = RedactText(title, nil)

	status := strings.TrimSpace(card.Status)
	if status != "" {
		fmt.Fprintf(&b, "\n### %s (`%s`)\n\n", title, inlineCodeSafe(RedactText(status, nil)))
	} else {
		fmt.Fprintf(&b, "\n### %s\n\n", title)
	}

	var meta []string
	if card.Kind != "" && card.Kind != CardKindStep {
		meta = append(meta, fmt.Sprintf("**Kind:** `%s`", inlineCodeSafe(card.Kind)))
	}
	if len(card.ClaimIDs) > 0 {
		quoted := make([]string, 0, len(card.ClaimIDs))
		for _, id := range card.ClaimIDs {
			quoted = append(quoted, fmt.Sprintf("`%s`", inlineCodeSafe(RedactText(id, nil))))
		}
		meta = append(meta, "**Claims:** "+strings.Join(quoted, ", "))
	}
	if card.DurationMs > 0 {
		meta = append(meta, fmt.Sprintf("**Duration:** `%dms`", card.DurationMs))
	}
	if card.BundlePath != "" {
		meta = append(meta, fmt.Sprintf("**Bundle:** `%s`", inlineCodeSafe(card.BundlePath)))
	}
	if len(meta) > 0 {
		b.WriteString("- " + strings.Join(meta, " | ") + "\n")
	}
	if card.PortsSummary != "" {
		fmt.Fprintf(&b, "- **Ports:** `%s`\n", inlineCodeSafe(RedactText(card.PortsSummary, nil)))
	}

	if errText := RedactText(strings.TrimSpace(card.Error), nil); errText != "" {
		if strings.ContainsRune(errText, '\n') {
			b.WriteString("\n**Error:**\n")
			writeFencedBlock(&b, "text", errText)
		} else {
			fmt.Fprintf(&b, "- **Error:** %s\n", errText)
		}
	}

	if inv := card.Invocation; inv != nil {
		cmdLine := formatCommandLine(inv.Command, inv.Argv)
		if cmdLine != "" {
			fmt.Fprintf(&b, "- **Command:** `%s` (exit `%d`)\n", inlineCodeSafe(cmdLine), inv.ExitCode)
		} else {
			fmt.Fprintf(&b, "- **Exit Code:** `%d`\n", inv.ExitCode)
		}

		if env := inv.ErrorEnvelope; env != nil {
			if code := RedactText(strings.TrimSpace(env.Code), nil); code != "" {
				fmt.Fprintf(&b, "- **Error Code:** `%s`\n", inlineCodeSafe(code))
			}
			if msg := RedactText(strings.TrimSpace(env.Message), nil); msg != "" {
				fmt.Fprintf(&b, "- **Message:** %s\n", singleLine(msg))
			}
			if hint := RedactText(strings.TrimSpace(env.Hint), nil); hint != "" {
				fmt.Fprintf(&b, "- **Hint:** %s\n", singleLine(hint))
			}
		}

		if stderr := RedactText(strings.TrimSpace(inv.StderrExcerpt), nil); stderr != "" {
			b.WriteString("\n**Stderr (tail):**\n")
			writeFencedBlock(&b, "text", stderr)
		}
		if stdout := RedactText(strings.TrimSpace(inv.StdoutExcerpt), nil); stdout != "" {
			b.WriteString("\n**Stdout (tail):**\n")
			writeFencedBlock(&b, "text", stdout)
		}
	}

	if len(card.HostErrors) > 0 {
		redacted := make([]string, 0, len(card.HostErrors))
		for _, line := range card.HostErrors {
			redacted = append(redacted, RedactText(line, nil))
		}
		b.WriteString("\n**Host Errors (ERROR/FATAL):**\n")
		writeFencedBlock(&b, "jsonl", strings.Join(redacted, "\n"))
	} else if len(card.HostResidue) > 0 {
		redacted := make([]string, 0, len(card.HostResidue))
		for _, line := range card.HostResidue {
			redacted = append(redacted, RedactText(line, nil))
		}
		b.WriteString("\n**Host Residue (tail):**\n")
		writeFencedBlock(&b, "log", strings.Join(redacted, "\n"))
	}

	return b.String()
}

func formatCommandLine(command string, argv []string) string {
	var parts []string
	if len(argv) > 0 {
		parts = RedactArgv(argv, nil)
	} else if strings.TrimSpace(command) != "" {
		parts = []string{RedactText(command, nil)}
	}
	if len(parts) == 0 {
		return ""
	}
	return RedactText(strings.Join(parts, " "), nil)
}

func readDiagSummary(path, relDirSlash string) (Summary, bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Summary{}, false, err
	}
	var sum Summary
	if err := json.Unmarshal(raw, &sum); err != nil {
		return Summary{}, false, err
	}
	if sum.Schema == "kb.journey-diag-summary/v1" {
		return sum, true, nil
	}
	if isDiagBundleRelPath(relDirSlash) && (sum.Status != "" || sum.StepName != "" || sum.StepSlug != "" || sum.Error != "") {
		return sum, true, nil
	}
	return Summary{}, false, nil
}

func isDiagBundleRelPath(relDirSlash string) bool {
	parts := strings.Split(relDirSlash, "/")
	for i := 0; i < len(parts); i++ {
		if parts[i] == "diag" && len(parts)-i >= 3 {
			return true
		}
	}
	return false
}

func buildStepCard(bundleDir, relDirSlash string, sum Summary) FailureCard {
	stepName := strings.TrimSpace(sum.StepName)
	stepSlug := strings.TrimSpace(sum.StepSlug)
	if stepSlug == "" {
		stepSlug = filepath.Base(bundleDir)
	}
	if stepName == "" {
		stepName = stepSlug
	}
	status := strings.TrimSpace(sum.Status)
	if status == "" {
		status = "FAIL"
	}

	card := FailureCard{
		Kind:       CardKindStep,
		RunID:      sum.RunID,
		StepName:   stepName,
		StepSlug:   stepSlug,
		ClaimIDs:   append([]string(nil), sum.ClaimIDs...),
		Status:     status,
		DurationMs: sum.DurationMs,
		StartedAt:  sum.StartedAt,
		Error:      RedactText(strings.TrimSpace(sum.Error), nil),
		BundlePath: relDirSlash,
	}

	if inv := extractInvocationExcerpt(filepath.Join(bundleDir, "invocations.jsonl")); inv != nil {
		card.Invocation = inv
	}

	hostErrs := extractHostWindowErrors(filepath.Join(bundleDir, "host-window.jsonl"), maxHostErrorLines)
	if len(hostErrs) > 0 {
		card.HostErrors = hostErrs
	} else {
		card.HostResidue = readLastNonEmptyLines(filepath.Join(bundleDir, "host-residue.log"), maxHostResidueLines)
	}

	return card
}

func buildHostDossierCard(dir, relDirSlash string) (FailureCard, bool) {
	portsRaw, err := os.ReadFile(filepath.Join(dir, "ports.json"))
	if err != nil {
		return FailureCard{}, false
	}
	var ports struct {
		Ports       []int  `json:"ports"`
		HostPort    int    `json:"hostPort"`
		GatewayPort int    `json:"gatewayPort"`
		BaseURL     string `json:"baseUrl"`
		GatewayURL  string `json:"gatewayUrl"`
		HealthURL   string `json:"healthUrl"`
	}
	if err := json.Unmarshal(portsRaw, &ports); err != nil {
		return FailureCard{}, false
	}

	// Ensure ports.json matches the ManagedHost PortsRecord shape.
	if len(ports.Ports) == 0 && ports.HostPort == 0 && ports.GatewayPort == 0 && ports.BaseURL == "" && ports.HealthURL == "" {
		return FailureCard{}, false
	}

	var portParts []string
	if ports.HostPort > 0 {
		portParts = append(portParts, fmt.Sprintf("hostPort=%d", ports.HostPort))
	}
	if ports.GatewayPort > 0 {
		portParts = append(portParts, fmt.Sprintf("gatewayPort=%d", ports.GatewayPort))
	}
	if len(portParts) == 0 && len(ports.Ports) > 0 {
		strs := make([]string, 0, len(ports.Ports))
		for _, p := range ports.Ports {
			strs = append(strs, strconv.Itoa(p))
		}
		portParts = append(portParts, "ports="+strings.Join(strs, ","))
	}
	if ports.HealthURL != "" {
		portParts = append(portParts, "healthUrl="+RedactText(ports.HealthURL, nil))
	}

	slug := filepath.Base(dir)
	card := FailureCard{
		Kind:         CardKindHostDossier,
		StepName:     slug,
		StepSlug:     slug,
		Status:       hostDossierDefaultStatus,
		BundlePath:   relDirSlash,
		PortsSummary: strings.Join(portParts, ", "),
	}

	logPath := filepath.Join(dir, "host.log")
	hostErrs := extractHostWindowErrors(logPath, maxHostErrorLines)
	if len(hostErrs) > 0 {
		card.HostErrors = hostErrs
	} else {
		card.HostResidue = readLastNonEmptyLines(logPath, maxHostResidueLines)
	}
	return card, true
}

func isDossierReferenced(absDir, relDirSlash string, stepErrors []string) bool {
	absSlash := filepath.ToSlash(absDir)
	for _, msg := range stepErrors {
		if msg == "" {
			continue
		}
		if strings.Contains(msg, absDir) || strings.Contains(msg, absSlash) {
			return true
		}
		if relDirSlash != "" && relDirSlash != "." && strings.Contains(msg, relDirSlash) {
			return true
		}
	}
	return false
}

func extractInvocationExcerpt(path string) *InvocationExcerpt {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()

	var (
		lastAny     *InvocationRecord
		lastNonZero *InvocationRecord
	)

	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), MaxLogLineBytes)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var rec InvocationRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			continue
		}
		copied := rec
		lastAny = &copied
		if rec.ExitCode != 0 {
			lastNonZero = &copied
		}
	}

	chosen := lastNonZero
	if chosen == nil {
		chosen = lastAny
	}
	if chosen == nil {
		return nil
	}

	env := extractErrorEnvelope(chosen.Stderr, chosen.Stdout)
	return &InvocationExcerpt{
		Command:       RedactText(chosen.Command, nil),
		Argv:          RedactArgv(chosen.Argv, nil),
		ExitCode:      chosen.ExitCode,
		StdoutExcerpt: boundedRedactedTail(chosen.Stdout, maxExcerptLines, maxExcerptChars),
		StderrExcerpt: boundedRedactedTail(chosen.Stderr, maxExcerptLines, maxExcerptChars),
		ErrorEnvelope: env,
	}
}

func extractErrorEnvelope(texts ...string) *ErrorEnvelopeExcerpt {
	for _, raw := range texts {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if env := parseEnvelopeFromObject(trimmed); env != nil {
			return env
		}
		// Fall back to scanning embedded JSON objects from the end.
		lines := strings.Split(trimmed, "\n")
		for i := len(lines) - 1; i >= 0; i-- {
			line := strings.TrimSpace(lines[i])
			if !strings.HasPrefix(line, "{") || !strings.HasSuffix(line, "}") {
				continue
			}
			if env := parseEnvelopeFromObject(line); env != nil {
				return env
			}
		}
		if idx := strings.LastIndexByte(trimmed, '{'); idx >= 0 {
			if end := strings.LastIndexByte(trimmed, '}'); end > idx {
				if env := parseEnvelopeFromObject(trimmed[idx : end+1]); env != nil {
					return env
				}
			}
		}
		// Handle multi-line JSON object appended after plain text by walking '{' candidates backwards.
		if env := findLastEmbeddedEnvelope(trimmed); env != nil {
			return env
		}
	}
	return nil
}

func findLastEmbeddedEnvelope(text string) *ErrorEnvelopeExcerpt {
	end := strings.LastIndexByte(text, '}')
	if end < 0 {
		return nil
	}
	limit := 0
	for start := end - 1; start >= 0 && limit < 32; start-- {
		if text[start] != '{' {
			continue
		}
		limit++
		if env := parseEnvelopeFromObject(text[start : end+1]); env != nil {
			return env
		}
	}
	return nil
}

func parseEnvelopeFromObject(raw string) *ErrorEnvelopeExcerpt {
	var parsed struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Hint    string `json:"hint"`
		Error   *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Hint    string `json:"hint"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil
	}
	var code, msg, hint string
	if parsed.Error != nil && strings.TrimSpace(parsed.Error.Code) != "" {
		code = parsed.Error.Code
		msg = parsed.Error.Message
		hint = parsed.Error.Hint
	} else if strings.TrimSpace(parsed.Code) != "" {
		code = parsed.Code
		msg = parsed.Message
		hint = parsed.Hint
	} else {
		return nil
	}
	return &ErrorEnvelopeExcerpt{
		Code:    truncateChars(RedactText(strings.TrimSpace(code), nil), 120),
		Message: truncateChars(RedactText(strings.TrimSpace(msg), nil), maxEnvelopeTextChars),
		Hint:    truncateChars(RedactText(strings.TrimSpace(hint), nil), maxEnvelopeTextChars),
	}
}

func extractHostWindowErrors(path string, maxLines int) []string {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()

	var matched []string
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), MaxLogLineBytes)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || !isHighSeverityLogLine(line) {
			continue
		}
		matched = append(matched, RedactText(line, nil))
		if len(matched) > maxLines {
			matched = matched[len(matched)-maxLines:]
		}
	}
	return matched
}

func isHighSeverityLogLine(line string) bool {
	if !strings.HasPrefix(line, "{") {
		return false
	}
	var rec struct {
		Level json.RawMessage `json:"level"`
	}
	if err := json.Unmarshal([]byte(line), &rec); err != nil || len(rec.Level) == 0 {
		return false
	}
	var strLevel string
	if json.Unmarshal(rec.Level, &strLevel) == nil {
		switch strings.ToUpper(strings.TrimSpace(strLevel)) {
		case "ERROR", "FATAL":
			return true
		default:
			return false
		}
	}
	var numLevel float64
	if json.Unmarshal(rec.Level, &numLevel) == nil {
		return numLevel >= 50
	}
	return false
}

func readLastNonEmptyLines(path string, maxLines int) []string {
	data, err := readTail(path, DefaultResidueTailBytes)
	if err != nil || len(data) == 0 {
		return nil
	}
	rawLines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	var nonEmpty []string
	for _, line := range rawLines {
		trimmed := strings.TrimRight(line, " \t")
		if strings.TrimSpace(trimmed) == "" {
			continue
		}
		nonEmpty = append(nonEmpty, RedactText(trimmed, nil))
	}
	if len(nonEmpty) > maxLines {
		nonEmpty = nonEmpty[len(nonEmpty)-maxLines:]
	}
	return nonEmpty
}

func boundedRedactedTail(raw string, maxLines, maxChars int) string {
	trimmed := strings.TrimRight(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	if strings.TrimSpace(trimmed) == "" {
		return ""
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	joined := RedactText(strings.Join(lines, "\n"), nil)
	if len(joined) > maxChars {
		joined = tailUTF8(joined, maxChars)
	}
	return joined
}

func truncateChars(s string, maxChars int) string {
	if len(s) <= maxChars {
		return s
	}
	return truncateUTF8(s, maxChars) + "..."
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut]
}

func tailUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	start := len(s) - maxBytes
	for start < len(s) && (s[start]&0xC0) == 0x80 {
		start++
	}
	return s[start:]
}

func writeFencedBlock(b *strings.Builder, lang, content string) {
	fence := "```"
	for strings.Contains(content, fence) {
		fence += "`"
	}
	fmt.Fprintf(b, "%s%s\n%s\n%s\n", fence, lang, content, fence)
}

func inlineCodeSafe(s string) string {
	s = strings.ReplaceAll(s, "`", "'")
	return singleLine(s)
}

func singleLine(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	return s
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}
