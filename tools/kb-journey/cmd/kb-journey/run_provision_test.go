package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestRunProvisionFromAndTimingOut(t *testing.T) {
	work := t.TempDir()
	snapDir := filepath.Join(work, "base-snapshot")
	if err := os.MkdirAll(filepath.Join(snapDir, "state"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "state", "marker.txt"), []byte("clean"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "host.pid"), []byte("12345"), 0o600); err != nil {
		t.Fatal(err)
	}

	reportDir := filepath.Join(work, "reports")
	timingPath := filepath.Join(work, "timing", "phases.json")
	var stdout, stderr bytes.Buffer

	status := executeForTest([]string{
		"run",
		"--suite", "smoke",
		"--provision-from", snapDir,
		"--report-dir", reportDir,
		"--timing-out", timingPath,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("run --provision-from failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	raw, err := os.ReadFile(timingPath)
	if err != nil {
		t.Fatalf("read timing JSON: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("decode timing JSON: %v", err)
	}
	for _, key := range []string{"provisionMs", "bootMs", "executeMs", "teardownMs", "totalMs"} {
		if _, ok := fields[key]; !ok {
			t.Errorf("timing JSON missing required key %q: %s", key, string(raw))
		}
	}
	var timing PhaseTiming
	if err := json.Unmarshal(raw, &timing); err != nil {
		t.Fatalf("decode PhaseTiming: %v", err)
	}
	if len(timing.Ports) != 2 || timing.Ports[0] == timing.Ports[1] {
		t.Errorf("expected 2 distinct allocated ports in timing JSON, got %v", timing.Ports)
	}
	if timing.PlatformRoot == "" || filepath.Clean(timing.PlatformRoot) == filepath.Clean(snapDir) {
		t.Errorf("expected isolated cloned PlatformRoot distinct from snapDir, got %q", timing.PlatformRoot)
	}
	// Source snapshot remains untouched (volatile host.pid still present).
	if _, err := os.Stat(filepath.Join(snapDir, "host.pid")); err != nil {
		t.Errorf("expected source snapshot untouched: %v", err)
	}
	// Auto-created cloned temp root is cleaned up on teardown.
	if _, err := os.Stat(timing.PlatformRoot); !os.IsNotExist(err) {
		t.Errorf("expected temp cloned PlatformRoot %q removed after teardown", timing.PlatformRoot)
	}
}

func TestRunPlatformRootAliasAndConflict(t *testing.T) {
	work := t.TempDir()
	rootA := filepath.Join(work, "root-a")
	rootB := filepath.Join(work, "root-b")
	if err := os.MkdirAll(rootA, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(rootB, 0o755); err != nil {
		t.Fatal(err)
	}
	timingPath := filepath.Join(work, "timing.json")

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--suite", "smoke",
		"--platform-root", rootA,
		"--timing-out", timingPath,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("run --platform-root failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	raw, err := os.ReadFile(timingPath)
	if err != nil {
		t.Fatalf("read timing JSON: %v", err)
	}
	var timing PhaseTiming
	if err := json.Unmarshal(raw, &timing); err != nil {
		t.Fatalf("decode timing JSON: %v", err)
	}
	if filepath.Clean(timing.PlatformRoot) != filepath.Clean(rootA) {
		t.Errorf("expected PlatformRoot=%q, got %q", rootA, timing.PlatformRoot)
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"run",
		"--suite", "smoke",
		"--install-root", rootA,
		"--platform-root", rootB,
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected conflict error when --install-root and --platform-root differ, got ok: %s", stdout.String())
	}
}
