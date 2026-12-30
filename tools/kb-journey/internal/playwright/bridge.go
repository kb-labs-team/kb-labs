// Package playwright bridges `playwright test --reporter=json` output into
// strict kb.qa-case-run/v3 claims and copies failure trace/context artifacts
// into internal/diag bundles.
package playwright

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

var claimIDRe = regexp.MustCompile(`\b((?:S|PC)-[0-9]{3}\.[0-9]+)\b`)

// ReportError mirrors a top-level error entry in Playwright's JSON reporter output
// (such as globalSetup/teardown failures, syntax/import errors, or worker crashes).
type ReportError struct {
	Message string `json:"message,omitempty"`
	Value   string `json:"value,omitempty"`
	Stack   string `json:"stack,omitempty"`
}

// Report mirrors the subset of Playwright's JSON reporter output.
type Report struct {
	Suites []Suite       `json:"suites"`
	Errors []ReportError `json:"errors,omitempty"`
}

// Suite is a recursive Playwright test suite node.
type Suite struct {
	Title  string  `json:"title"`
	File   string  `json:"file,omitempty"`
	Suites []Suite `json:"suites,omitempty"`
	Specs  []Spec  `json:"specs,omitempty"`
}

// Spec describes one test case inside a Playwright suite.
type Spec struct {
	Title string   `json:"title"`
	OK    bool     `json:"ok"`
	Tags  []string `json:"tags,omitempty"`
	Tests []Test   `json:"tests,omitempty"`
}

// Test represents one Playwright project/browser execution of a Spec.
type Test struct {
	ProjectName string   `json:"projectName,omitempty"`
	Status      string   `json:"status"`
	Results     []Result `json:"results,omitempty"`
}

