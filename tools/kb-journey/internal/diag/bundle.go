package diag

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultWindowSkew widens the host structured log window on both ends to
	// tolerate clock granularity between the runner and the host logger.
	DefaultWindowSkew = 2 * time.Second

	// DefaultResidueTailBytes limits host-residue.log copied into a bundle.
	DefaultResidueTailBytes int64 = 64 * 1024

	// MaxLogLineBytes allows large structured JSON log lines when scanning.
	MaxLogLineBytes = 4 * 1024 * 1024
)

var nonSlugCharsRe = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

// InvocationRecord describes one subprocess call recorded during a step.
type InvocationRecord struct {
	Command    string    `json:"command"`
	Argv       []string  `json:"argv"`
	Cwd        string    `json:"cwd,omitempty"`
	StartedAt  time.Time `json:"startedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	ExitCode   int       `json:"exitCode"`
	Stdout     string    `json:"stdout,omitempty"`
	Stderr     string    `json:"stderr,omitempty"`
	ClaimID    string    `json:"claimId,omitempty"`
	Error      string    `json:"error,omitempty"`
}

// BundleInput supplies the evidence sources for a single failed step bundle.
type BundleInput struct {
	ReportDir       string
	RunID           string
	StepName        string
	StepSlug        string
	ClaimIDs        []string
	Status          string
	ErrorMessage    string
	StartedAt       time.Time
	FinishedAt      time.Time
	WindowSkew      time.Duration
	HostStateDir    string
	ConfigPath      string
	Invocations     []InvocationRecord
	Env             map[string]string
	ExtraSecrets    []string
	ResidueTailSize int64
}

// Summary is written to summary.json inside each diagnostic bundle.
type Summary struct {
	Schema     string    `json:"schema"`
	RunID      string    `json:"runId"`
	StepName   string    `json:"stepName"`
	StepSlug   string    `json:"stepSlug"`
	ClaimIDs   []string  `json:"claimIds,omitempty"`
	Status     string    `json:"status"`
	Error      string    `json:"error,omitempty"`
	StartedAt  time.Time `json:"startedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	DurationMs int64     `json:"durationMs"`
	Artifacts  []string  `json:"artifacts"`
}

