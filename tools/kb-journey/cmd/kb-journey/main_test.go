package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIListValidateAndSnapshot(t *testing.T) {
	var stdout, stderr bytes.Buffer
	// 1. list --json
	status := executeForTest([]string{"list", "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("list failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"smoke"`) || !strings.Contains(stdout.String(), `"PC-001.1"`) {
		t.Fatalf("unexpected list output: %s", stdout.String())
	}

	// 2. snapshot create + restore round-trip
	work := t.TempDir()
	src := filepath.Join(work, "src")
	_ = os.MkdirAll(src, 0o755)
	_ = os.WriteFile(filepath.Join(src, "config.json"), []byte(`{"ok":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(src, "host.pid"), []byte("123"), 0o600)
	archive := filepath.Join(work, "snap.tar.zst")
	dest := filepath.Join(work, "dest")

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "create", "--root", src, "--out", archive, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot create failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "restore", "--src", archive, "--root", dest, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot restore failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if _, err := os.Stat(filepath.Join(dest, "config.json")); err != nil {
		t.Fatalf("expected config.json restored: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "host.pid")); !os.IsNotExist(err) {
		t.Fatalf("expected host.pid stripped")
	}

	// 3. run --playwright-json + validate --case-run
	pwPath := filepath.Join(work, "pw.json")
	pwJSON := `{"suites":[{"title":"s","specs":[{"title":"S-016.1 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
	_ = os.WriteFile(pwPath, []byte(pwJSON), 0o600)
	reportDir := filepath.Join(work, "reports")

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"run", "--playwright-json", pwPath, "--run-id", "cli-pw-1", "--report-dir", reportDir, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("run --playwright-json failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	caseRunPath := filepath.Join(reportDir, "case-run.json")
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--case-run", caseRunPath, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var env struct {
		Ok bool `json:"ok"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || !env.Ok {
		t.Fatalf("expected ok JSON envelope from validate, got: %s (err=%v)", stdout.String(), err)
	}

	// 4. validate --spec on starter steps directory and reject forbidden YAML key
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--spec", filepath.Join("..", "..", "steps"), "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate --spec steps failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"auth-login"`) || !strings.Contains(stdout.String(), `"install-plugin"`) || !strings.Contains(stdout.String(), `"create-foreign-repo"`) {
		t.Fatalf("unexpected validate --spec output: %s", stdout.String())
	}

	badSpec := filepath.Join(work, "bad.journey.yaml")
	_ = os.WriteFile(badSpec, []byte("schema: kb.journey-spec/v1\nname: bad\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: s\n        if: true\n        cli: {command: kb, args: [status]}\n"), 0o600)
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--spec", badSpec, "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected validate --spec to reject forbidden `if` key, got ok: %s", stdout.String())
	}
}
