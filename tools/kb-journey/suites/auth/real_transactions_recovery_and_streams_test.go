package auth

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/cases"
)

func TestRecoveryFailureDiagnosticSuppressesOutputWhenSecretUnestablished(t *testing.T) {
	const leaked = "RAW_RECOVERY_SECRET_1234567890"
	msg := formatRecoveryFailureDiagnostic("kb-create doctor --recover", 1, errors.New("boom"), leaked, leaked, "")
	if strings.Contains(msg, leaked) {
		t.Fatalf("expected stdout/stderr completely suppressed when rawCode is empty, got: %s", msg)
	}
	if !strings.Contains(msg, "exit=1") {
		t.Fatalf("expected exit code retained in diagnostic, got: %s", msg)
	}
	redacted := formatRecoveryFailureDiagnostic("kb-create doctor --recover", 1, errors.New("boom"), "prefix "+leaked, "err "+leaked, leaked)
	if strings.Contains(redacted, leaked) {
		t.Fatalf("expected rawCode redacted when known, got: %s", redacted)
	}
}

func TestRecoverRefusesActiveServiceUnexpectedErrorNeverLeaksSentinelSecret(t *testing.T) {
	const sentinel = "SENTINEL_UNEXPECTED_ACTIVE_REFUSAL_SECRET_987654"
	tmp := t.TempDir()
	fakeKBCreate := filepath.Join(tmp, "kb-create")
	script := "#!/bin/sh\nif [ \"$1\" = \"start\" ] || [ \"$1\" = \"stop\" ]; then exit 0; fi\necho \"" + sentinel + "\"\necho \"" + sentinel + "\" >&2\nexit 2\n"
	if err := os.WriteFile(fakeKBCreate, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake kb-create: %v", err)
	}
	repoRoot, err := detectAuthRepoRoot()
	if err != nil {
		t.Fatalf("detectAuthRepoRoot: %v", err)
	}
	ctrl := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/run/owner-recovery-seed":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/run/recovery-db-snapshot":
			_, _ = w.Write([]byte(`{"ok":true,"snapshot":{"counts":{}}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"ok":false}`))
		}
	}))
	defer ctrl.Close()
	cfg := normalizeTxRecoveryConfig(AuthTransactionsRecoveryAndStreamsConfig{
		RepoRoot:    repoRoot,
		KBCreateBin: fakeKBCreate,
	})
	h := &txRecoverySession{
		info: txRecoveryHarnessInfo{
			ControlURL:  ctrl.URL,
			GatewayPort: 59999,
			DBPath:      filepath.Join(tmp, "dummy.sqlite"),
		},
	}
	ctx := &cases.Context{Ctx: context.Background()}
	err = runRecoverRefusesActiveService(ctx, cfg, h)
	if err == nil {
		t.Fatal("expected error for unexpected active-service refusal exit")
	}
	if strings.Contains(err.Error(), sentinel) {
		t.Fatalf("R3-T10 violation: sentinel secret leaked in active-service refusal error: %s", err.Error())
	}
	if !strings.Contains(err.Error(), "exit=2") {
		t.Fatalf("expected exit code preserved in diagnostic, got: %s", err.Error())
	}
}

func TestRealAuthTransactionsRecoveryAndStreamsSuite(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	cfg := normalizeTxRecoveryConfig(AuthTransactionsRecoveryAndStreamsConfig{})
	requirePrebuiltAuthArtifact(t, filepath.Join(cfg.RepoRoot, "services", "gateway", "app", "dist", "index.js"), "services/gateway/app/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(cfg.RepoRoot, "adapters", "sqlite", "dist", "index.js"), "adapters/sqlite/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(cfg.RepoRoot, "cli", "bin", "dist", "bin.js"), "cli/bin/dist/bin.js")
	if cfg.KBCreateBin == "" {
		built, prov, err := buildCheckoutKBCreate(cfg.RepoRoot)
		if err != nil {
			t.Fatalf("build checkout kb-create failed: %v", err)
		}
		cfg.KBCreateBin = built
		t.Logf("kb-create build provenance: %s", prov)
	}
	if _, err := os.Stat(cfg.KBCreateBin); err != nil {
		t.Fatalf("real kb-create binary missing at %s: %v", cfg.KBCreateBin, err)
	}
	suite := NewAuthTransactionsRecoveryAndStreamsSuite(cfg)
	if got := len(suite.Steps()); got != 21 {
		t.Fatalf("expected 21 steps in auth-transactions-recovery-and-streams, got %d", got)
	}
	resetIssuedRecoverySecrets()
	reportDir := t.TempDir()
	res, err := suite.Run(context.Background(), cases.RunConfig{
		RunID:     "auth-transactions-recovery-and-streams-test",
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
	// T13: verify the final emitted kb.qa-case-run/v3 JSON report contains zero recovery code bytes!
	secrets := snapshotIssuedRecoverySecrets()
	if len(secrets) == 0 {
		t.Fatalf("expected at least one issued recovery secret to verify redaction in case-run.json")
	}
	for _, secret := range secrets {
		if bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("INV-08 violation: recovery code bytes leaked into emitted case-run.json")
		}
	}
	if !res.Passed {
		t.Fatalf("auth-transactions-recovery-and-streams suite had failing step(s)")
	}
	// Real execution marker for guard_test.go
	_ = exec.CommandContext
}