// SanitizeSlug converts an arbitrary run ID or step name into a safe single
// path segment that cannot escape its parent directory.
func SanitizeSlug(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.ReplaceAll(s, "/", "-")
	s = strings.ReplaceAll(s, `\`, "-")
	s = nonSlugCharsRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-.")
	if s == "" || s == "." || s == ".." {
		return "unnamed"
	}
	if len(s) > 96 {
		s = strings.Trim(s[:96], "-.")
		if s == "" {
			return "unnamed"
		}
	}
	return s
}

// BundleDir returns <reportDir>/diag/<runSlug>/<stepSlug> after verifying
// containment inside <reportDir>/diag.
func BundleDir(reportDir, runID, stepSlug string) (string, error) {
	if strings.TrimSpace(reportDir) == "" {
		return "", errors.New("report directory is required")
	}
	diagRoot := filepath.Clean(filepath.Join(reportDir, "diag"))
	runSeg := SanitizeSlug(runID)
	stepSeg := SanitizeSlug(stepSlug)
	dir := filepath.Join(diagRoot, runSeg, stepSeg)
	rel, err := filepath.Rel(diagRoot, dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("diagnostic bundle path escapes %s", diagRoot)
	}
	return dir, nil
}

// WriteBundle writes a redacted failure diagnostic bundle under
// <reportDir>/diag/<runId>/<stepSlug>/ containing:
//   - summary.json
//   - host-window.jsonl (if host structured logs exist; handles host.jsonl.1 rotation)
//   - host-residue.log (if host.log exists)
//   - redacted-config.jsonc (if ConfigPath exists)
//   - invocations.jsonl (if Invocations is non-empty)
func WriteBundle(in BundleInput) (string, Summary, error) {
	slug := in.StepSlug
	if slug == "" {
		slug = in.StepName
	}
	dir, err := BundleDir(in.ReportDir, in.RunID, slug)
	if err != nil {
		return "", Summary{}, err
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", Summary{}, fmt.Errorf("create diagnostic bundle dir: %w", err)
	}

	skew := in.WindowSkew
	if skew <= 0 {
		skew = DefaultWindowSkew
	}
	tailLimit := in.ResidueTailSize
	if tailLimit <= 0 {
		tailLimit = DefaultResidueTailBytes
	}

	artifacts := make([]string, 0, 5)

	if in.HostStateDir != "" {
		windowLines, winErr := extractHostWindow(in.HostStateDir, in.StartedAt, in.FinishedAt, skew, in.Env, in.ExtraSecrets)
		if winErr == nil && len(windowLines) > 0 {
			content := strings.Join(windowLines, "\n") + "\n"
			if err := writeFileAtomic(filepath.Join(dir, "host-window.jsonl"), []byte(content), 0o600); err != nil {
				return "", Summary{}, err
			}
			artifacts = append(artifacts, "host-window.jsonl")
		}

		residuePath := filepath.Join(in.HostStateDir, "host.log")
		if _, statErr := os.Stat(residuePath); os.IsNotExist(statErr) && in.Env != nil {
			if alt := strings.TrimSpace(in.Env["KB_HOST_STDOUT_LOG"]); alt != "" {
				residuePath = alt
			}
		}
		if data, readErr := readTail(residuePath, tailLimit); readErr == nil && len(data) > 0 {
			redacted := RedactText(string(data), in.Env, in.ExtraSecrets...)
			if err := writeFileAtomic(filepath.Join(dir, "host-residue.log"), []byte(redacted), 0o600); err != nil {
				return "", Summary{}, err
			}
			artifacts = append(artifacts, "host-residue.log")
		}
	}

	if in.ConfigPath != "" {
		if raw, readErr := os.ReadFile(in.ConfigPath); readErr == nil {
			redacted := RedactText(string(raw), in.Env, in.ExtraSecrets...)
			if err := writeFileAtomic(filepath.Join(dir, "redacted-config.jsonc"), []byte(redacted), 0o600); err != nil {
				return "", Summary{}, err
			}
			artifacts = append(artifacts, "redacted-config.jsonc")
		}
	}

	if len(in.Invocations) > 0 {
		var buf strings.Builder
		for _, rec := range in.Invocations {
			safe := InvocationRecord{
				Command:    RedactText(rec.Command, in.Env, in.ExtraSecrets...),
				Argv:       RedactArgv(rec.Argv, in.Env, in.ExtraSecrets...),
				Cwd:        rec.Cwd,
				StartedAt:  rec.StartedAt,
				FinishedAt: rec.FinishedAt,
				ExitCode:   rec.ExitCode,
				Stdout:     RedactText(rec.Stdout, in.Env, in.ExtraSecrets...),
				Stderr:     RedactText(rec.Stderr, in.Env, in.ExtraSecrets...),
				ClaimID:    rec.ClaimID,
				Error:      RedactText(rec.Error, in.Env, in.ExtraSecrets...),
			}
			encoded, mErr := json.Marshal(safe)
			if mErr != nil {
				return "", Summary{}, fmt.Errorf("marshal invocation record: %w", mErr)
			}
			buf.Write(encoded)
			buf.WriteByte('\n')
		}
		if err := writeFileAtomic(filepath.Join(dir, "invocations.jsonl"), []byte(buf.String()), 0o600); err != nil {
			return "", Summary{}, err
		}
		artifacts = append(artifacts, "invocations.jsonl")
	}

	dur := int64(0)
	if !in.StartedAt.IsZero() && !in.FinishedAt.IsZero() && !in.FinishedAt.Before(in.StartedAt) {
		dur = in.FinishedAt.Sub(in.StartedAt).Milliseconds()
	}
	status := in.Status
	if status == "" {
		status = "FAIL"
	}
	artifacts = append([]string{"summary.json"}, artifacts...)
	summary := Summary{
		Schema:     "kb.journey-diag-summary/v1",
		RunID:      in.RunID,
		StepName:   in.StepName,
		StepSlug:   SanitizeSlug(slug),
		ClaimIDs:   append([]string(nil), in.ClaimIDs...),
		Status:     status,
		Error:      RedactText(in.ErrorMessage, in.Env, in.ExtraSecrets...),
		StartedAt:  in.StartedAt.UTC(),
		FinishedAt: in.FinishedAt.UTC(),
		DurationMs: dur,
		Artifacts:  artifacts,
	}
	data, err := json.MarshalIndent(summary, "", "  ")
	if err != nil {
		return "", Summary{}, err
	}
	if err := writeFileAtomic(filepath.Join(dir, "summary.json"), append(data, '\n'), 0o600); err != nil {
		return "", Summary{}, err
	}
	return dir, summary, nil
}

// CopyArtifact copies an external artifact (such as Playwright trace.zip or
// error-context.md) safely into bundleDir. Text artifacts (.md, .txt, .log,
// .json, .jsonl) are redacted before write; binary artifacts (.zip, .png, etc.)
// are copied verbatim.
func CopyArtifact(bundleDir, destName, srcPath string, env map[string]string, extraSecrets ...string) (string, error) {
	if bundleDir == "" || destName == "" || srcPath == "" {
		return "", errors.New("bundleDir, destName, and srcPath are required")
	}
	base := filepath.Base(destName)
	if base != destName || base == "." || base == ".." || strings.ContainsAny(destName, `/\`) {
		return "", fmt.Errorf("artifact destination name %q must be a single filename", destName)
	}
	if err := os.MkdirAll(bundleDir, 0o750); err != nil {
		return "", err
	}
	dst := filepath.Join(bundleDir, base)
	ext := strings.ToLower(filepath.Ext(base))
	switch ext {
	case ".md", ".txt", ".log", ".json", ".jsonl", ".jsonc":
		raw, err := os.ReadFile(srcPath)
		if err != nil {
			return "", err
		}
		redacted := RedactText(string(raw), env, extraSecrets...)
		if err := writeFileAtomic(dst, []byte(redacted), 0o600); err != nil {
			return "", err
		}
		return dst, nil
	default:
		in, err := os.Open(srcPath)
		if err != nil {
			return "", err
		}
		defer in.Close()
		tmp, err := os.CreateTemp(bundleDir, "."+base+".tmp-*")
		if err != nil {
			return "", err
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName)
		if _, err := io.Copy(tmp, in); err != nil {
			_ = tmp.Close()
			return "", err
		}
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return "", err
		}
		if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
			return "", err
		}
		if err := os.Rename(tmpName, dst); err != nil {
			return "", err
		}
		return dst, nil
	}
}

// extractHostWindow reads rotated host.jsonl.N files oldest-first followed by
// host.jsonl, filters records to [start-skew, end+skew], and redacts each line.
func extractHostWindow(hostStateDir string, start, end time.Time, skew time.Duration, env map[string]string, extraSecrets []string) ([]string, error) {
	files, err := listRotatedStructuredLogs(hostStateDir)
	if err != nil {
		return nil, err
	}
	filterWindow := !start.IsZero() && !end.IsZero()
	winStart := start.Add(-skew)
	winEnd := end.Add(skew)

	var lines []string
	for _, path := range files {
		file, openErr := os.Open(path)
		if openErr != nil {
			continue
		}
		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 0, 64*1024), MaxLogLineBytes)
		for scanner.Scan() {
			raw := strings.TrimSpace(scanner.Text())
			if raw == "" {
				continue
			}
			if filterWindow {
				ts, ok := parseLogTimestamp(raw)
				if !ok {
					continue
				}
				if ts.Before(winStart) || ts.After(winEnd) {
					continue
				}
			}
			lines = append(lines, RedactText(raw, env, extraSecrets...))
		}
		_ = file.Close()
	}
	return lines, nil
}

// listRotatedStructuredLogs returns host.jsonl.N files sorted from oldest
// (highest N) to newest (lowest N), followed by the active host.jsonl.
func listRotatedStructuredLogs(hostStateDir string) ([]string, error) {
	entries, err := os.ReadDir(hostStateDir)
	if err != nil {
		return nil, err
	}
	type rotated struct {
		gen  int
		path string
	}
	var older []rotated
	var active string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name == "host.jsonl" {
			active = filepath.Join(hostStateDir, name)
			continue
		}
		if strings.HasPrefix(name, "host.jsonl.") {
			suffix := strings.TrimPrefix(name, "host.jsonl.")
			gen, convErr := strconv.Atoi(suffix)
			if convErr != nil || gen <= 0 {
				continue
			}
			older = append(older, rotated{gen: gen, path: filepath.Join(hostStateDir, name)})
		}
	}
	sort.Slice(older, func(i, j int) bool { return older[i].gen > older[j].gen })
	files := make([]string, 0, len(older)+1)
	for _, item := range older {
		files = append(files, item.path)
	}
	if active != "" {
		files = append(files, active)
	}
	return files, nil
}

func parseLogTimestamp(line string) (time.Time, bool) {
	var rec struct {
		Time      json.RawMessage `json:"time"`
		Timestamp json.RawMessage `json:"timestamp"`
		TS        json.RawMessage `json:"ts"`
	}
	if err := json.Unmarshal([]byte(line), &rec); err != nil {
		return time.Time{}, false
	}
	for _, raw := range []json.RawMessage{rec.Time, rec.Timestamp, rec.TS} {
		if len(raw) == 0 {
			continue
		}
		// Numeric epoch milliseconds (pino default) or seconds.
		var num float64
		if json.Unmarshal(raw, &num) == nil && num > 0 {
			if num > 1e12 {
				return time.UnixMilli(int64(num)).UTC(), true
			}
			sec := int64(num)
			nsec := int64((num - float64(sec)) * float64(time.Second))
			return time.Unix(sec, nsec).UTC(), true
		}
		var text string
		if json.Unmarshal(raw, &text) == nil && text != "" {
			if t, err := time.Parse(time.RFC3339Nano, text); err == nil {
				return t.UTC(), true
			}
			if t, err := time.Parse(time.RFC3339, text); err == nil {
				return t.UTC(), true
			}
		}
	}
	return time.Time{}, false
}

func readTail(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := info.Size()
	if size == 0 {
		return nil, nil
	}
	offset := int64(0)
	if size > maxBytes {
		offset = size - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
