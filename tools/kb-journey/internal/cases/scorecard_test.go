package cases

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeEvidenceFile(t *testing.T, dir, rel string, cr CaseRun) {
	t.Helper()
	full := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := WriteCaseRunJSON(full, &cr, filepath.Dir(full)); err != nil {
		t.Fatalf("write evidence %s: %v", full, err)
	}
}

func makeEvidenceClaim(t *testing.T, dir, claimID, status string) Claim {
	t.Helper()
	artDir := filepath.Join(dir, "qa-evidence")
	if err := os.MkdirAll(artDir, 0o750); err != nil {
		t.Fatalf("mkdir qa-evidence: %v", err)
	}
	cfgRel := "qa-evidence/" + claimID + "-cfg.json"
	logRel := "qa-evidence/" + claimID + ".log"
	cfgBytes := []byte(`{"mode":"local"}`)
	logBytes := []byte("ok\n")
	if err := os.WriteFile(filepath.Join(dir, cfgRel), cfgBytes, 0o600); err != nil {
		t.Fatalf("write cfg: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, logRel), logBytes, 0o600); err != nil {
		t.Fatalf("write log: %v", err)
	}
	cfgSum := sha256.Sum256(cfgBytes)
	logSum := sha256.Sum256(logBytes)
	return Claim{
		ClaimID:      claimID,
		Kind:         "journey",
		Status:       status,
		ConfigRef:    cfgRel,
		ConfigDigest: hex.EncodeToString(cfgSum[:]),
		LogRef:       logRel,
		LogDigest:    hex.EncodeToString(logSum[:]),
	}
}

func TestBuildReleaseScorecardAggregatesTiersOSAndFailsClosed(t *testing.T) {
	root := t.TempDir()
	scenariosDir := filepath.Join(root, "scenarios")
	if err := os.MkdirAll(scenariosDir, 0o750); err != nil {
		t.Fatal(err)
	}
	s1 := `---
id: S-001
title: Core install check
area: install
priority: P0
status: active
release: true
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-001.1 | Install | Installed |
| S-001.2 | Doctor | Healthy |
`
	s2 := `---
id: S-002
title: Mind RAG check
area: mind
priority: P1
status: planned
release: true
modes: [local]
---

| # | Action | Expected |
|---|---|---|
| S-002.1 | Ask | Answer |
`
	if err := os.WriteFile(filepath.Join(scenariosDir, "S-001.md"), []byte(s1), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scenariosDir, "S-002.md"), []byte(s2), 0o600); err != nil {
		t.Fatal(err)
	}

	shardsPath := filepath.Join(root, "shards.yaml")
	shardsYAML := `schema: kb.journey-shards/v1
shards:
  - name: foundation
    tier: core
    specs:
      - suites/installer/a.journey.yaml
  - name: plugin-mind
    tier: plugin
    plugin: "@kb-labs/mind"
    specs:
      - suites/mind/b.journey.yaml
`
	if err := os.WriteFile(shardsPath, []byte(shardsYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	reportsDir := filepath.Join(root, "reports")
	coreDir := filepath.Join(reportsDir, "linux-foundation")
	mindDir := filepath.Join(reportsDir, "linux-plugin-mind")
	if err := os.MkdirAll(coreDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(mindDir, 0o750); err != nil {
		t.Fatal(err)
	}
	writeEvidenceFile(t, reportsDir, "linux-foundation/case-run.json", CaseRun{
		Schema:  CaseRunSchema,
		RunID:   "foundation-run-1",
		Mode:    "local",
		Profile: map[string]string{"os": "linux-amd64", "runtime": "go", "surface": "cli"},
		Claims: []Claim{
			makeEvidenceClaim(t, coreDir, "S-001.1", "PASS"),
			makeEvidenceClaim(t, coreDir, "S-001.2", "PASS"),
		},
	})
	writeEvidenceFile(t, reportsDir, "linux-plugin-mind/case-run.json", CaseRun{
		Schema:  CaseRunSchema,
		RunID:   "plugin-mind-run-1",
		Mode:    "local",
		Profile: map[string]string{"os": "linux-amd64", "runtime": "go", "surface": "cli"},
		Claims: []Claim{
			makeEvidenceClaim(t, mindDir, "S-002.1", "PASS"),
		},
	})
	// Non-evidence timing JSON must be ignored.
	if err := os.WriteFile(filepath.Join(reportsDir, "timing-linux-foundation.json"), []byte(`{"totalMs":100}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Strict mode fails because S-002 is still planned.
	sc, err := BuildReleaseScorecard(ScorecardOptions{
		ReportsDir:   reportsDir,
		ScenariosDir: scenariosDir,
		ShardsFile:   shardsPath,
		CandidateID:  "cand-1",
		SourceSHA:    "abc123",
	})
	if err != nil {
		t.Fatalf("BuildReleaseScorecard failed: %v", err)
	}
	if sc.Passed {
		t.Fatalf("expected Passed=false when planned release scenario exists")
	}
	if sc.Summary.TotalReleaseSteps != 3 || sc.Summary.PassedSteps != 3 || sc.Summary.FailedSteps != 0 || sc.Summary.NotRunSteps != 0 {
		t.Fatalf("unexpected summary: %+v", sc.Summary)
	}
	if len(sc.ByTier) != 2 || sc.ByTier[0].Tier != "core" || sc.ByTier[1].Tier != "plugin:@kb-labs/mind" {
		t.Fatalf("unexpected ByTier: %+v", sc.ByTier)
	}
	if len(sc.ByOS) != 1 || sc.ByOS[0].OS != "linux" || sc.ByOS[0].Passed != 3 {
		t.Fatalf("unexpected ByOS: %+v", sc.ByOS)
	}

	// AllowPlanned flips Passed to true when all steps are PASS.
	scAllowed, err := BuildReleaseScorecard(ScorecardOptions{
		ReportsDir:   reportsDir,
		ScenariosDir: scenariosDir,
		ShardsFile:   shardsPath,
		AllowPlanned: true,
	})
	if err != nil || !scAllowed.Passed {
		t.Fatalf("expected AllowPlanned=true to pass, got passed=%v err=%v errors=%v", scAllowed.Passed, err, scAllowed.Errors)
	}

	md := RenderScorecardMarkdown(sc)
	for _, want := range []string{"kb.release-scorecard/v2", "`core`", "`plugin:@kb-labs/mind`", "`linux`", "Planned release scenarios"} {
		if !strings.Contains(md, want) {
			t.Fatalf("markdown missing %q:\n%s", want, md)
		}
	}

	// Invalid evidence JSON fails closed.
	badFile := filepath.Join(reportsDir, "linux-foundation", "corrupt.json")
	if err := os.WriteFile(badFile, []byte(`{"schema":"kb.qa-case-run/v3","bad":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	scBad, err := BuildReleaseScorecard(ScorecardOptions{
		ReportsDir:   reportsDir,
		ScenariosDir: scenariosDir,
		ShardsFile:   shardsPath,
		AllowPlanned: true,
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if scBad.Passed || scBad.Summary.InvalidEvidenceFiles != 1 {
		t.Fatalf("expected invalid evidence to fail closed, got passed=%v invalid=%d", scBad.Passed, scBad.Summary.InvalidEvidenceFiles)
	}
}
