package diag

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeHostLogFixture(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "host.jsonl")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write host.jsonl fixture: %v", err)
	}
	return path
}

func TestAssertHostLogCleanPassesForHealthyLogAndBlankLines(t *testing.T) {
	path := writeHostLogFixture(t, strings.Join([]string{
		"",
		`{"level":20,"time":1700000000001,"msg":"debug boot"}`,
		"   ",
		`{"level":30,"time":1700000000002,"msg":"host listening"}`,
		`{"level":40,"time":1700000000003,"msg":"retrying optional plugin"}`,
		`{"level":"info","time":1700000000004,"msg":"ready"}`,
		"",
	}, "\n"))

	report, err := CheckHostLog(path, HostLogCheckOptions{LocalMode: true})
	if err != nil {
		t.Fatalf("CheckHostLog returned unexpected error: %v", err)
	}
	if report.LinesScanned != 4 || report.TotalViolations() != 0 {
		t.Fatalf("expected 4 clean lines and 0 violations, got %+v", report)
	}
	if err := AssertHostLogClean(path, HostLogCheckOptions{LocalMode: true}); err != nil {
		t.Fatalf("AssertHostLogClean returned unexpected error: %v", err)
	}
}

func TestAssertHostLogCleanFlagsLevel50AndFatalEntries(t *testing.T) {
	path := writeHostLogFixture(t, strings.Join([]string{
		`{"level":30,"msg":"ok"}`,
		`{"level":50,"code":"KB_INTERNAL_BOOM","msg":"unhandled rejection"}`,
		`{"level":60,"msg":"fatal crash"}`,
		`{"level":"ERROR","msg":"string level error"}`,
		"",
	}, "\n"))

	err := AssertHostLogClean(path, HostLogCheckOptions{})
	if err == nil {
		t.Fatal("expected error for level >= 50 entries")
	}
	var checkErr *HostLogCheckError
	if !errors.As(err, &checkErr) {
		t.Fatalf("expected *HostLogCheckError, got %T: %v", err, err)
	}
	if checkErr.Report.ErrorCount != 3 {
		t.Fatalf("expected ErrorCount=3, got %d (%+v)", checkErr.Report.ErrorCount, checkErr.Report)
	}
	if !strings.Contains(err.Error(), "errorLevel=3") || !strings.Contains(err.Error(), "KB_INTERNAL_BOOM") {
		t.Fatalf("unexpected diagnostic error string:\n%s", err.Error())
	}
}

func TestAssertHostLogCleanFlagsDeadLetteredJob(t *testing.T) {
	path := writeHostLogFixture(t, strings.Join([]string{
		`{"level":40,"msg":"Job dead-lettered after max retries","runId":"run-1","jobId":"cron-cleanup"}`,
		`{"level":30,"msg":"healthy tick"}`,
		"",
	}, "\n"))

	err := AssertHostLogClean(path, HostLogCheckOptions{})
	if err == nil {
		t.Fatal("expected error for dead-lettered job")
	}
	var checkErr *HostLogCheckError
	if !errors.As(err, &checkErr) {
		t.Fatalf("expected *HostLogCheckError, got %T: %v", err, err)
	}
	if checkErr.Report.DeadLetterCount != 1 || checkErr.Report.ErrorCount != 0 {
		t.Fatalf("unexpected counts: %+v", checkErr.Report)
	}
	if !strings.Contains(err.Error(), "deadLetter=1") || !strings.Contains(err.Error(), "Job dead-lettered") {
		t.Fatalf("unexpected diagnostic message:\n%s", err.Error())
	}
}

func TestAssertHostLogCleanLocalModeAuthRequiredBehavior(t *testing.T) {
	path := writeHostLogFixture(t, strings.Join([]string{
		`{"level":30,"msg":"request rejected","error":{"code":"KB_AUTH_REQUIRED","message":"Authentication required"}}`,
		"",
	}, "\n"))

	// Non-local (secured) mode allows expected KB_AUTH_REQUIRED entries.
	if err := AssertHostLogClean(path, HostLogCheckOptions{LocalMode: false}); err != nil {
		t.Fatalf("expected KB_AUTH_REQUIRED to be allowed when LocalMode=false, got: %v", err)
	}

	// Local mode flags KB_AUTH_REQUIRED loops.
	err := AssertHostLogClean(path, HostLogCheckOptions{LocalMode: true})
	if err == nil {
		t.Fatal("expected error for KB_AUTH_REQUIRED when LocalMode=true")
	}
	var checkErr *HostLogCheckError
	if !errors.As(err, &checkErr) {
		t.Fatalf("expected *HostLogCheckError, got %T: %v", err, err)
	}
	if checkErr.Report.AuthRequiredCount != 1 {
		t.Fatalf("expected AuthRequiredCount=1, got %+v", checkErr.Report)
	}
	if !strings.Contains(err.Error(), "authRequired=1") || !strings.Contains(err.Error(), "KB_AUTH_REQUIRED") {
		t.Fatalf("unexpected diagnostic message:\n%s", err.Error())
	}
}

