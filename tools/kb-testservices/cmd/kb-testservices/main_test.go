package main

import (
	"bufio"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestLoadSpecsArrayAndObject(t *testing.T) {
	dir := t.TempDir()
	arrPath := filepath.Join(dir, "arr.json")
	objPath := filepath.Join(dir, "obj.json")
	_ = os.WriteFile(arrPath, []byte(`[{"kind":"llm","name":"a"}]`), 0o600)
	_ = os.WriteFile(objPath, []byte(`{"instances":[{"kind":"s3","name":"b"}]}`), 0o600)

	arr, err := loadSpecs(arrPath)
	if err != nil || len(arr) != 1 || arr[0].Kind != "llm" {
		t.Fatalf("array spec unexpected: err=%v specs=%+v", err, arr)
	}
	obj, err := loadSpecs(objPath)
	if err != nil || len(obj) != 1 || obj[0].Kind != "s3" {
		t.Fatalf("object spec unexpected: err=%v specs=%+v", err, obj)
	}
}

func TestBinaryServeReadinessRejectAndShutdown(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "kb-testservices")
	build := exec.Command("go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build failed: %v\n%s", err, string(out))
	}

	// Non-loopback listen must fail.
	bad := exec.Command(bin, "serve", "--listen", "0.0.0.0:9999")
	if err := bad.Run(); err == nil {
		t.Fatalf("expected non-loopback listen to fail")
	}

	specFile := filepath.Join(dir, "spec.json")
	_ = os.WriteFile(specFile, []byte(`{"instances":[{"kind":"llm","name":"l1"},{"kind":"github","name":"g1"}]}`), 0o600)

	cmd := exec.Command(bin, "serve", "--listen", "127.0.0.1:0", "--spec", specFile)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	reader := bufio.NewReader(stdout)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read readiness line: %v", err)
	}
	var ready readinessPayload
	if err := json.Unmarshal(line, &ready); err != nil {
		t.Fatalf("unmarshal readiness: %v line=%q", err, string(line))
	}
	if ready.Schema != "kb.test-services/v1" || ready.AdminToken == "" || ready.PID != cmd.Process.Pid || len(ready.Instances) != 2 {
		t.Fatalf("unexpected readiness payload: %+v", ready)
	}

	resp, err := http.Get(ready.ControlURL + "/health")
	if err != nil {
		t.Fatalf("health get: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 health, got %d", resp.StatusCode)
	}

	// Clean SIGTERM shutdown.
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("sigterm: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected clean exit, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for clean shutdown")
	}
}
