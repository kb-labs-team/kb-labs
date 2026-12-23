package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestCLIScorecardCommand(t *testing.T) {
	root := t.TempDir()
	scenariosDir := filepath.Join(root, "scenarios")
	reportsDir := filepath.Join(root, "reports")
	artDir := filepath.Join(reportsDir, "qa-evidence")
	if err := os.MkdirAll(scenariosDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(artDir, 0o750); err != nil {
		t.Fatal(err)
	}
	scenario := `---
id: S-001
title: Demo
area: install
priority: P0
status: active
release: true
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-001.1 | Run | Ok |
`
	if err := os.WriteFile(filepath.Join(scenariosDir, "S-001.md"), []byte(scenario), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgBytes := []byte(`{"mode":"local"}`)
	logBytes := []byte("ok\n")
	if err := os.WriteFile(filepath.Join(artDir, "cfg.json"), cfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artDir, "step.log"), logBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	cfgSum := sha256.Sum256(cfgBytes)
	logSum := sha256.Sum256(logBytes)
	cr := cases.CaseRun{
		Schema:  cases.CaseRunSchema,
		RunID:   "demo-run",
		Mode:    "local",
		Profile: map[string]string{"os": "linux-amd64", "runtime": "go", "surface": "cli"},
		Claims: []cases.Claim{{
			ClaimID:      "S-001.1",
			Kind:         "journey",
			Status:       "PASS",
			ConfigRef:    "qa-evidence/cfg.json",
			ConfigDigest: hex.EncodeToString(cfgSum[:]),
			LogRef:       "qa-evidence/step.log",
			LogDigest:    hex.EncodeToString(logSum[:]),
		}},
	}
	if err := cases.WriteCaseRunJSON(filepath.Join(reportsDir, "case-run.json"), &cr, reportsDir); err != nil {
		t.Fatal(err)
	}

	jsonOut := filepath.Join(root, "scorecard.json")
	mdOut := filepath.Join(root, "scorecard.md")
	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"scorecard",
		"--reports-dir", reportsDir,
		"--scenarios-dir", scenariosDir,
		"--json-out", jsonOut,
		"--markdown-out", mdOut,
		"--require-release-green",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("scorecard failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var env struct {
		Ok   bool                   `json:"ok"`
		Data cases.ReleaseScorecard `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || !env.Ok || !env.Data.Passed {
		t.Fatalf("unexpected scorecard JSON: %s (err=%v)", stdout.String(), err)
	}
	if _, err := os.Stat(jsonOut); err != nil {
		t.Fatalf("missing json-out: %v", err)
	}
	if _, err := os.Stat(mdOut); err != nil {
		t.Fatalf("missing markdown-out: %v", err)
	}
}
