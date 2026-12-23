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

// Report mirrors the subset of Playwright's JSON reporter output.
type Report struct {
	Suites []Suite `json:"suites"`
	Errors []struct {
		Message string `json:"message"`
	} `json:"errors,omitempty"`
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

// ParsedReport contains the generated strict v3 CaseRun plus any failure records.
type ParsedReport struct {
	CaseRun  *cases.CaseRun
	Failures []FailureArtifacts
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
	var totalSpecs, executedSpecs, skippedSpecs int

	var walk func(s Suite, parentTitles []string)
	walk = func(s Suite, parentTitles []string) {
		titles := parentTitles
		if s.Title != "" {
			titles = append(append([]string(nil), parentTitles...), s.Title)
		}
		for _, spec := range s.Specs {
			if len(spec.Tests) > 0 {
				totalSpecs++
			}
			fullTitle := strings.Join(append(append([]string(nil), titles...), spec.Title), " > ")
			claimIDs := extractClaimIDs(fullTitle, spec.Tags)
			status, failedMsg, failedAttachments, shouldEmit := resolveSpecStatus(spec, opts.AllowFlaky)
			if !shouldEmit {
				if len(spec.Tests) > 0 {
					skippedSpecs++
				}
				continue
			}
			executedSpecs++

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
		return nil, errors.New("playwright report contained 0 specs — refusing silent pass")
	}
	if executedSpecs == 0 {
		return nil, fmt.Errorf("playwright executed 0 of %d specs (%d skipped) — refusing silent-skip pass", totalSpecs, skippedSpecs)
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
		CaseRun:  caseRun,
		Failures: failures,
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

func resolveSpecStatus(spec Spec, allowFlaky bool) (status string, errMsg string, attachments []Attachment, emit bool) {
	if len(spec.Tests) == 0 {
		return "", "", nil, false
	}
	allSkipped := true
	anyFail := false
	anyPass := false
	for _, test := range spec.Tests {
		switch test.Status {
		case "skipped":
			continue
		case "expected":
			allSkipped = false
			anyPass = true
		case "flaky":
			allSkipped = false
			if allowFlaky {
				anyPass = true
			} else {
				anyFail = true
			}
		case "unexpected":
			allSkipped = false
			anyFail = true
		default:
			allSkipped = false
			if len(test.Results) > 0 {
				last := test.Results[len(test.Results)-1]
				if last.Status == "passed" {
					anyPass = true
				} else if last.Status == "skipped" {
					continue
				} else {
					anyFail = true
				}
			}
		}
		for _, res := range test.Results {
			if res.Status == "failed" || res.Status == "timedOut" || res.Status == "interrupted" {
				if errMsg == "" && res.Error != nil {
					errMsg = res.Error.Message
				}
				attachments = append(attachments, res.Attachments...)
			}
		}
	}
	if allSkipped {
		return "", "", nil, false
	}
	if anyFail {
		return "FAIL", errMsg, attachments, true
	}
	if anyPass {
		return "PASS", "", nil, true
	}
	return "", "", nil, false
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
// returns the strict ParsedReport (including on non-zero exit when Playwright
// produced a valid JSON report).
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
	if stdout.Len() == 0 {
		if runErr != nil {
			return nil, fmt.Errorf("playwright exited with error and no JSON report: %w: %s", runErr, strings.TrimSpace(stderr.String()))
		}
		return nil, errors.New("playwright produced empty JSON report")
	}
	parsed, parseErr := ParseReport(stdout.Bytes(), cfg.ParseOptions)
	if parseErr != nil {
		if runErr != nil {
			return nil, fmt.Errorf("playwright failed (%w) and JSON report could not be parsed: %v", runErr, parseErr)
		}
		return nil, parseErr
	}
	return parsed, nil
}
