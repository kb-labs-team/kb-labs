package cases

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestVerifyShardEvidenceMissingEmptyAndNonDir(t *testing.T) {
	if _, err := VerifyShardEvidence(""); err == nil {
		t.Fatal("expected error for empty reportDir")
	}

	missing := filepath.Join(t.TempDir(), "does-not-exist")
	if _, err := VerifyShardEvidence(missing); err == nil {
		t.Fatal("expected error for missing directory")
	}

	filePath := filepath.Join(t.TempDir(), "not-a-dir.json")
	mustWriteFile(t, filePath, `{}`)
	if _, err := VerifyShardEvidence(filePath); err == nil {
		t.Fatal("expected error when reportDir is a regular file")
	}

	emptyDir := t.TempDir()
	if _, err := VerifyShardEvidence(emptyDir); err == nil || !strings.Contains(err.Error(), "no kb.qa-case-run/v3 evidence files found") {
		t.Fatalf("expected missing evidence error for empty dir, got %v", err)
	}

	// Only sibling wrapper and artifact directories must still fail closed.
	wrapperOnlyDir := t.TempDir()
	mustWriteFile(t, filepath.Join(wrapperOnlyDir, "service-journey.json"), `{"schema":"kb.service-journey/v1"}`)
	mustWriteFile(t, filepath.Join(wrapperOnlyDir, "diag", "run-1", "step", "summary.json"), `{"ok":false}`)
	mustWriteFile(t, filepath.Join(wrapperOnlyDir, "qa-evidence", "abc", "cfg.json"), `{}`)
	mustWriteFile(t, filepath.Join(wrapperOnlyDir, "host-dossier", "info.json"), `{}`)
	if _, err := VerifyShardEvidence(wrapperOnlyDir); err == nil || !strings.Contains(err.Error(), "no kb.qa-case-run/v3 evidence files found") {
		t.Fatalf("expected missing evidence error when only non-evidence files exist, got %v", err)
	}
}

func TestVerifyShardEvidenceMalformedAndWrongSchema(t *testing.T) {
	malformedDir := t.TempDir()
	mustWriteFile(t, filepath.Join(malformedDir, "case-run.json"), `{not valid json`)
	_, err := VerifyShardEvidence(malformedDir)
	if err == nil {
		t.Fatal("expected error for malformed JSON")
	}
	if !strings.Contains(err.Error(), "case-run.json") {
		t.Fatalf("expected offending filename in error, got %v", err)
	}

	wrongSchemaDir := t.TempDir()
	mustWriteFile(t, filepath.Join(wrongSchemaDir, "case-run.json"), `{
		"schema": "kb.qa-case-run/v2",
		"runId": "r-v2",
		"mode": "local",
		"claims": [{"claimId":"S-001.1","kind":"journey","status":"PASS"}]
	}`)
	_, err = VerifyShardEvidence(wrongSchemaDir)
	if err == nil || !strings.Contains(err.Error(), "kb.qa-case-run/v2") || !strings.Contains(err.Error(), "case-run.json") {
		t.Fatalf("expected wrong schema error naming file and schema, got %v", err)
	}

	missingSchemaDir := t.TempDir()
	mustWriteFile(t, filepath.Join(missingSchemaDir, "run.json"), `{
		"runId": "r-noschema",
		"mode": "local",
		"claims": [{"claimId":"S-001.1","kind":"journey","status":"PASS"}]
	}`)
	_, err = VerifyShardEvidence(missingSchemaDir)
	if err == nil || !strings.Contains(err.Error(), "schema") || !strings.Contains(err.Error(), "run.json") {
		t.Fatalf("expected missing schema error naming file, got %v", err)
	}

	unexpectedStatusDir := t.TempDir()
	mustWriteFile(t, filepath.Join(unexpectedStatusDir, "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-skip",
		"mode": "local",
		"claims": [{"claimId":"S-001.1","kind":"journey","status":"SKIP"}]
	}`)
	_, err = VerifyShardEvidence(unexpectedStatusDir)
	if err == nil || !strings.Contains(err.Error(), "SKIP") || !strings.Contains(err.Error(), "case-run.json") {
		t.Fatalf("expected unexpected status error naming file and status, got %v", err)
	}
}

func TestVerifyShardEvidenceZeroClaims(t *testing.T) {
	dir := t.TempDir()
	mustWriteFile(t, filepath.Join(dir, "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-empty",
		"mode": "local",
		"claims": []
	}`)

	summary, err := VerifyShardEvidence(dir)
	if err == nil {
		t.Fatal("expected error for zero claims")
	}
	if !strings.Contains(err.Error(), "0 claims") || !strings.Contains(err.Error(), "case-run.json") {
		t.Fatalf("expected zero-claims error naming file, got %v", err)
	}
	if summary.Files != 1 || summary.TotalClaims != 0 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	// One passing file plus one zero-claims file must still fail closed.
	mixedZero := t.TempDir()
	mustWriteFile(t, filepath.Join(mixedZero, "01-pass", "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-ok",
		"mode": "local",
		"claims": [{"claimId":"S-001.1","kind":"journey","status":"PASS"}]
	}`)
	mustWriteFile(t, filepath.Join(mixedZero, "02-empty", "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-empty",
		"mode": "local",
		"claims": []
	}`)
	summary, err = VerifyShardEvidence(mixedZero)
	if err == nil {
		t.Fatal("expected error when any evidence file has 0 claims")
	}
	if !strings.Contains(err.Error(), "02-empty/case-run.json") {
		t.Fatalf("expected offending file in error, got %v", err)
	}
	if summary.Files != 2 || summary.Passed != 1 || summary.TotalClaims != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
}

