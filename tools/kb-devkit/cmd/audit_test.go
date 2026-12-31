package cmd

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/devkit/internal/audit"
)

// case: S-475.8
func TestAuditCommandJSONContractAndExitCodes(t *testing.T) {
	origDir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	hadHelpCmd := false
	for _, sub := range rootCmd.Commands() {
		if sub.Name() == "help" {
			hadHelpCmd = true
			break
		}
	}
	t.Cleanup(func() {
		_ = os.Chdir(origDir)
		auditFormat = "table"
		auditStrict = false
		auditBaseline = ""
		auditNoBaseline = false
		auditUpdateBaseline = false
		auditPruneBaseline = false
		auditOnly = nil
		auditExclude = nil
		jsonMode = false
		agentMode = false
		outputFlag = ""
		configPath = ""
		if !hadHelpCmd {
			for _, sub := range rootCmd.Commands() {
				if sub.Name() == "help" {
					rootCmd.RemoveCommand(sub)
					break
				}
			}
		}
	})

	root := t.TempDir()
	mustWrite := func(rel, content string) {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if mkErr := os.MkdirAll(filepath.Dir(full), 0o755); mkErr != nil {
			t.Fatal(mkErr)
		}
		if wErr := os.WriteFile(full, []byte(content), 0o644); wErr != nil {
			t.Fatal(wErr)
		}
	}
	mustWrite("pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	mustWrite("packages/lib/package.json", `{"name":"@fixture/lib","version":"1.0.0"}`)
	mustWrite("devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
`)
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}

	// Valid clean workspace -> exit 0, canonical JSON shape with all 4 detectors.
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	code := clikitcommand.Execute(rootCmd, []string{"audit", "--json"}, &stdout, &stderr)
	if code.Code() != 0 {
		t.Fatalf("clean audit exit = %d, want 0; stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
	var envelope struct {
		OK   bool         `json:"ok"`
		Data audit.Report `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &envelope); err != nil {
		t.Fatalf("decode json envelope: %v; out=%s", err, stdout.String())
	}
	if !envelope.OK || !envelope.Data.OK || len(envelope.Data.Detectors) != 4 {
		t.Fatalf("unexpected clean report: %+v", envelope)
	}
	if envelope.Data.Summary.DetectorsTotal != 4 || envelope.Data.Summary.DetectorsClean != 4 {
		t.Fatalf("unexpected summary: %+v", envelope.Data.Summary)
	}

	// Invalid format -> exit 2 KB_RUNTIME_INPUT_INVALID.
	stdout.Reset()
	stderr.Reset()
	code = clikitcommand.Execute(rootCmd, []string{"audit", "--format", "xml", "--json"}, &stdout, &stderr)
	if code.Code() != 2 {
		t.Fatalf("invalid format exit = %d, want 2; stdout=%s", code.Code(), stdout.String())
	}

	// Invalid detector ID -> exit 2 KB_RUNTIME_INPUT_INVALID.
	stdout.Reset()
	stderr.Reset()
	code = clikitcommand.Execute(rootCmd, []string{"audit", "--only", "unknown-detector", "--json"}, &stdout, &stderr)
	if code.Code() != 2 {
		t.Fatalf("invalid detector exit = %d, want 2; stdout=%s", code.Code(), stdout.String())
	}

	// Finding -> exit 1 KB_DEVKIT_AUDIT_FAILED with report data.
	mustWrite("devkit.yaml", `schemaVersion: 2
workspace:
  packageManager: pnpm
  categories:
    ts-lib:
      match: ["packages/*"]
      language: typescript
      preset: node-lib
presets:
  node-lib:
    language: typescript
ciZones:
  - id: broken
    label: Broken
    paths: [no-such-path]
  - id: unclassified
    label: Unclassified
    paths: []
`)
	auditOnly = nil
	auditExclude = nil
	auditFormat = "table"
	stdout.Reset()
	stderr.Reset()
	code = clikitcommand.Execute(rootCmd, []string{"audit", "--json"}, &stdout, &stderr)
	if code.Code() != 1 {
		t.Fatalf("failing audit exit = %d, want 1; stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
	var failEnv struct {
		OK    bool         `json:"ok"`
		Data  audit.Report `json:"data"`
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &failEnv); err != nil {
		t.Fatalf("decode failing envelope: %v; out=%s", err, stdout.String())
	}
	if failEnv.OK || failEnv.Error.Code != "KB_DEVKIT_AUDIT_FAILED" || failEnv.Data.Summary.Errors == 0 {
		t.Fatalf("unexpected failing envelope: %+v", failEnv)
	}

	// Update default baseline, verify auto-load passes --strict, and --no-baseline bypasses it.
	auditOnly = nil
	auditExclude = nil
	auditFormat = "table"
	auditBaseline = ""
	auditNoBaseline = false
	auditPruneBaseline = false
	auditUpdateBaseline = true
	stdout.Reset()
	stderr.Reset()
	if code := clikitcommand.Execute(rootCmd, []string{"audit", "--no-baseline", "--update-baseline", "--json"}, &stdout, &stderr); code.Code() != 0 {
		t.Fatalf("update default baseline exit = %d, want 0; stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}

	auditUpdateBaseline = false
	auditNoBaseline = false
	stdout.Reset()
	stderr.Reset()
	if code := clikitcommand.Execute(rootCmd, []string{"audit", "--strict", "--json"}, &stdout, &stderr); code.Code() != 0 {
		t.Fatalf("auto-load default baseline exit = %d, want 0; stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
	var autoEnv struct {
		OK   bool         `json:"ok"`
		Data audit.Report `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &autoEnv); err != nil {
		t.Fatalf("decode auto-load envelope: %v", err)
	}
	if !autoEnv.OK || autoEnv.Data.BaselinePath != audit.DefaultBaselinePath || autoEnv.Data.Summary.Baselined != 1 {
		t.Fatalf("unexpected auto-load report: %+v", autoEnv.Data)
	}

	stdout.Reset()
	stderr.Reset()
	if code := clikitcommand.Execute(rootCmd, []string{"audit", "--no-baseline", "--json"}, &stdout, &stderr); code.Code() != 1 {
		t.Fatalf("--no-baseline exit = %d, want 1; stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
}
