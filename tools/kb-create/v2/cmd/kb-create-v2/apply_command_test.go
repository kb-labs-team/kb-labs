package v2cli

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/diagnostics"
)

// case: PC-001.2
func TestApplyDossierKeepsPackageManagerFailureDetails(t *testing.T) {
	const secret = "synthetic-secret-sentinel"
	root := t.TempDir()
	logPath := root + "/installer/logs/apply-test.log"
	failure := contracts.NewDiag(contracts.CodeApplyFailed, "package manager failed", "inspect the local log",
		errors.New("pnpm add failed with TOKEN="+secret))
	failure.Meta = map[string]any{
		"postFailureResourceState": map[string]bool{"stageRootAccessible": true},
		"packageManagerExitCode":   "47",
		"packageManagerStderrTail": strings.Repeat("x", 5000) + ` TOKEN="` + secret + `"`,
	}

	result := applyDossier(root, "package-manager-failure", logPath, contracts.ResolvedInstallPlan{}, []string{secret}, failure)
	stderrTail, ok := result.Meta["packageManagerStderrTail"].(string)
	if result.Code != contracts.CodeApplyFailed || result.Meta["packageManagerExitCode"] != "47" ||
		!ok || len(stderrTail) > 4096 || !strings.Contains(stderrTail, `TOKEN="[REDACTED]"`) ||
		strings.Contains(stderrTail, secret) || result.Meta["logPath"] != logPath {
		t.Fatalf("apply diagnostic = code %q details %#v", result.Code, result.Meta)
	}
	if strings.Contains(result.Cause, secret) || strings.Contains(result.Reason, secret) ||
		result.Cause != `pnpm add failed with TOKEN="[REDACTED]"` || result.Reason != result.Cause {
		t.Fatalf("apply cause was not value-redacted: cause=%q reason=%q", result.Cause, result.Reason)
	}
	envelope, err := diag.ToEnvelope(result)
	if err != nil {
		t.Fatal(err)
	}
	output, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(output), secret) || strings.Contains(envelope.Cause, secret) {
		t.Fatalf("CLI error envelope leaked synthetic secret: %s", output)
	}
	if strings.Contains(string(output), "postFailureResourceState") {
		t.Fatal("CLI envelope contains private probe")
	}
	diagnosticPath, ok := result.Meta["diagnosticPath"].(string)
	if !ok {
		t.Fatalf("apply diagnostic omitted dossier path: %#v", result.Meta)
	}
	data, err := os.ReadFile(diagnosticPath)
	if err != nil {
		t.Fatal(err)
	}
	var dossier diagnostics.Dossier
	if err := json.Unmarshal(data, &dossier); err != nil {
		t.Fatal(err)
	}
	if !dossier.PostFailureResourceState["stageRootAccessible"] {
		t.Fatal("dossier omitted resource probe")
	}
	dossierTail, ok := dossier.Error.Meta["packageManagerStderrTail"].(string)
	if dossier.Error.Meta["packageManagerExitCode"] != "47" || !ok || len(dossierTail) > 4096 ||
		strings.Contains(dossierTail, secret) || strings.Contains(dossier.Error.Cause, secret) || strings.Contains(string(data), secret) {
		t.Fatalf("dossier dropped or leaked package-manager details: %#v", dossier.Error.Meta)
	}
}

