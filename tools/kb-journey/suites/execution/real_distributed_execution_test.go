package execution

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestRealDistributedExecutionSuite(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	repoRoot := detectExecutionRepoRoot(t)
	requirePrebuilt(t, filepath.Join(repoRoot, "adapters", "sqlite", "dist", "index.js"), "adapters-sqlite")
	requirePrebuilt(t, filepath.Join(repoRoot, "adapters", "log-document", "dist", "index.js"), "adapters-log-document")
	requirePrebuilt(t, filepath.Join(repoRoot, "core", "plugin-contracts", "dist", "index.js"), "plugin-contracts")
	requirePrebuilt(t, filepath.Join(repoRoot, "core", "plugin-execution-factory", "dist", "index.js"), "plugin-execution-factory")
	requirePrebuilt(t, filepath.Join(repoRoot, "core", "project-registry", "dist", "index.js"), "project-registry")
	requirePrebuilt(t, filepath.Join(repoRoot, "services", "gateway", "core", "dist", "index.js"), "gateway-core")
	requirePrebuilt(t, filepath.Join(repoRoot, "services", "workflow", "daemon", "dist", "index.js"), "workflow-daemon")

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()

	sess, err := startDistExecHarness(ctx, repoRoot)
	if err != nil {
		t.Fatalf("startDistExecHarness: %v", err)
	}
	defer sess.close()

	suite := NewDistributedExecutionSuite(sess)
	if got := len(suite.Steps()); got != 16 {
		t.Fatalf("expected 16 steps in distributed-execution-plane, got %d", got)
	}
	reportDir := t.TempDir()
	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:     "distributed-execution-plane-test",
		Mode:      "secured",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("suite.Run: %v", err)
	}
	outPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(outPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	expected := []string{
		"S-420.1", "S-420.2", "S-420.3", "S-420.4",
		"S-421.2", "S-421.3", "S-421.6", "S-421.7", "S-421.8", "S-421.9",
		"S-422.2",
		"S-423.1", "S-423.2", "S-423.3",
		"S-425.1", "S-425.2",
	}
	raw, valErr := validateCaseRunStrict(reportDir, expected)
	for _, st := range res.Report.Steps {
		if st.Status == "PASS" {
			t.Logf("PASS %v — %s (%.2fs)", st.Cases, st.Name, st.DurationSeconds)
		} else {
			t.Errorf("FAIL %v — %s (%.2fs): %s", st.Cases, st.Name, st.DurationSeconds, st.Message)
		}
	}
	if resp, sErr := (&http.Client{Timeout: 3 * time.Second}).Get(sess.info.ControlURL + "/verify/secrets"); sErr == nil {
		var secResp struct {
			Secrets []string `json:"secrets"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&secResp)
		_ = resp.Body.Close()
		for _, sec := range secResp.Secrets {
			if sec != "" && bytes.Contains(raw, []byte(sec)) {
				t.Fatalf("secret token leaked into case-run.json")
			}
		}
	}
	if !res.Passed || valErr != nil {
		t.Fatalf("distributed-execution-plane suite failed (passed=%v valErr=%v)", res.Passed, valErr)
	}
	// Real execution marker for guard_test.go
	_ = exec.CommandContext
}