func TestVerifyShardEvidenceFailingAndMixedPassFail(t *testing.T) {
	failDir := t.TempDir()
	mustWriteFile(t, filepath.Join(failDir, "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-fail",
		"mode": "secured",
		"claims": [
			{"claimId":"S-016.2","kind":"journey","status":"FAIL"}
		]
	}`)
	summary, err := VerifyShardEvidence(failDir)
	if err == nil {
		t.Fatal("expected error for failing claim")
	}
	if !strings.Contains(err.Error(), "case-run.json") || !strings.Contains(err.Error(), "S-016.2") {
		t.Fatalf("expected error naming file and claim ID, got %v", err)
	}
	if summary.Files != 1 || summary.TotalClaims != 1 || summary.Passed != 0 || summary.Failed != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	mixedDir := t.TempDir()
	mustWriteFile(t, filepath.Join(mixedDir, "01-alpha", "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-alpha",
		"mode": "local",
		"claims": [
			{"claimId":"PC-001.1","kind":"journey","status":"PASS"},
			{"claimId":"S-010.1","kind":"journey","status":"PASS"}
		]
	}`)
	mustWriteFile(t, filepath.Join(mixedDir, "02-beta", "case-run.json"), `{
		"schema": "kb.qa-case-run/v3",
		"runId": "r-beta",
		"mode": "local",
		"claims": [
			{"claimId":"S-020.1","kind":"e2e","status":"PASS"},
			{"claimId":"S-020.2","kind":"e2e","status":"FAIL"}
		]
	}`)
	summary, err = VerifyShardEvidence(mixedDir)
	if err == nil {
		t.Fatal("expected error for mixed pass+fail shard")
	}
	if !strings.Contains(err.Error(), "02-beta/case-run.json") || !strings.Contains(err.Error(), "S-020.2") {
		t.Fatalf("expected error naming offending file and failing claim, got %v", err)
	}
	if strings.Contains(err.Error(), "PC-001.1") {
		t.Fatalf("passing claim should not be listed as failing, got %v", err)
	}
	if summary.Files != 2 || summary.TotalClaims != 4 || summary.Passed != 3 || summary.Failed != 1 {
		t.Fatalf("unexpected mixed summary: %+v", summary)
	}
	wantIDs := []string{"PC-001.1", "S-010.1", "S-020.1", "S-020.2"}
	if !reflect.DeepEqual(summary.CaseIDs, wantIDs) {
		t.Fatalf("CaseIDs = %v, want %v", summary.CaseIDs, wantIDs)
	}
}

