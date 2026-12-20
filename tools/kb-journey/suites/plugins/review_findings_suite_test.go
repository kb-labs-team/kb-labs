package plugins

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestReviewFindingsSuiteAndValidation(t *testing.T) {
	dir := t.TempDir()
	cliScript := filepath.Join(dir, "mock-kb.sh")
	script := `#!/bin/sh
echo '{"ok":true,"data":{"findings":[{"file":"src/index.ts","line":12,"message":"unused var"}]}}'
`
	if err := os.WriteFile(cliScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	suite := NewReviewFindingsSuite(Config{CLIBin: cliScript, ProjectDir: dir})
	if got := len(suite.Steps()); got != 1 {
		t.Fatalf("expected 1 review step, got %d", got)
	}
	res, err := suite.Run(context.Background(), cases.RunConfig{Mode: "local"})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("expected review findings suite to pass: %+v", res.Report.Steps)
	}

	if err := validateReviewFindingsPayload([]byte(`{"findings":[]}`)); err != nil {
		t.Fatalf("expected empty findings array to pass, got %v", err)
	}
	if err := validateReviewFindingsPayload([]byte(`{"findings":[{"file":"a.ts","line":0}]}`)); err == nil {
		t.Fatal("expected line=0 finding to be rejected")
	}
	if err := validateReviewFindingsPayload([]byte(`{"findings":[{"file":"","line":5}]}`)); err == nil {
		t.Fatal("expected empty file finding to be rejected")
	}
	if err := validateReviewFindingsPayload([]byte(`{"result":"ok"}`)); err == nil {
		t.Fatal("expected missing findings array to be rejected")
	}
}

func TestReviewFindingsNormalizeConfigPrefersInjectedEnv(t *testing.T) {
	t.Setenv("KB_JOURNEY_CLI_PATH", "/proc/kb")
	t.Setenv("KB_JOURNEY_PROJECT_DIR", "/proc/proj")
	cfg := normalizeConfig(Config{
		Env: map[string]string{
			"KB_JOURNEY_CLI_PATH":    "/injected/kb",
			"KB_JOURNEY_PROJECT_DIR": "/injected/proj",
		},
	})
	if cfg.CLIBin != "/injected/kb" || cfg.ProjectDir != "/injected/proj" {
		t.Fatalf("expected injected env to take precedence, got CLIBin=%q ProjectDir=%q", cfg.CLIBin, cfg.ProjectDir)
	}
}
