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

func TestShardPerSpecProvisionIsolation(t *testing.T) {
	work := t.TempDir()
	snapDir := filepath.Join(work, "base-snapshot")
	if err := os.MkdirAll(filepath.Join(snapDir, "state"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "state", "marker.txt"), []byte("clean"), 0o600); err != nil {
		t.Fatal(err)
	}

	spec1Path := filepath.Join(work, "spec-one.journey.yaml")
	spec1YAML := `schema: kb.journey-spec/v1
name: shard-iso-one
vars:
  platformRoot: "${{ env.KB_PLATFORM_ROOT }}"
scenarios:
  - id: mutate-platform
    name: Mutate marker inside provisioned PlatformRoot
    cases:
      - S-200.1
    steps:
      - id: write-marker
        name: Mutate marker.txt
        fs:
          action: write
          path: "${{ vars.platformRoot }}/state/marker.txt"
          content: "mutated-by-spec-1"
      - id: write-extra
        name: Create spec-1-only file
        fs:
          action: write
          path: "${{ vars.platformRoot }}/state/spec1-only.txt"
          content: "present"
`
	if err := os.WriteFile(spec1Path, []byte(spec1YAML), 0o600); err != nil {
		t.Fatal(err)
	}

	spec2Path := filepath.Join(work, "spec-two.journey.yaml")
	spec2YAML := `schema: kb.journey-spec/v1
name: shard-iso-two
vars:
  platformRoot: "${{ env.KB_PLATFORM_ROOT }}"
scenarios:
  - id: verify-clean-platform
    name: Verify fresh clone did not inherit spec 1 mutations
    cases:
      - S-200.2
    steps:
      - id: check-marker
        name: Marker must still be clean
        fs:
          action: assert-contains
          path: "${{ vars.platformRoot }}/state/marker.txt"
          text: "clean"
      - id: check-extra-absent
        name: Spec 1 extra file must be absent
        fs:
          action: assert-absent
          path: "${{ vars.platformRoot }}/state/spec1-only.txt"
`
	if err := os.WriteFile(spec2Path, []byte(spec2YAML), 0o600); err != nil {
		t.Fatal(err)
	}

	shardsPath := filepath.Join(work, "shards.yaml")
	shardsYAML := `schema: kb.journey-shards/v1
shards:
  - name: iso-test
    description: Per-spec CoW isolation test
    specs:
      - spec-one.journey.yaml
      - spec-two.journey.yaml
`
	if err := os.WriteFile(shardsPath, []byte(shardsYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	reportDir := filepath.Join(work, "reports")
	timingPath := filepath.Join(work, "timing.json")
	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--shard", "iso-test",
		"--shards-file", shardsPath,
		"--provision-from", snapDir,
		"--report-dir", reportDir,
		"--timing-out", timingPath,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("shard run failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	// Source snapshot remains clean.
	orig, err := os.ReadFile(filepath.Join(snapDir, "state", "marker.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(orig) != "clean" {
		t.Fatalf("source snapshot mutated: %q", string(orig))
	}
	if _, err := os.Stat(filepath.Join(snapDir, "state", "spec1-only.txt")); !os.IsNotExist(err) {
		t.Fatalf("source snapshot unexpectedly contains spec1-only.txt")
	}

	// Timing file was populated.
	raw, err := os.ReadFile(timingPath)
	if err != nil {
		t.Fatalf("read timing JSON: %v", err)
	}
	var timing PhaseTiming
	if err := json.Unmarshal(raw, &timing); err != nil {
		t.Fatalf("decode timing JSON: %v", err)
	}
	if len(timing.Ports) != 2 {
		t.Errorf("expected 2 allocated ports in timing JSON, got %v", timing.Ports)
	}
}

func TestRunSpecFailFastWhenLiveHostRequiredWithoutReceipt(t *testing.T) {
	work := t.TempDir()
	snapDir := filepath.Join(work, "no-receipt-snapshot")
	if err := os.MkdirAll(filepath.Join(snapDir, "state"), 0o755); err != nil {
		t.Fatal(err)
	}

	specPath := filepath.Join(work, "needs-http.journey.yaml")
	specYAML := `schema: kb.journey-spec/v1
name: needs-live-host
scenarios:
  - id: hit-http
    name: Requires live gateway
    cases:
      - S-201.1
    steps:
      - id: get-me
        name: GET /auth/me
        http:
          method: GET
          url: /auth/me
        expect:
          status: 200
`
	if err := os.WriteFile(specPath, []byte(specYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--spec", specPath,
		"--provision-from", snapDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected fail-fast error when spec requires live host and snapshot has no receipt, got ok: %s", stdout.String())
	}
	combined := stdout.String() + stderr.String()
	if !bytes.Contains([]byte(combined), []byte("requires a live host")) {
		t.Errorf("expected clear live-host fail-fast message, got: %s", combined)
	}
}
