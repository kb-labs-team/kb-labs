package playwright

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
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
	if parsed.TotalSpecs != 3 || parsed.ExecutedSpecs != 2 || parsed.TotalTests != 3 || parsed.TotalResults != 3 {
		t.Errorf("unexpected spec/test/result counts: total=%d executed=%d tests=%d results=%d",
			parsed.TotalSpecs, parsed.ExecutedSpecs, parsed.TotalTests, parsed.TotalResults)
	}
	if parsed.FailedCount != 1 || parsed.SkippedCount != 1 || parsed.FlakyCount != 0 {
		t.Errorf("unexpected outcome counts: failed=%d skipped=%d flaky=%d",
			parsed.FailedCount, parsed.SkippedCount, parsed.FlakyCount)
	}
	if !reflect.DeepEqual(parsed.FailedClaimIDs, []string{"S-016.2"}) {
		t.Errorf("expected FailedClaimIDs=[S-016.2], got %v", parsed.FailedClaimIDs)
	}
	if !reflect.DeepEqual(parsed.SkippedClaimIDs, []string{"S-016.3"}) {
		t.Errorf("expected SkippedClaimIDs=[S-016.3], got %v", parsed.SkippedClaimIDs)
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

func TestParseReportTelemetryAndStrictV3Schema(t *testing.T) {
	t.Run("captures redacted top-level report.errors without adding extra v3 keys", func(t *testing.T) {
		const secret = "top-level-secret-4321"
		raw := `{
		  "errors": [
		    { "message": "Global teardown crashed with token=` + secret + `" }
		  ],
		  "suites": [
		    {
		      "title": "studio.spec.ts",
		      "specs": [
		        {
		          "title": "@S-016.1 renders dashboard",
		          "ok": true,
		          "tests": [{ "status": "expected", "results": [{ "status": "passed", "duration": 40 }] }]
		        }
		      ]
		    }
		  ]
		}`
		parsed, err := ParseReport([]byte(raw), ParseOptions{
			RunID:        "pw-top-errors",
			Mode:         "local",
			ExtraSecrets: []string{secret},
		})
		if err != nil {
			t.Fatalf("ParseReport: %v", err)
		}
		if len(parsed.ReportErrors) != 1 {
			t.Fatalf("expected 1 ReportErrors entry, got %v", parsed.ReportErrors)
		}
		if strings.Contains(parsed.ReportErrors[0], secret) {
			t.Errorf("ReportErrors leaked secret: %v", parsed.ReportErrors)
		}
		if !strings.Contains(parsed.ReportErrors[0], "Global teardown crashed") {
			t.Errorf("unexpected ReportErrors[0]: %q", parsed.ReportErrors[0])
		}
		v3Bytes, err := json.Marshal(parsed.CaseRun)
		if err != nil {
			t.Fatalf("marshal CaseRun: %v", err)
		}
		if _, err := cases.ValidateCaseRunRawJSON(v3Bytes, ""); err != nil {
			t.Fatalf("ValidateCaseRunRawJSON: %v", err)
		}
	})

	t.Run("counts untagged failing specs in FailedCount", func(t *testing.T) {
		raw := `{
		  "suites": [
		    {
		      "title": "studio.spec.ts",
		      "specs": [
		        {
		          "title": "@S-016.1 tagged pass",
		          "ok": true,
		          "tests": [{ "status": "expected", "results": [{ "status": "passed", "duration": 10 }] }]
		        },
		        {
		          "title": "untagged helper regression",
		          "ok": false,
		          "tests": [{ "status": "unexpected", "results": [{ "status": "failed", "duration": 25, "error": { "message": "boom" } }] }]
		        }
		      ]
		    }
		  ]
		}`
		parsed, err := ParseReport([]byte(raw), ParseOptions{RunID: "pw-untagged-fail", Mode: "local"})
		if err != nil {
			t.Fatalf("ParseReport: %v", err)
		}
		if parsed.FailedCount != 1 {
			t.Fatalf("expected FailedCount=1 for untagged failing spec, got %d", parsed.FailedCount)
		}
		if len(parsed.Failures) != 1 || !strings.Contains(parsed.Failures[0].Title, "untagged helper regression") {
			t.Fatalf("expected failure record for untagged spec, got %+v", parsed.Failures)
		}
	})

	t.Run("detects flaky specs from status=flaky and retry-after-failure", func(t *testing.T) {
		raw := `{
		  "suites": [
		    {
		      "title": "flaky.spec.ts",
		      "specs": [
		        {
		          "title": "@S-016.1 status flaky",
		          "ok": true,
		          "tests": [{
		            "status": "flaky",
		            "results": [
		              { "status": "failed", "duration": 50, "error": { "message": "attempt 1 failed" } },
		              { "status": "passed", "duration": 30 }
		            ]
		          }]
		        },
		        {
		          "title": "@S-016.2 expected status but passed on retry",
		          "ok": true,
		          "tests": [{
		            "status": "expected",
		            "results": [
		              { "status": "timedOut", "duration": 100, "error": { "message": "attempt 1 timed out" } },
		              { "status": "passed", "duration": 20 }
		            ]
		          }]
		        }
		      ]
		    }
		  ]
		}`
		parsed, err := ParseReport([]byte(raw), ParseOptions{RunID: "pw-flaky", Mode: "local"})
		if err != nil {
			t.Fatalf("ParseReport: %v", err)
		}
		if parsed.FlakyCount != 2 {
			t.Fatalf("expected FlakyCount=2, got %d", parsed.FlakyCount)
		}
		if !reflect.DeepEqual(parsed.FlakyClaimIDs, []string{"S-016.1", "S-016.2"}) {
			t.Fatalf("expected FlakyClaimIDs=[S-016.1 S-016.2], got %v", parsed.FlakyClaimIDs)
		}
		if parsed.TotalResults != 4 {
			t.Fatalf("expected TotalResults=4, got %d", parsed.TotalResults)
		}
		v3Bytes, err := json.Marshal(parsed.CaseRun)
		if err != nil {
			t.Fatalf("marshal CaseRun: %v", err)
		}
		if _, err := cases.ValidateCaseRunRawJSON(v3Bytes, ""); err != nil {
			t.Fatalf("ValidateCaseRunRawJSON: %v", err)
		}
		for _, c := range parsed.CaseRun.Claims {
			if c.Status != "FAIL" {
				t.Errorf("expected flaky claim %s to be FAIL when AllowFlaky=false, got %q", c.ClaimID, c.Status)
			}
		}
	})

	t.Run("detects multi-project partial skip when project A passes and project B skips", func(t *testing.T) {
		raw := `{
		  "suites": [
		    {
		      "title": "responsive.spec.ts",
		      "specs": [
		        {
		          "title": "@S-393.4 responsive viewport sweep",
		          "ok": true,
		          "tests": [
		            {
		              "projectName": "desktop-chrome",
		              "status": "expected",
		              "results": [{ "status": "passed", "duration": 80 }]
		            },
		            {
		              "projectName": "mobile-chrome",
		              "status": "skipped",
		              "results": [{ "status": "skipped", "duration": 0 }]
		            }
		          ]
		        }
		      ]
		    }
		  ]
		}`
		parsed, err := ParseReport([]byte(raw), ParseOptions{RunID: "pw-multiproj-skip", Mode: "local"})
		if err != nil {
			t.Fatalf("ParseReport: %v", err)
		}
		if parsed.TotalSpecs != 1 || parsed.TotalTests != 2 || parsed.ExecutedSpecs != 1 {
			t.Fatalf("unexpected counts: totalSpecs=%d totalTests=%d executedSpecs=%d",
				parsed.TotalSpecs, parsed.TotalTests, parsed.ExecutedSpecs)
		}
		if parsed.SkippedCount != 1 {
			t.Fatalf("expected SkippedCount=1 for skipped mobile-chrome project, got %d", parsed.SkippedCount)
		}
		if !reflect.DeepEqual(parsed.SkippedClaimIDs, []string{"S-393.4"}) {
			t.Fatalf("expected SkippedClaimIDs=[S-393.4], got %v", parsed.SkippedClaimIDs)
		}
		for _, c := range parsed.CaseRun.Claims {
			if c.ClaimID == "S-393.4" && c.Status == "PASS" {
				t.Fatalf("partially skipped multi-project spec must never emit PASS claim: %+v", parsed.CaseRun.Claims)
			}
		}
	})

	t.Run("rejects corrupted malformed JSON", func(t *testing.T) {
		if _, err := ParseReport([]byte(`{"suites": [{"title": "broken"`), ParseOptions{}); err == nil {
			t.Fatal("expected error for malformed JSON report, got nil")
		}
	})
}

func writeFakePlaywrightCmd(t *testing.T, stdoutContent, stderrContent string, exitCode int) string {
	t.Helper()
	dir := t.TempDir()
	stdoutPath := filepath.Join(dir, "stdout.txt")
	stderrPath := filepath.Join(dir, "stderr.txt")
	if err := os.WriteFile(stdoutPath, []byte(stdoutContent), 0o600); err != nil {
		t.Fatalf("write stdout fixture: %v", err)
	}
	if err := os.WriteFile(stderrPath, []byte(stderrContent), 0o600); err != nil {
		t.Fatalf("write stderr fixture: %v", err)
	}
	binPath := filepath.Join(dir, "fake-playwright")
	script := "#!/bin/sh\ncat " + shellQuote(stdoutPath) + "\ncat " + shellQuote(stderrPath) + " >&2\nexit " + itoa(exitCode) + "\n"
	if err := os.WriteFile(binPath, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake playwright binary: %v", err)
	}
	return binPath
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	if n == 1 {
		return "1"
	}
	return "2"
}

func TestRunNeverSwallowsExitErrorAndRejectsMalformedOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX sh helper used in unit test")
	}

	passingJSON := `{
	  "suites": [{
	    "title": "studio.spec.ts",
	    "specs": [{
	      "title": "@S-016.1 opens home dashboard",
	      "ok": true,
	      "tests": [{ "status": "expected", "results": [{ "status": "passed", "duration": 15 }] }]
	    }]
	  }]
	}`

	t.Run("exit 0 with valid passing JSON succeeds", func(t *testing.T) {
		bin := writeFakePlaywrightCmd(t, passingJSON, "", 0)
		parsed, err := Run(context.Background(), RunConfig{
			Command:      bin,
			ParseOptions: ParseOptions{RunID: "run-ok", Mode: "local"},
		})
		if err != nil {
			t.Fatalf("expected nil error on exit 0 passing JSON, got: %v", err)
		}
		if parsed == nil || len(parsed.CaseRun.Claims) != 1 || parsed.CaseRun.Claims[0].Status != "PASS" {
			t.Fatalf("unexpected parsed report: %+v", parsed)
		}
	})

	t.Run("exit 1 with valid JSON where all parsed claims say PASS returns non-nil error", func(t *testing.T) {
		redactionProbe := "pw-exit1-redaction-probe"
		bin := writeFakePlaywrightCmd(t, passingJSON, "worker teardown failed marker="+redactionProbe+"\n", 1)
		parsed, err := Run(context.Background(), RunConfig{
			Command: bin,
			ParseOptions: ParseOptions{
				RunID:        "run-exit1-pass-json",
				Mode:         "local",
				ExtraSecrets: []string{redactionProbe},
			},
		})
		if err == nil {
			t.Fatal("expected non-nil error when playwright exits 1 even if JSON claims say PASS")
		}
		if !strings.Contains(err.Error(), "playwright execution failed") {
			t.Errorf("expected 'playwright execution failed' in error, got: %v", err)
		}
		if strings.Contains(err.Error(), redactionProbe) {
			t.Errorf("stderr secret leaked in Run error: %v", err)
		}
		if parsed == nil || parsed.TotalSpecs != 1 {
			t.Errorf("expected parsed report returned alongside exit error, got: %+v", parsed)
		}
	})

	t.Run("corrupted JSON stdout fails on exit 0 and joins errors on exit 1", func(t *testing.T) {
		bin0 := writeFakePlaywrightCmd(t, "not-json{{{", "", 0)
		if _, err := Run(context.Background(), RunConfig{Command: bin0}); err == nil {
			t.Fatal("expected error for malformed JSON on exit 0")
		}

		bin1 := writeFakePlaywrightCmd(t, "not-json{{{", "fatal crash", 1)
		if _, err := Run(context.Background(), RunConfig{Command: bin1}); err == nil {
			t.Fatal("expected error for malformed JSON on exit 1")
		} else if !strings.Contains(err.Error(), "decode playwright JSON report") {
			t.Errorf("expected joined parse error in message, got: %v", err)
		}
	})
}