func TestAssertHostLogCleanAllowlistCodesAndMessages(t *testing.T) {
	path := writeHostLogFixture(t, strings.Join([]string{
		`{"level":50,"error":{"code":"KB_PROJECT_REGISTRY_CORRUPT"},"msg":"corrupt project registry"}`,
		`{"level":40,"msg":"Job dead-lettered after max retries","jobId":"expected-negative"}`,
		`{"level":30,"code":"KB_AUTH_REQUIRED","msg":"expected local auth probe"}`,
		`{"level":50,"code":"KB_UNEXPECTED_FAILURE","msg":"should still fail"}`,
		"",
	}, "\n"))

	err := AssertHostLogClean(path, HostLogCheckOptions{
		LocalMode:         true,
		AllowedErrorCodes: []string{"kb_project_registry_corrupt", "KB_AUTH_REQUIRED"},
		AllowedMessages:   []string{"job dead-lettered"},
	})
	if err == nil {
		t.Fatal("expected non-allowlisted KB_UNEXPECTED_FAILURE to fail")
	}
	var checkErr *HostLogCheckError
	if !errors.As(err, &checkErr) {
		t.Fatalf("expected *HostLogCheckError, got %T: %v", err, err)
	}
	if checkErr.Report.AllowlistedCount != 3 {
		t.Fatalf("expected AllowlistedCount=3, got %+v", checkErr.Report)
	}
	if checkErr.Report.ErrorCount != 1 || checkErr.Report.DeadLetterCount != 0 || checkErr.Report.AuthRequiredCount != 0 {
		t.Fatalf("unexpected violation counts: %+v", checkErr.Report)
	}
	if !strings.Contains(err.Error(), "KB_UNEXPECTED_FAILURE") {
		t.Fatalf("expected KB_UNEXPECTED_FAILURE in diagnostics:\n%s", err.Error())
	}
}

func TestAssertHostLogCleanRedactsSecretsInDiagnostics(t *testing.T) {
	const envSecret = "env-secret-value-99887766"
	path := writeHostLogFixture(t, strings.Join([]string{
		`{"level":50,"msg":"upstream failed Authorization: Bearer super-bearer-tok-123 and password=inline-pw-456","headers":{"Authorization":"Bearer header-secret-789","Cookie":"sid=cookie-secret-321"},"token":"json-tok-111","apiKey":"apikey-222","secret":"` + envSecret + `","credentials":{"passwd":"nested-pw-333"}}`,
		"",
	}, "\n"))

	err := AssertHostLogClean(path, HostLogCheckOptions{
		Env: map[string]string{"KB_API_SECRET": envSecret},
	})
	if err == nil {
		t.Fatal("expected violation error")
	}
	msg := err.Error()
	for _, secret := range []string{
		"super-bearer-tok-123",
		"inline-pw-456",
		"header-secret-789",
		"cookie-secret-321",
		"json-tok-111",
		"apikey-222",
		envSecret,
		"nested-pw-333",
	} {
		if strings.Contains(msg, secret) {
			t.Errorf("secret %q leaked into host log check error:\n%s", secret, msg)
		}
	}
	if !strings.Contains(msg, Redacted) {
		t.Errorf("expected %q marker in diagnostic output:\n%s", Redacted, msg)
	}
}

func TestAssertHostLogCleanMissingTruncatedMalformedAndSampleCap(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "does-not-exist.jsonl")
	if err := AssertHostLogClean(missing, HostLogCheckOptions{}); err == nil || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected os.ErrNotExist when missing file and AllowMissing=false, got: %v", err)
	}
	if err := AssertHostLogClean(missing, HostLogCheckOptions{AllowMissing: true}); err != nil {
		t.Fatalf("expected nil when AllowMissing=true, got: %v", err)
	}

	// Truncated final line without trailing newline is tolerated.
	truncPath := writeHostLogFixture(t, "{\"level\":30,\"msg\":\"ok\"}\n{\"level\":30,\"msg\":\"partial")
	report, err := CheckHostLog(truncPath, HostLogCheckOptions{})
	if err != nil {
		t.Fatalf("unexpected error for truncated final line: %v", err)
	}
	if !report.TruncatedFinalLine || report.TotalViolations() != 0 {
		t.Fatalf("expected TruncatedFinalLine=true and 0 violations, got %+v", report)
	}

	// Valid final line without trailing newline is still inspected.
	noNLPath := writeHostLogFixture(t, `{"level":50,"msg":"no trailing newline boom"}`)
	if err := AssertHostLogClean(noNLPath, HostLogCheckOptions{}); err == nil {
		t.Fatal("expected valid final level=50 line without trailing newline to fail")
	}

	// Mid-file malformed line is reported unless AllowMalformed is set.
	badPath := writeHostLogFixture(t, "{\"level\":30,\"msg\":\"ok\"}\nnot-valid-json Authorization: Bearer mal-secret-999\n{\"level\":30,\"msg\":\"after\"}\n")
	err = AssertHostLogClean(badPath, HostLogCheckOptions{})
	if err == nil {
		t.Fatal("expected error for mid-file malformed line")
	}
	if strings.Contains(err.Error(), "mal-secret-999") {
		t.Fatalf("secret leaked in malformed line diagnostic:\n%s", err.Error())
	}
	if err := AssertHostLogClean(badPath, HostLogCheckOptions{AllowMalformed: true}); err != nil {
		t.Fatalf("expected nil when AllowMalformed=true, got: %v", err)
	}

	// Sample cap keeps diagnostics bounded.
	var many []string
	for i := 0; i < 10; i++ {
		many = append(many, fmt.Sprintf(`{"level":50,"msg":"err-%d"}`, i))
	}
	manyPath := writeHostLogFixture(t, strings.Join(many, "\n")+"\n")
	err = AssertHostLogClean(manyPath, HostLogCheckOptions{MaxSamples: 3})
	var checkErr *HostLogCheckError
	if !errors.As(err, &checkErr) {
		t.Fatalf("expected *HostLogCheckError, got %v", err)
	}
	if checkErr.Report.ErrorCount != 10 || len(checkErr.Report.Samples) != 3 {
		t.Fatalf("expected ErrorCount=10 and Samples=3, got %+v", checkErr.Report)
	}
}
