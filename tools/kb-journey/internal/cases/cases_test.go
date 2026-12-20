package cases

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/diag"
)

func TestSuiteDSLStrictV3SchemaAndWrapper(t *testing.T) {
	reportDir := t.TempDir()
	s := NewSuite("install-smoke")
	s.Flow("bootstrap platform", []string{"PC-001.1"}).
		Capability("installer").
		Provide("root").
		Run(func(ctx *Context) error {
			ctx.Provide("root", "/opt/kb-platform")
			ctx.CaptureConfig(`{"apiKey": "cfg-secret-123456"}`)
			ctx.RecordInvocation(diag.InvocationRecord{
				Command:  "kb-create",
				Argv:     []string{"kb-create", "install"},
				ExitCode: 0,
			})
			return nil
		})
	s.Step("verify health", []string{"S-016.1"}, func(ctx *Context) error {
		root, err := ctx.MustRequireString("root")
		if err != nil {
			return err
		}
		if root != "/opt/kb-platform" {
			return errors.New("unexpected root")
		}
		return nil
	})

	res, err := s.Run(context.Background(), RunConfig{
		RunID:       "run-strict-1",
		Mode:        "local",
		CandidateID: "sha256:" + strings.Repeat("a", 64),
		Profile:     map[string]string{"os": "darwin"},
		Selection:   []string{"PC-001.1", "S-016.1"},
		ReportDir:   reportDir,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected suite to pass")
	}

	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatal(err)
	}

	// Strictly enforce allowed root & per-claim keys and verify digests on disk.
	parsed, err := ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		t.Fatalf("ValidateCaseRunRawJSON: %v\n%s", err, raw)
	}
	if len(parsed.Claims) != 2 {
		t.Fatalf("expected 2 claims, got %d", len(parsed.Claims))
	}
	c0 := parsed.Claims[0]
	if c0.ConfigRef == "" || len(c0.ConfigDigest) != 64 || c0.LogRef == "" || len(c0.LogDigest) != 64 {
		t.Fatalf("expected real relative refs and 64-hex digests, got %+v", c0)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(reportDir, filepath.FromSlash(c0.ConfigRef)))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cfgBytes), "cfg-secret-123456") {
		t.Errorf("config evidence artifact leaked secret: %s", cfgBytes)
	}

	// Wrapper report kb.service-journey/v1 nests case_run compatibly.
	wrapperPath := filepath.Join(reportDir, "service-journey.json")
	if err := WriteServiceJourneyJSON(wrapperPath, res.Report, reportDir); err != nil {
		t.Fatalf("WriteServiceJourneyJSON: %v", err)
	}
	wrapRaw, err := os.ReadFile(wrapperPath)
	if err != nil {
		t.Fatal(err)
	}
	var wrapMap map[string]json.RawMessage
	if err := json.Unmarshal(wrapRaw, &wrapMap); err != nil {
		t.Fatal(err)
	}
	if string(wrapMap["schema"]) != `"`+ServiceJourneySchema+`"` {
		t.Errorf("unexpected wrapper schema: %s", wrapMap["schema"])
	}
	if _, err := ValidateCaseRunRawJSON(wrapMap["case_run"], reportDir); err != nil {
		t.Errorf("nested case_run invalid: %v", err)
	}
}

func TestSuiteMissingProviderAndFailureDiagBundle(t *testing.T) {
	bad := NewSuite("missing-dep")
	bad.Flow("consumer", []string{"S-001.1"}).Require("nope").Run(func(_ *Context) error { return nil })
	if err := bad.Validate(); err == nil {
		t.Fatalf("expected Validate to fail for unsatisfied Require")
	}

	reportDir := t.TempDir()
	s := NewSuite("failing-suite")
	s.Step("explode", []string{"S-016.2"}, func(_ *Context) error {
		return errors.New("boom --token secret-abc")
	})
	res, err := s.Run(context.Background(), RunConfig{
		RunID:     "run-fail-1",
		Mode:      "secured",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if res.Passed {
		t.Fatalf("expected suite to fail")
	}
	if res.CaseRun.Claims[0].Status != "FAIL" {
		t.Fatalf("expected FAIL claim, got %+v", res.CaseRun.Claims[0])
	}
	bundleDir := res.Report.Steps[0].DiagBundle
	if bundleDir == "" {
		t.Fatalf("expected diag bundle directory on failure")
	}
	summaryBytes, err := os.ReadFile(filepath.Join(bundleDir, "summary.json"))
	if err != nil {
		t.Fatalf("expected summary.json in diag bundle: %v", err)
	}
	if strings.Contains(string(summaryBytes), "secret-abc") {
		t.Errorf("secret leaked in diag summary: %s", summaryBytes)
	}
}

func TestValidateCaseRunRejectsExtraKeysAndBadDigests(t *testing.T) {
	badRoot := `{"schema":"kb.qa-case-run/v3","runId":"r1","mode":"local","extra":true,"claims":[]}`
	if _, err := ValidateCaseRunRawJSON([]byte(badRoot), ""); err == nil {
		t.Errorf("expected rejection for unexpected root key")
	}
	badClaim := `{"schema":"kb.qa-case-run/v3","runId":"r1","mode":"local","claims":[{"claimId":"S-001.1","kind":"journey","status":"PASS","bonus":1}]}`
	if _, err := ValidateCaseRunRawJSON([]byte(badClaim), ""); err == nil {
		t.Errorf("expected rejection for unexpected claim key")
	}
	badDigest := &CaseRun{
		Schema: CaseRunSchema, RunID: "r1", Mode: "local",
		Claims: []Claim{{ClaimID: "S-001.1", Kind: "journey", Status: "PASS", LogRef: "a.log", LogDigest: strings.Repeat("A", 64)}},
	}
	if err := ValidateCaseRun(badDigest, ""); err == nil {
		t.Errorf("expected rejection for uppercase digest")
	}
	traversal := &CaseRun{
		Schema: CaseRunSchema, RunID: "r1", Mode: "local",
		Claims: []Claim{{ClaimID: "S-001.1", Kind: "journey", Status: "PASS", LogRef: "../a.log", LogDigest: strings.Repeat("a", 64)}},
	}
	if err := ValidateCaseRun(traversal, ""); err == nil {
		t.Errorf("expected rejection for traversal ref")
	}
}