func TestAttachDossierMetaRespectsDiagnosticContract(t *testing.T) {
	attachDossierMeta(nil, "/tmp/apply.log", "/tmp/dossier.json")

	root := t.TempDir()
	logPath := root + "/installer/logs/apply-invalid.log"

	t.Run("undeclared fields are omitted for KB_RUNTIME_INPUT_INVALID", func(t *testing.T) {
		inputErr := contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "invalid input", "fix the input", errors.New("bad value"))
		result := applyDossier(root, "invalid-input-dossier", logPath, contracts.ResolvedInstallPlan{}, nil, inputErr)
		if result.Code != "KB_RUNTIME_INPUT_INVALID" {
			t.Fatalf("applyDossier code = %q, want KB_RUNTIME_INPUT_INVALID", result.Code)
		}
		if result.Meta != nil {
			t.Fatalf("expected nil Meta when no dossier fields are declared, got %#v", result.Meta)
		}
		envelope, err := diag.ToEnvelope(result)
		if err != nil {
			t.Fatalf("diag.ToEnvelope failed: %v", err)
		}
		if envelope.Code != "KB_RUNTIME_INPUT_INVALID" {
			t.Fatalf("envelope.Code = %q, want KB_RUNTIME_INPUT_INVALID", envelope.Code)
		}
		if _, exists := envelope.Details["logPath"]; exists {
			t.Fatalf("envelope unexpectedly included logPath: %#v", envelope.Details)
		}
		if _, exists := envelope.Details["diagnosticPath"]; exists {
			t.Fatalf("envelope unexpectedly included diagnosticPath: %#v", envelope.Details)
		}

		opErr := contracts.NewDiag("KB_RUNTIME_INPUT_INVALID", "invalid input", "fix the input", errors.New("bad value"))
		opResult := operationDiagnostic(root, "invalid-input-op", logPath, opErr, nil)
		if opResult.Meta != nil {
			t.Fatalf("operationDiagnostic expected nil Meta for KB_RUNTIME_INPUT_INVALID, got %#v", opResult.Meta)
		}
		if _, err := diag.ToEnvelope(opResult); err != nil {
			t.Fatalf("operationDiagnostic diag.ToEnvelope failed: %v", err)
		}
	})

	t.Run("declared fields are attached for KB_INSTALL_APPLY_FAILED", func(t *testing.T) {
		applyErr := contracts.NewDiag(contracts.CodeApplyFailed, "apply failed", "inspect the log", errors.New("boom"))
		result := applyDossier(root, "apply-failed-dossier", logPath, contracts.ResolvedInstallPlan{}, nil, applyErr)
		if result.Meta["logPath"] != logPath {
			t.Fatalf("logPath = %#v, want %q", result.Meta["logPath"], logPath)
		}
		diagnosticPath, ok := result.Meta["diagnosticPath"].(string)
		if !ok || diagnosticPath == "" {
			t.Fatalf("diagnosticPath = %#v, want non-empty string", result.Meta["diagnosticPath"])
		}
		envelope, err := diag.ToEnvelope(result)
		if err != nil {
			t.Fatalf("diag.ToEnvelope failed: %v", err)
		}
		if envelope.Code != contracts.CodeApplyFailed {
			t.Fatalf("envelope.Code = %q, want %q", envelope.Code, contracts.CodeApplyFailed)
		}
		if envelope.Details["logPath"] != logPath || envelope.Details["diagnosticPath"] != diagnosticPath {
			t.Fatalf("envelope.Details = %#v, want logPath and diagnosticPath", envelope.Details)
		}
	})

	t.Run("empty paths leave Meta nil", func(t *testing.T) {
		applyErr := contracts.NewDiag(contracts.CodeApplyFailed, "apply failed", "inspect the log", errors.New("boom"))
		attachDossierMeta(applyErr, "", "")
		if applyErr.Meta != nil {
			t.Fatalf("expected nil Meta for empty paths, got %#v", applyErr.Meta)
		}
	})

	t.Run("partial declaration attaches only declared field", func(t *testing.T) {
		hostErr := contracts.NewDiag(contracts.CodeUpdateHostNotHealthy, "host unhealthy", "run doctor", errors.New("boom"))
		attachDossierMeta(hostErr, logPath, root+"/dossier.json")
		if hostErr.Meta["logPath"] != logPath {
			t.Fatalf("logPath = %#v, want %q", hostErr.Meta["logPath"], logPath)
		}
		if _, exists := hostErr.Meta["diagnosticPath"]; exists {
			t.Fatalf("diagnosticPath should not be attached for %s: %#v", contracts.CodeUpdateHostNotHealthy, hostErr.Meta)
		}
	})
}
