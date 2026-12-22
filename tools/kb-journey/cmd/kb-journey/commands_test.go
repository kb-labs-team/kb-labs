package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	journeydiag "github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/spec"
)

func writeValidCaseRunFile(t *testing.T, dir, runID string, claims []cases.Claim) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	report := cases.CaseRun{
		Schema: cases.CaseRunSchema,
		RunID:  runID,
		Mode:   "local",
		Claims: claims,
	}
	outPath := filepath.Join(dir, "case-run.json")
	if err := cases.WriteCaseRunJSON(outPath, &report, dir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	return outPath
}

func TestVerifyEvidenceCommand(t *testing.T) {
	t.Run("missing report-dir fails", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit when --report-dir is omitted, got ok: %s", stdout.String())
		}
	})

	t.Run("empty dir fails closed", func(t *testing.T) {
		dir := t.TempDir()
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--report-dir", dir, "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit for empty report dir, got ok: %s", stdout.String())
		}
	})

	t.Run("wrong schema fails closed", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "bad.json"), []byte(`{"schema":"wrong/v1","claims":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--report-dir", dir, "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit for wrong schema, got ok: %s", stdout.String())
		}
	})

	t.Run("zero claims fails closed", func(t *testing.T) {
		dir := t.TempDir()
		raw := `{"schema":"kb.qa-case-run/v3","runId":"r-empty","mode":"local","claims":[]}`
		if err := os.WriteFile(filepath.Join(dir, "case-run.json"), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--report-dir", dir, "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit for 0 claims, got ok: %s", stdout.String())
		}
	})

	t.Run("failing claim fails closed", func(t *testing.T) {
		dir := t.TempDir()
		writeValidCaseRunFile(t, filepath.Join(dir, "01-spec"), "r-fail", []cases.Claim{
			{ClaimID: "S-001.1", Kind: "journey", Status: "PASS"},
			{ClaimID: "S-001.2", Kind: "journey", Status: "FAIL"},
		})
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--report-dir", dir, "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit for FAIL claim, got ok: %s", stdout.String())
		}
	})

	t.Run("valid v3 PASS evidence succeeds", func(t *testing.T) {
		dir := t.TempDir()
		writeValidCaseRunFile(t, filepath.Join(dir, "01-alpha"), "r-pass-1", []cases.Claim{
			{ClaimID: "S-001.1", Kind: "journey", Status: "PASS"},
		})
		writeValidCaseRunFile(t, filepath.Join(dir, "02-beta"), "r-pass-2", []cases.Claim{
			{ClaimID: "S-002.1", Kind: "journey", Status: "PASS"},
		})
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"verify-evidence", "--report-dir", dir, "--json"}, &stdout, &stderr)
		if status.Code() != 0 {
			t.Fatalf("expected success, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
		}
		var env struct {
			Ok   bool                  `json:"ok"`
			Data cases.EvidenceSummary `json:"data"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &env); err != nil {
			t.Fatalf("decode JSON output: %v (raw=%s)", err, stdout.String())
		}
		if !env.Ok || env.Data.Files != 2 || env.Data.TotalClaims != 2 || env.Data.Passed != 2 || env.Data.Failed != 0 {
			t.Fatalf("unexpected verify-evidence summary: %+v", env)
		}
	})
}