// Result captures one attempt result and its attachments.
type Result struct {
	Status      string       `json:"status"`
	Duration    int          `json:"duration"`
	Error       *ResultError `json:"error,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
}

// ResultError holds Playwright's failure message.
type ResultError struct {
	Message string `json:"message,omitempty"`
}

// Attachment points to a trace zip, error-context.md, screenshot, etc.
type Attachment struct {
	Name        string `json:"name"`
	ContentType string `json:"contentType,omitempty"`
	Path        string `json:"path,omitempty"`
}

// ParseOptions controls how Playwright JSON results map to v3 claims.
type ParseOptions struct {
	RunID        string
	Mode         string
	ReportDir    string
	AllowFlaky   bool
	CandidateID  string
	Profile      map[string]string
	Env          map[string]string
	ExtraSecrets []string
}

// FailureArtifacts groups the failing test metadata and attachment paths
// extracted from a Playwright report.
type FailureArtifacts struct {
	Title       string
	ClaimIDs    []string
	Message     string
	Attachments []Attachment
	BundleDir   string
}

// ParsedReport contains the generated strict v3 CaseRun, failure records, and
// execution telemetry extracted from Playwright's JSON report.
type ParsedReport struct {
	CaseRun         *cases.CaseRun
	Failures        []FailureArtifacts
	TotalSpecs      int
	ExecutedSpecs   int
	TotalTests      int
	TotalResults    int
	FailedCount     int
	SkippedCount    int
	FlakyCount      int
	ReportErrors    []string
	FailedClaimIDs  []string
	SkippedClaimIDs []string
	FlakyClaimIDs   []string
}

// ParseReport converts Playwright `--reporter=json` output into strict
// kb.qa-case-run/v3 claims (kind: "e2e"). Skipped specs are omitted so they are
// never falsely reported as PASS.
func ParseReport(data []byte, opts ParseOptions) (*ParsedReport, error) {
	var rep Report
	if err := json.Unmarshal(data, &rep); err != nil {
		return nil, fmt.Errorf("decode playwright JSON report: %w", err)
	}
	if opts.Mode == "" {
		opts.Mode = "local"
	}
	if opts.RunID == "" {
		opts.RunID = fmt.Sprintf("playwright-%d", time.Now().UTC().UnixNano())
	}

	claims := make([]cases.Claim, 0)
	var failures []FailureArtifacts
	now := time.Now().UTC()
	var (
		totalSpecs      int
		executedSpecs   int
		allSkippedSpecs int
		totalTests      int
		totalResults    int
		failedCount     int
		skippedCount    int
		flakyCount      int
		failedClaimIDs  []string
		skippedClaimIDs []string
		flakyClaimIDs   []string
	)
	failedSeen := make(map[string]bool)
	skippedSeen := make(map[string]bool)
	flakySeen := make(map[string]bool)

	var reportErrors []string
	for _, re := range rep.Errors {
		msg := strings.TrimSpace(re.Message)
		if msg == "" {
			msg = strings.TrimSpace(re.Value)
		}
		if msg == "" {
			msg = strings.TrimSpace(re.Stack)
		}
		if msg == "" {
			msg = "<unspecified playwright report error>"
		}
		reportErrors = append(reportErrors, diag.RedactText(msg, opts.Env, opts.ExtraSecrets...))
	}

	var walk func(s Suite, parentTitles []string)
	walk = func(s Suite, parentTitles []string) {
		titles := parentTitles
		if s.Title != "" {
			titles = append(append([]string(nil), parentTitles...), s.Title)
		}
		for _, spec := range s.Specs {
			fullTitle := strings.Join(append(append([]string(nil), titles...), spec.Title), " > ")
			claimIDs := extractClaimIDs(fullTitle, spec.Tags)
			if len(spec.Tests) == 0 {
				skippedCount++
				appendUniqueStrings(&skippedClaimIDs, skippedSeen, claimIDs)
				continue
			}
			totalSpecs++
			insp := inspectSpec(spec, opts.AllowFlaky)
			totalTests += insp.totalTests
			totalResults += insp.totalResults
			skippedCount += insp.skippedTests
			if insp.skippedTests > 0 {
				appendUniqueStrings(&skippedClaimIDs, skippedSeen, claimIDs)
			}
			if insp.flakyTests > 0 {
				flakyCount++
				appendUniqueStrings(&flakyClaimIDs, flakySeen, claimIDs)
			}
			if insp.failedTests > 0 {
				failedCount++
				appendUniqueStrings(&failedClaimIDs, failedSeen, claimIDs)
			}
			if insp.allSkipped {
				allSkippedSpecs++
				continue
			}
			executedSpecs++
			if insp.emitStatus == "" {
				continue
			}
			status := insp.emitStatus
			failedMsg := insp.errMsg
			failedAttachments := insp.attachments

			var logArt cases.EvidenceArtifact
			if opts.ReportDir != "" {
				slug := diag.SanitizeSlug(fullTitle)
				msg := fmt.Sprintf("spec=%s status=%s\n", fullTitle, status)
				if failedMsg != "" {
					msg += "error=" + failedMsg + "\n"
				}
				if art, err := cases.WriteEvidenceArtifact(opts.ReportDir, opts.RunID, slug+".log", msg, opts.Env, opts.ExtraSecrets...); err == nil {
					logArt = art
				}
			}

			if status == "FAIL" {
				failRec := FailureArtifacts{
					Title:       fullTitle,
					ClaimIDs:    claimIDs,
					Message:     failedMsg,
					Attachments: failedAttachments,
				}
				if opts.ReportDir != "" {
					bdir, _, bErr := diag.WriteBundle(diag.BundleInput{
						ReportDir:    opts.ReportDir,
						RunID:        opts.RunID,
						StepName:     fullTitle,
						StepSlug:     diag.SanitizeSlug(fullTitle),
						ClaimIDs:     claimIDs,
						Status:       "FAIL",
						ErrorMessage: failedMsg,
						StartedAt:    now,
						FinishedAt:   now,
						Env:          opts.Env,
						ExtraSecrets: opts.ExtraSecrets,
					})
					if bErr == nil {
						failRec.BundleDir = bdir
						_, _ = CopyFailureAttachments(failedAttachments, bdir, opts.Env, opts.ExtraSecrets...)
					}
				}
				failures = append(failures, failRec)
			}

			for _, cid := range claimIDs {
				claims = append(claims, cases.Claim{
					ClaimID:   cid,
					Kind:      "e2e",
					Status:    status,
					LogRef:    logArt.Ref,
					LogDigest: logArt.Digest,
				})
			}
		}
		for _, child := range s.Suites {
			walk(child, titles)
		}
	}

	for _, s := range rep.Suites {
		walk(s, nil)
	}
	if totalSpecs == 0 {
		if len(reportErrors) > 0 {
			return nil, fmt.Errorf("playwright report contained 0 specs and %d top-level error(s): %s", len(reportErrors), strings.Join(reportErrors, "; "))
		}
		return nil, errors.New("playwright report contained 0 specs — refusing silent pass")
	}
	if executedSpecs == 0 {
		return nil, fmt.Errorf("playwright executed 0 of %d specs (%d skipped) — refusing silent-skip pass", totalSpecs, allSkippedSpecs)
	}

	caseRun := &cases.CaseRun{
		Schema:      cases.CaseRunSchema,
		RunID:       opts.RunID,
		Mode:        opts.Mode,
		CandidateID: opts.CandidateID,
		Profile:     opts.Profile,
		Claims:      claims,
	}
	return &ParsedReport{
		CaseRun:         caseRun,
		Failures:        failures,
		TotalSpecs:      totalSpecs,
		ExecutedSpecs:   executedSpecs,
		TotalTests:      totalTests,
		TotalResults:    totalResults,
		FailedCount:     failedCount,
		SkippedCount:    skippedCount,
		FlakyCount:      flakyCount,
		ReportErrors:    reportErrors,
		FailedClaimIDs:  failedClaimIDs,
		SkippedClaimIDs: skippedClaimIDs,
		FlakyClaimIDs:   flakyClaimIDs,
	}, nil
}

// CopyFailureAttachments copies trace.zip, error-context.md, and related
// failure attachments into a diagnostic bundle directory.
func CopyFailureAttachments(attachments []Attachment, bundleDir string, env map[string]string, extraSecrets ...string) ([]string, error) {
	var copied []string
	for _, att := range attachments {
		if att.Path == "" {
			continue
		}
		destName := attachmentDestName(att)
		if destName == "" {
			continue
		}
		dst, err := diag.CopyArtifact(bundleDir, destName, att.Path, env, extraSecrets...)
		if err != nil {
			continue
		}
		copied = append(copied, dst)
	}
	return copied, nil
}

func attachmentDestName(att Attachment) string {
	base := strings.ToLower(filepath.Base(att.Path))
	name := strings.ToLower(att.Name)
	switch {
	case name == "trace" || base == "trace.zip" || strings.HasSuffix(base, ".zip"):
		if strings.HasSuffix(base, ".zip") {
			return filepath.Base(att.Path)
		}
		return "trace.zip"
	case name == "error-context" || base == "error-context.md":
		return "error-context.md"
	case strings.HasSuffix(base, ".md") || strings.HasSuffix(base, ".png") || strings.HasSuffix(base, ".log"):
		return filepath.Base(att.Path)
	default:
		return ""
	}
}

type specInspection struct {
	totalTests   int
	totalResults int
	failedTests  int
	skippedTests int
	flakyTests   int
	passedTests  int
	allSkipped   bool
	emitStatus   string
	errMsg       string
	attachments  []Attachment
}

func inspectSpec(spec Spec, allowFlaky bool) specInspection {
	if len(spec.Tests) == 0 {
		return specInspection{allSkipped: true}
	}
	out := specInspection{
		totalTests: len(spec.Tests),
	}
	for _, test := range spec.Tests {
		out.totalResults += len(test.Results)
		hadFailedAttempt := false
		lastStatus := ""
		for _, res := range test.Results {
			if res.Status == "failed" || res.Status == "timedOut" || res.Status == "interrupted" {
				hadFailedAttempt = true
				if out.errMsg == "" && res.Error != nil && res.Error.Message != "" {
					out.errMsg = res.Error.Message
				}
				out.attachments = append(out.attachments, res.Attachments...)
			}
		}
		if len(test.Results) > 0 {
			lastStatus = test.Results[len(test.Results)-1].Status
		}

		switch {
		case test.Status == "skipped" || (test.Status != "unexpected" && test.Status != "flaky" && lastStatus == "skipped"):
			out.skippedTests++
		case test.Status == "flaky" || (hadFailedAttempt && lastStatus == "passed"):
			out.flakyTests++
		case test.Status == "unexpected":
			out.failedTests++
		case test.Status == "expected" && (lastStatus == "" || lastStatus == "passed"):
			out.passedTests++
		case test.Status == "" && lastStatus == "passed" && !hadFailedAttempt:
			out.passedTests++
		default:
			out.failedTests++
		}
	}

	out.allSkipped = out.skippedTests == len(spec.Tests)
	switch {
	case out.allSkipped:
		out.emitStatus = ""
	case out.failedTests > 0:
		out.emitStatus = "FAIL"
	case out.flakyTests > 0 && !allowFlaky:
		out.emitStatus = "FAIL"
	case out.skippedTests > 0:
		// One project passed while another project skipped: never emit a false PASS claim.
		out.emitStatus = ""
	case out.passedTests > 0 || (out.flakyTests > 0 && allowFlaky):
		out.emitStatus = "PASS"
	}
	return out
}

func appendUniqueStrings(dst *[]string, seen map[string]bool, items []string) {
	for _, s := range items {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		*dst = append(*dst, s)
	}
}

func extractClaimIDs(title string, tags []string) []string {
	seen := make(map[string]struct{})
	var ids []string
	add := func(raw string) {
		for _, m := range claimIDRe.FindAllString(raw, -1) {
			if _, ok := seen[m]; !ok {
				seen[m] = struct{}{}
				ids = append(ids, m)
			}
		}
	}
	add(title)
	for _, t := range tags {
		add(t)
	}
	return ids
}

// RunConfig configures execution of `playwright test --reporter=json`.
type RunConfig struct {
	Command      string
	Args         []string
	Cwd          string
	Env          []string
	ParseOptions ParseOptions
}

// Run executes Playwright with `--reporter=json`, parses its JSON stdout, and
// returns the strict ParsedReport while never swallowing a non-zero exit error.
func Run(ctx context.Context, cfg RunConfig) (*ParsedReport, error) {
	bin := cfg.Command
	if bin == "" {
		bin = "playwright"
	}
	args := append([]string{"test", "--reporter=json"}, cfg.Args...)
	cmd := exec.CommandContext(ctx, bin, args...)
	if cfg.Cwd != "" {
		cmd.Dir = cfg.Cwd
	}
	if len(cfg.Env) > 0 {
		cmd.Env = cfg.Env
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	stderrText := diag.RedactText(strings.TrimSpace(stderr.String()), cfg.ParseOptions.Env, cfg.ParseOptions.ExtraSecrets...)
	if stdout.Len() == 0 {
		if runErr != nil {
			return nil, fmt.Errorf("playwright exited with error and no JSON report: %w: %s", runErr, stderrText)
		}
		return nil, errors.New("playwright produced empty JSON report")
	}
	parsed, parseErr := ParseReport(stdout.Bytes(), cfg.ParseOptions)
	if parseErr != nil {
		if runErr != nil {
			wrappedRun := fmt.Errorf("playwright execution failed: %w", runErr)
			if stderrText != "" {
				wrappedRun = fmt.Errorf("playwright execution failed: %w: %s", runErr, stderrText)
			}
			return nil, errors.Join(wrappedRun, parseErr)
		}
		return nil, parseErr
	}
	if runErr != nil {
		if stderrText != "" {
			return parsed, fmt.Errorf("playwright execution failed: %w: %s", runErr, stderrText)
		}
		return parsed, fmt.Errorf("playwright execution failed: %w", runErr)
	}
	return parsed, nil
}
