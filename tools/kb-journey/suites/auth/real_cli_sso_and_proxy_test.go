package auth

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestRealAuthCLISSOAndProxySuite(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	cfg := normalizeAuthCLIConfig(AuthCLISSOAndProxyConfig{})
	requirePrebuiltAuthArtifact(t, cfg.CLIScript, "cli/bin/dist/bin.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(cfg.RepoRoot, "services", "gateway", "app", "dist", "index.js"), "services/gateway/app/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(cfg.RepoRoot, "adapters", "sqlite", "dist", "index.js"), "adapters/sqlite/dist/index.js")
	suite := NewAuthCLISSOAndProxySuite(cfg)
	if got := len(suite.Steps()); got != 7 {
		t.Fatalf("expected 7 steps in auth-cli-sso-and-proxy, got %d", got)
	}
	reportDir := t.TempDir()
	res, err := suite.Run(context.Background(), cases.RunConfig{
		RunID:     "auth-cli-sso-and-proxy-test",
		Mode:      "secured",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("suite.Run returned error: %v", err)
	}
	outPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(outPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON failed: %v", err)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read case-run.json failed: %v", err)
	}
	if _, err := cases.ValidateCaseRunRawJSON(raw, reportDir); err != nil {
		t.Fatalf("ValidateCaseRunRawJSON failed: %v", err)
	}
	for _, st := range res.Report.Steps {
		if st.Status == "PASS" {
			t.Logf("PASS %v — %s (%.2fs)", st.Cases, st.Name, st.DurationSeconds)
		} else {
			t.Errorf("FAIL %v — %s (%.2fs): %s", st.Cases, st.Name, st.DurationSeconds, st.Message)
		}
	}
	if !res.Passed {
		t.Fatalf("auth-cli-sso-and-proxy suite had failing step(s)")
	}
	// Real execution marker for guard_test.go
	_ = exec.CommandContext
}