func TestSummarizeFailuresCommand(t *testing.T) {
	t.Run("missing report-dir fails", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"summarize-failures"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit when --report-dir is omitted")
		}
	})

	t.Run("zero failures exits 0 and does not touch markdown-out", func(t *testing.T) {
		dir := t.TempDir()
		mdOut := filepath.Join(t.TempDir(), "summary.md")
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"summarize-failures", "--report-dir", dir, "--markdown-out", mdOut}, &stdout, &stderr)
		if status.Code() != 0 {
			t.Fatalf("expected exit 0 for 0 failures, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
		}
		if strings.TrimSpace(stdout.String()) != "" {
			t.Fatalf("expected empty stdout for 0 failures, got %q", stdout.String())
		}
		if _, err := os.Stat(mdOut); !os.IsNotExist(err) {
			t.Fatalf("expected %q not created when failure count is 0", mdOut)
		}
	})

	t.Run("multi-failure renders markdown to stdout and appends to markdown-out", func(t *testing.T) {
		dir := t.TempDir()
		writeFailedBundle := func(sub, stepName, slug, errMsg string, claims []string) {
			t.Helper()
			bundleDir := filepath.Join(dir, sub, "diag", "run-1", slug)
			if err := os.MkdirAll(bundleDir, 0o750); err != nil {
				t.Fatal(err)
			}
			sum := journeydiag.Summary{
				Schema:     "kb.journey-diag-summary/v1",
				RunID:      "run-1",
				StepName:   stepName,
				StepSlug:   slug,
				ClaimIDs:   claims,
				Status:     "FAIL",
				DurationMs: 42,
				StartedAt:  time.Now().UTC(),
				Error:      errMsg,
			}
			data, err := json.Marshal(sum)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(bundleDir, "summary.json"), data, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		writeFailedBundle("01-first", "Check health", "check-health", "connection refused", []string{"S-001.1"})
		writeFailedBundle("02-second", "Verify auth", "verify-auth", "HTTP 401 unauthorized", []string{"S-041.1"})

		mdOut := filepath.Join(t.TempDir(), "nested", "summary.md")
		if err := os.MkdirAll(filepath.Dir(mdOut), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(mdOut, []byte("# Existing Header\n\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"summarize-failures", "--report-dir", dir, "--markdown-out", mdOut}, &stdout, &stderr)
		if status.Code() != 0 {
			t.Fatalf("expected exit 0, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
		}
		rendered := stdout.String()
		for _, want := range []string{"## Journey Failures (2)", "Check health", "Verify auth", "connection refused", "HTTP 401 unauthorized"} {
			if !strings.Contains(rendered, want) {
				t.Errorf("stdout missing %q:\n%s", want, rendered)
			}
		}

		written, err := os.ReadFile(mdOut)
		if err != nil {
			t.Fatalf("read markdown-out: %v", err)
		}
		if !strings.HasPrefix(string(written), "# Existing Header\n\n") {
			t.Fatalf("expected existing content preserved, got:\n%s", string(written))
		}
		if !strings.Contains(string(written), strings.TrimRight(rendered, "\n")) {
			t.Fatalf("expected rendered markdown appended to markdown-out:\n%s", string(written))
		}
	})
}

func TestExecuteLoadedSpecManagedBaseURLOverride(t *testing.T) {
	var managedHits, explicitHits atomic.Int32
	managedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			managedHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"source":"managed"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer managedSrv.Close()

	explicitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			explicitHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"source":"explicit"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer explicitSrv.Close()

	specWithBaseURL := `schema: kb.journey-spec/v1
name: baseurl-override-test
vars:
  baseUrl: "http://127.0.0.1:1"
scenarios:
  - id: s1
    name: Hit vars.baseUrl health
    cases:
      - S-001.1
    steps:
      - id: h
        name: GET health
        http:
          method: GET
          url: "${{ vars.baseUrl }}/health"
        expect:
          status: 200
`
	loaded, steps, err := spec.ParseAndValidateSpec("baseurl.journey.yaml", []byte(specWithBaseURL), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec: %v", err)
	}

	// 1. Without caller --var baseUrl, managed base URL overrides declared default.
	res, err := executeLoadedSpec(context.Background(), loaded, steps, "", nil, specExecOptions{
		BaseURL:        managedSrv.URL,
		ManagedBaseURL: managedSrv.URL,
		RunID:          "override-1",
		Mode:           "local",
	})
	if err != nil || !res.Passed {
		t.Fatalf("expected managed baseUrl override to pass, res=%+v err=%v", res, err)
	}
	if managedHits.Load() != 1 || explicitHits.Load() != 0 {
		t.Fatalf("expected managedHits=1 explicitHits=0, got %d/%d", managedHits.Load(), explicitHits.Load())
	}

	// 2. Explicit caller --var baseUrl wins over managed base URL.
	res, err = executeLoadedSpec(context.Background(), loaded, steps, "", map[string]any{"baseUrl": explicitSrv.URL}, specExecOptions{
		BaseURL:        managedSrv.URL,
		ManagedBaseURL: managedSrv.URL,
		RunID:          "override-2",
		Mode:           "local",
	})
	if err != nil || !res.Passed {
		t.Fatalf("expected explicit baseUrl to pass, res=%+v err=%v", res, err)
	}
	if explicitHits.Load() != 1 || managedHits.Load() != 1 {
		t.Fatalf("expected explicitHits=1 managedHits=1, got %d/%d", explicitHits.Load(), managedHits.Load())
	}

	// 3. Spec without declared vars.baseUrl still passes untouched.
	specWithoutBaseURL := `schema: kb.journey-spec/v1
name: no-baseurl-var
scenarios:
  - id: s1
    name: Relative health
    cases:
      - S-001.1
    steps:
      - id: h
        name: GET relative health
        http:
          method: GET
          url: "/health"
        expect:
          status: 200
`
	loadedNoVar, stepsNoVar, err := spec.ParseAndValidateSpec("nobaseurl.journey.yaml", []byte(specWithoutBaseURL), "", nil)
	if err != nil {
		t.Fatalf("ParseAndValidateSpec (no baseUrl var): %v", err)
	}
	res, err = executeLoadedSpec(context.Background(), loadedNoVar, stepsNoVar, "", nil, specExecOptions{
		BaseURL:        managedSrv.URL,
		ManagedBaseURL: managedSrv.URL,
		RunID:          "override-3",
		Mode:           "local",
	})
	if err != nil || !res.Passed {
		t.Fatalf("expected spec without vars.baseUrl to pass, res=%+v err=%v", res, err)
	}
	if managedHits.Load() != 2 {
		t.Fatalf("expected managedHits=2 after relative health, got %d", managedHits.Load())
	}
}

func TestRunCommandScenarioFilter(t *testing.T) {
	var hitOrder []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitOrder = append(hitOrder, r.URL.Path)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	dir := t.TempDir()
	specFile := filepath.Join(dir, "scenarios.journey.yaml")
	specYAML := `schema: kb.journey-spec/v1
name: scenario-filter-cli
vars:
  baseUrl: "` + srv.URL + `"
scenarios:
  - id: s1
    name: First
    cases:
      - S-001.1
    steps:
      - id: step-1
        name: GET one
        http:
          method: GET
          url: "${{ vars.baseUrl }}/one"
        expect:
          status: 200
  - id: s2
    name: Second
    cases:
      - S-002.1
    steps:
      - id: step-2
        name: GET two
        http:
          method: GET
          url: "${{ vars.baseUrl }}/two"
        expect:
          status: 200
  - id: s3
    name: Third
    cases:
      - S-003.1
    steps:
      - id: step-3
        name: GET three
        http:
          method: GET
          url: "${{ vars.baseUrl }}/three"
        expect:
          status: 200
`
	if err := os.WriteFile(specFile, []byte(specYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("single scenario executes only that scenario", func(t *testing.T) {
		hitOrder = nil
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"run", "--spec", specFile, "--scenario", "s2", "--json"}, &stdout, &stderr)
		if status.Code() != 0 {
			t.Fatalf("expected exit 0, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
		}
		if len(hitOrder) != 1 || hitOrder[0] != "/two" {
			t.Fatalf("expected only [/two], got %v", hitOrder)
		}
	})

	t.Run("comma-separated and repeated scenarios preserve spec order", func(t *testing.T) {
		for _, args := range [][]string{
			{"run", "--spec", specFile, "--scenario", "s3,s1", "--json"},
			{"run", "--spec", specFile, "--scenario", "s3", "--scenario", "s1", "--scenario", "s3", "--json"},
		} {
			hitOrder = nil
			var stdout, stderr bytes.Buffer
			status := executeForTest(args, &stdout, &stderr)
			if status.Code() != 0 {
				t.Fatalf("args=%v expected exit 0, got status=%v stderr=%s stdout=%s", args, status, stderr.String(), stdout.String())
			}
			if len(hitOrder) != 2 || hitOrder[0] != "/one" || hitOrder[1] != "/three" {
				t.Fatalf("args=%v expected [/one /three], got %v", args, hitOrder)
			}
		}
	})

	t.Run("unknown scenario fails fast with KB_RUNTIME_INPUT_INVALID and available IDs", func(t *testing.T) {
		hitOrder = nil
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"run", "--spec", specFile, "--scenario", "nope", "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected non-zero exit for unknown scenario, got stdout=%s", stdout.String())
		}
		combined := stdout.String() + "\n" + stderr.String()
		for _, want := range []string{"KB_RUNTIME_INPUT_INVALID", "nope", "s1", "s2", "s3"} {
			if !strings.Contains(combined, want) {
				t.Errorf("output missing %q:\n%s", want, combined)
			}
		}
		if len(hitOrder) != 0 {
			t.Fatalf("expected 0 HTTP hits for unknown scenario, got %v", hitOrder)
		}
	})

	t.Run("empty scenario runs all scenarios", func(t *testing.T) {
		hitOrder = nil
		var stdout, stderr bytes.Buffer
		status := executeForTest([]string{"run", "--spec", specFile, "--scenario", "", "--json"}, &stdout, &stderr)
		if status.Code() != 0 {
			t.Fatalf("expected exit 0, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
		}
		if len(hitOrder) != 3 || hitOrder[0] != "/one" || hitOrder[1] != "/two" || hitOrder[2] != "/three" {
			t.Fatalf("expected [/one /two /three], got %v", hitOrder)
		}
	})

	t.Run("scenario flag rejected without spec or with shard/playwright-json", func(t *testing.T) {
		for _, args := range [][]string{
			{"run", "--scenario", "s1", "--json"},
			{"run", "--shard", "core", "--shards-file", "shards.yaml", "--scenario", "s1", "--json"},
			{"run", "--playwright-json", "report.json", "--scenario", "s1", "--json"},
		} {
			var stdout, stderr bytes.Buffer
			status := executeForTest(args, &stdout, &stderr)
			if status.Code() == 0 {
				t.Fatalf("args=%v expected non-zero exit, got stdout=%s", args, stdout.String())
			}
			combined := stdout.String() + "\n" + stderr.String()
			if !strings.Contains(combined, "KB_RUNTIME_INPUT_INVALID") {
				t.Errorf("args=%v expected KB_RUNTIME_INPUT_INVALID, got:\n%s", args, combined)
			}
		}
	})
}

func TestRunAssertHostLogCleanFlag(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	work := t.TempDir()
	installRoot := filepath.Join(work, "platform")
	if err := os.MkdirAll(installRoot, 0o750); err != nil {
		t.Fatal(err)
	}
	specFile := filepath.Join(work, "happy.journey.yaml")
	specYAML := `schema: kb.journey-spec/v1
name: happy-host-log-check
scenarios:
  - id: ping
    name: Ping healthy host
    cases:
      - S-999.1
    steps:
      - id: get-health
        name: GET /health
        http:
          method: GET
          url: "` + srv.URL + `/health"
        expect:
          status: 200
`
	if err := os.WriteFile(specFile, []byte(specYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	// Resolve actual host.jsonl path using the session helper.
	hostSess, err := newPrimitivesAdapter(primitivesAdapterConfig{InstallRoot: installRoot})
	if err != nil {
		t.Fatalf("newPrimitivesAdapter: %v", err)
	}
	defer func() { _ = hostSess.Close() }()
	hostLogPath := hostSess.State().Host.HostLogJSONLPath()
	if err := os.MkdirAll(filepath.Dir(hostLogPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostLogPath, []byte(`{"level":30,"msg":"ready"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--spec", specFile,
		"--install-root", installRoot,
		"--mode", "local",
		"--assert-host-log-clean",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("expected clean host.jsonl to pass, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	// Dirty log fails when --assert-host-log-clean is set, passes with explicit allowlist.
	if err := os.WriteFile(hostLogPath, []byte(`{"level":50,"code":"KB_EXPECTED_NEG","msg":"intentional error"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"run",
		"--spec", specFile,
		"--install-root", installRoot,
		"--mode", "local",
		"--assert-host-log-clean",
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected dirty host.jsonl to fail, got ok: %s", stdout.String())
	}
	if !strings.Contains(stdout.String()+stderr.String(), "KB_EXPECTED_NEG") {
		t.Errorf("expected KB_EXPECTED_NEG in failure output:\n%s\n%s", stdout.String(), stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"run",
		"--spec", specFile,
		"--install-root", installRoot,
		"--mode", "local",
		"--assert-host-log-clean",
		"--allow-host-error-code", "KB_EXPECTED_NEG",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("expected allowlisted error code to pass, got status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
}