func TestVerifyShardEvidencePassingSingleAndMultiSpecWithArtifacts(t *testing.T) {
	dir := t.TempDir()
	specADir := filepath.Join(dir, "01-foundation")
	art, err := WriteEvidenceArtifact(specADir, "run-a", "step.log", "ok", nil)
	if err != nil {
		t.Fatalf("WriteEvidenceArtifact: %v", err)
	}
	runA := &CaseRun{
		Schema: CaseRunSchema,
		RunID:  "run-a",
		Mode:   "local",
		Claims: []Claim{
			{
				ClaimID:   "PC-001.1",
				Kind:      "journey",
				Status:    "PASS",
				LogRef:    art.Ref,
				LogDigest: art.Digest,
			},
			{
				ClaimID: "S-002.1",
				Kind:    "journey",
				Status:  "PASS",
			},
		},
	}
	if err := WriteCaseRunJSON(filepath.Join(specADir, "case-run.json"), runA, specADir); err != nil {
		t.Fatalf("WriteCaseRunJSON A: %v", err)
	}
	mustWriteFile(t, filepath.Join(specADir, "service-journey.json"), `{"schema":"kb.service-journey/v1"}`)

	specBDir := filepath.Join(dir, "02-smoke")
	runB := &CaseRun{
		Schema: CaseRunSchema,
		RunID:  "run-b",
		Mode:   "secured",
		Claims: []Claim{
			{
				ClaimID: "S-002.1",
				Kind:    "e2e",
				Status:  "PASS",
			},
			{
				ClaimID: "S-016.1",
				Kind:    "journey",
				Status:  "PASS",
			},
		},
	}
	if err := WriteCaseRunJSON(filepath.Join(specBDir, "case-run.json"), runB, specBDir); err != nil {
		t.Fatalf("WriteCaseRunJSON B: %v", err)
	}
	// Non-evidence subtrees must be ignored cleanly.
	mustWriteFile(t, filepath.Join(dir, "diag", "run-a", "step", "summary.json"), `{"note":"ignore"}`)
	mustWriteFile(t, filepath.Join(dir, "host-dossier", "meta.json"), `{"note":"ignore"}`)

	summary, err := VerifyShardEvidence(dir)
	if err != nil {
		t.Fatalf("expected passing evidence, got %v", err)
	}
	if summary.Files != 2 || summary.TotalClaims != 4 || summary.Passed != 4 || summary.Failed != 0 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	wantIDs := []string{"PC-001.1", "S-002.1", "S-016.1"}
	if !reflect.DeepEqual(summary.CaseIDs, wantIDs) {
		t.Fatalf("CaseIDs = %v, want %v", summary.CaseIDs, wantIDs)
	}
	wantFiles := []string{"01-foundation/case-run.json", "02-smoke/case-run.json"}
	if !reflect.DeepEqual(summary.FilePaths, wantFiles) {
		t.Fatalf("FilePaths = %v, want %v", summary.FilePaths, wantFiles)
	}

	// Tampering with a referenced evidence artifact must fail closed.
	logFullPath := filepath.Join(specADir, filepath.FromSlash(art.Ref))
	mustWriteFile(t, logFullPath, "tampered")
	if _, err := VerifyShardEvidence(dir); err == nil || !strings.Contains(err.Error(), "Digest mismatch") {
		t.Fatalf("expected digest mismatch error after tampering artifact, got %v", err)
	}
}
