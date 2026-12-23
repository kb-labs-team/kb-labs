package playwright

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestParsePlaywrightReportAndCopyFailureArtifacts(t *testing.T) {
	tmp := t.TempDir()
	reportDir := filepath.Join(tmp, "reports")
	traceSrc := filepath.Join(tmp, "trace.zip")
	ctxSrc := filepath.Join(tmp, "error-context.md")
	rawTrace := []byte("PK\x03\x04fake-playwright-trace")
	_ = os.WriteFile(traceSrc, rawTrace, 0o600)
	_ = os.WriteFile(ctxSrc, []byte("page error --token pw-tok-999\n"), 0o600)

	jsonReport := `{
	  "suites": [
	    {
	      "title": "studio.spec.ts",
	      "suites": [
	        {
	          "title": "overview",
	          "specs": [
	            {
	              "title": "S-016.1 opens home dashboard",
	              "ok": true,
	              "tests": [{ "status": "expected", "results": [{ "status": "passed", "duration": 120 }] }]
	            },
	            {
	              "title": "shows settings panel",
	              "tags": ["@S-016.2"],
	              "ok": false,
	              "tests": [{
	                "status": "unexpected",
	                "results": [{
	                  "status": "failed",
	                  "duration": 250,
	                  "error": { "message": "Timeout waiting with --password secretpw" },
	                  "attachments": [
	                    { "name": "trace", "contentType": "application/zip", "path": "` + traceSrc + `" },
	                    { "name": "error-context", "contentType": "text/markdown", "path": "` + ctxSrc + `" }
	                  ]
	                }]
	              }]
	            },
	            {
	              "title": "S-016.3 skipped feature",
	              "ok": true,
	              "tests": [{ "status": "skipped", "results": [{ "status": "skipped", "duration": 0 }] }]
	            }
	          ]
	        }
	      ]
	    }
	  ]
	}`

	parsed, err := ParseReport([]byte(jsonReport), ParseOptions{
		RunID:     "pw-run-1",
		Mode:      "local",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("ParseReport: %v", err)
	}
	if err := cases.ValidateCaseRun(parsed.CaseRun, reportDir); err != nil {
		t.Fatalf("ValidateCaseRun: %v", err)
	}
	// Skipped spec S-016.3 must NOT be emitted.
	if len(parsed.CaseRun.Claims) != 2 {
		t.Fatalf("expected 2 emitted claims (pass + fail, skipping S-016.3), got %+v", parsed.CaseRun.Claims)
	}
	if parsed.CaseRun.Claims[0].ClaimID != "S-016.1" || parsed.CaseRun.Claims[0].Status != "PASS" || parsed.CaseRun.Claims[0].Kind != "e2e" {
		t.Errorf("unexpected first claim: %+v", parsed.CaseRun.Claims[0])
	}
	if parsed.CaseRun.Claims[1].ClaimID != "S-016.2" || parsed.CaseRun.Claims[1].Status != "FAIL" {
		t.Errorf("unexpected second claim: %+v", parsed.CaseRun.Claims[1])
	}
	if len(parsed.Failures) != 1 || parsed.Failures[0].BundleDir == "" {
		t.Fatalf("expected 1 failure bundle, got %+v", parsed.Failures)
	}
	bdir := parsed.Failures[0].BundleDir
	traceGot, err := os.ReadFile(filepath.Join(bdir, "trace.zip"))
	if err != nil || string(traceGot) != string(rawTrace) {
		t.Fatalf("trace.zip not copied verbatim: err=%v", err)
	}
	ctxGot, err := os.ReadFile(filepath.Join(bdir, "error-context.md"))
	if err != nil {
		t.Fatalf("error-context.md not copied: %v", err)
	}
	if strings.Contains(string(ctxGot), "pw-tok-999") {
		t.Errorf("error-context.md leaked secret: %s", ctxGot)
	}
	sumGot, _ := os.ReadFile(filepath.Join(bdir, "summary.json"))
	if strings.Contains(string(sumGot), "secretpw") {
		t.Errorf("summary.json leaked secret: %s", sumGot)
	}
}

func TestParsePlaywrightReportFailsOnAllSkipped(t *testing.T) {
	jsonReport := `{
	  "suites": [
	    {
	      "title": "internationalization.spec.ts",
	      "specs": [
	        {
	          "title": "@S-397.1 switches locale to Russian",
	          "ok": true,
	          "tests": [{ "status": "skipped", "results": [{ "status": "skipped", "duration": 0 }] }]
	        },
	        {
	          "title": "@S-397.2 persists locale across reload",
	          "ok": true,
	          "tests": [{ "status": "skipped", "results": [{ "status": "skipped", "duration": 0 }] }]
	        }
	      ]
	    }
	  ]
	}`

	_, err := ParseReport([]byte(jsonReport), ParseOptions{
		RunID: "pw-all-skipped",
		Mode:  "local",
	})
	if err == nil {
		t.Fatal("expected error when all specs are skipped, got nil")
	}
	if !strings.Contains(err.Error(), "skipped") || !strings.Contains(err.Error(), "0 of 2") {
		t.Errorf("unexpected error message: %v", err)
	}
}

func TestParsePlaywrightReportFailsOnEmptyReport(t *testing.T) {
	_, err := ParseReport([]byte(`{"suites":[]}`), ParseOptions{
		RunID: "pw-empty",
		Mode:  "local",
	})
	if err == nil {
		t.Fatal("expected error when report contains 0 specs, got nil")
	}
	if !strings.Contains(err.Error(), "0 specs") {
		t.Errorf("unexpected error message: %v", err)
	}
}
