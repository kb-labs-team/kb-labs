package host

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/diag"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBuildIsolatedEnvAndExec(t *testing.T) {
	installRoot := t.TempDir()
	sess, err := NewSession(Config{
		InstallRoot: installRoot,
		ExtraPATH:   []string{"/custom/bin"},
		Env:         map[string]string{"FOO": "bar"},
	})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	env := sess.IsolatedEnv()
	envMap := make(map[string]string, len(env))
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			envMap[k] = v
		}
	}
	if envMap["KB_HOME"] == "" || envMap["XDG_DATA_HOME"] == "" {
		t.Fatalf("expected isolated KB_HOME and XDG_DATA_HOME, got %v", envMap)
	}
	if !strings.HasPrefix(envMap["PATH"], "/custom/bin:") {
		t.Errorf("expected ExtraPATH prepended, got PATH=%q", envMap["PATH"])
	}
	if envMap["FOO"] != "bar" {
		t.Errorf("expected custom env FOO=bar, got %q", envMap["FOO"])
	}

	res, err := sess.Exec(context.Background(), "S-016.1", "", "/bin/sh", "-c", "echo ok --token secret-123")
	if err != nil {
		t.Fatalf("Exec: %v", err)
	}
	if res.ExitCode != 0 || !strings.Contains(res.Stdout, "ok") {
		t.Fatalf("unexpected Exec result: %+v", res)
	}
	if strings.Contains(res.Record.Stdout, "secret-123") {
		t.Errorf("invocation record stdout leaked secret: %s", res.Record.Stdout)
	}
	if len(sess.Invocations()) != 1 {
		t.Errorf("expected 1 recorded invocation, got %d", len(sess.Invocations()))
	}
}

func TestWaitHealthy(t *testing.T) {
	var hits atomic.Int32
	client := &http.Client{
		Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
			status := http.StatusOK
			if hits.Add(1) < 3 {
				status = http.StatusServiceUnavailable
			}
			return &http.Response{
				StatusCode: status,
				Body:       io.NopCloser(strings.NewReader("")),
				Header:     make(http.Header),
			}, nil
		}),
	}
	if err := WaitHealthy(context.Background(), "http://127.0.0.1:4000/health", 2*time.Second, 10*time.Millisecond, client); err != nil {
		t.Fatalf("WaitHealthy should succeed on 3rd attempt: %v", err)
	}
	if hits.Load() != 3 {
		t.Errorf("expected 3 probes, got %d", hits.Load())
	}

	badClient := &http.Client{
		Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusInternalServerError,
				Body:       io.NopCloser(strings.NewReader("")),
				Header:     make(http.Header),
			}, nil
		}),
	}
	if err := WaitHealthy(context.Background(), "http://127.0.0.1:4000/health", 60*time.Millisecond, 10*time.Millisecond, badClient); err == nil {
		t.Fatalf("WaitHealthy should fail on persistent 500")
	}
}

func TestBuildIsolatedEnvPlatformRootAndPlaywright(t *testing.T) {
	t.Setenv("PLAYWRIGHT_BROWSERS_PATH", "/tmp/pw-isolated")
	t.Setenv("NODE_PATH", "/tmp/node-isolated")

	toMap := func(entries []string) map[string]string {
		m := make(map[string]string, len(entries))
		for _, e := range entries {
			if k, v, ok := strings.Cut(e, "="); ok {
				m[k] = v
			}
		}
		return m
	}

	env := toMap(BuildIsolatedEnv(Config{InstallRoot: "/srv/kb-platform"}))
	if env["KB_PLATFORM_ROOT"] != "/srv/kb-platform" {
		t.Errorf("expected KB_PLATFORM_ROOT=/srv/kb-platform, got %q", env["KB_PLATFORM_ROOT"])
	}
	if env["PLAYWRIGHT_BROWSERS_PATH"] != "/tmp/pw-isolated" {
		t.Errorf("expected PLAYWRIGHT_BROWSERS_PATH preserved, got %q", env["PLAYWRIGHT_BROWSERS_PATH"])
	}
	if env["NODE_PATH"] != "/tmp/node-isolated" {
		t.Errorf("expected NODE_PATH preserved, got %q", env["NODE_PATH"])
	}

	overridden := toMap(BuildIsolatedEnv(Config{
		InstallRoot: "/srv/kb-platform",
		Env:         map[string]string{"KB_PLATFORM_ROOT": "/override/root"},
	}))
	if overridden["KB_PLATFORM_ROOT"] != "/override/root" {
		t.Errorf("expected cfg.Env override to win, got %q", overridden["KB_PLATFORM_ROOT"])
	}
}

func TestExecWithOptionsEnvUnsetAndNoMutation(t *testing.T) {
	sess, err := NewSession(Config{
		InstallRoot: t.TempDir(),
		Env: map[string]string{
			"FOO":       "session-foo",
			"REMOVE_ME": "present",
			"KEEP_ME":   "kept",
		},
	})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}

	const stepSecret = "step-secret-token-xyz-999"
	res, err := sess.ExecWithOptions(context.Background(), ExecOptions{
		ClaimID: "S-198.5",
		Env: map[string]string{
			"FOO":            "step-foo",
			"STEP_ONLY":      "added",
			"STEP_API_TOKEN": stepSecret,
		},
		UnsetEnv: []string{"REMOVE_ME"},
	}, "/bin/sh", "-c", "printf 'FOO=%s|REMOVE=%s|KEEP=%s|STEP=%s|SEC=%s' \"$FOO\" \"${REMOVE_ME-UNSET}\" \"$KEEP_ME\" \"$STEP_ONLY\" \"$STEP_API_TOKEN\"")
	if err != nil {
		t.Fatalf("ExecWithOptions: %v", err)
	}
	wantPrefix := "FOO=step-foo|REMOVE=UNSET|KEEP=kept|STEP=added|SEC="
	if !strings.HasPrefix(res.Stdout, wantPrefix) {
		t.Fatalf("unexpected stdout %q, want prefix %q", res.Stdout, wantPrefix)
	}
	if strings.Contains(res.Record.Stdout, stepSecret) {
		t.Errorf("invocation record stdout leaked per-step secret: %s", res.Record.Stdout)
	}

	envMap := make(map[string]string)
	for _, entry := range sess.IsolatedEnv() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			envMap[k] = v
		}
	}
	if envMap["FOO"] != "session-foo" {
		t.Errorf("session env FOO was mutated: got %q", envMap["FOO"])
	}
	if envMap["REMOVE_ME"] != "present" {
		t.Errorf("session env REMOVE_ME was mutated: got %q", envMap["REMOVE_ME"])
	}
	if _, exists := envMap["STEP_ONLY"]; exists {
		t.Errorf("session env leaked STEP_ONLY")
	}
	if _, exists := envMap["STEP_API_TOKEN"]; exists {
		t.Errorf("session env leaked STEP_API_TOKEN")
	}
}

func TestExecWithOptionsAllowNonZero(t *testing.T) {
	sess, err := NewSession(Config{InstallRoot: t.TempDir()})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}

	// Default fails on non-zero exit while capturing ExitCode and output.
	resFail, err := sess.ExecWithOptions(context.Background(), ExecOptions{}, "/bin/sh", "-c", "echo out; echo err >&2; exit 7")
	if err == nil {
		t.Fatal("expected error for exit 7 without AllowNonZero")
	}
	if resFail.ExitCode != 7 || !strings.Contains(resFail.Stdout, "out") || !strings.Contains(resFail.Stderr, "err") {
		t.Fatalf("unexpected default non-zero result: %+v", resFail)
	}

	// AllowNonZero returns nil error with exact exit code and clean Record.Error.
	resOK, err := sess.ExecWithOptions(context.Background(), ExecOptions{AllowNonZero: true}, "/bin/sh", "-c", "echo out; echo err >&2; exit 7")
	if err != nil {
		t.Fatalf("expected nil error with AllowNonZero=true, got: %v", err)
	}
	if resOK.ExitCode != 7 || !strings.Contains(resOK.Stdout, "out") || !strings.Contains(resOK.Stderr, "err") {
		t.Fatalf("unexpected AllowNonZero result: %+v", resOK)
	}
	if resOK.Record.ExitCode != 7 || resOK.Record.Error != "" {
		t.Fatalf("unexpected AllowNonZero record: %+v", resOK.Record)
	}

	// Context cancellation/timeout still returns an error even when AllowNonZero is true.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := sess.ExecWithOptions(ctx, ExecOptions{AllowNonZero: true}, "/bin/sh", "-c", "sleep 2"); err == nil {
		t.Fatal("expected error when context times out even with AllowNonZero=true")
	}
}

func TestExecWithOptionsResolvesBareCommandFromIsolatedPATH(t *testing.T) {
	installRoot := t.TempDir()
	binDir := filepath.Join(installRoot, "current", ".kb", "v2", "bin")
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		t.Fatal(err)
	}
	const cmdName = "kb-isolated-test-bin"
	cmdPath := filepath.Join(binDir, cmdName)
	if err := os.WriteFile(cmdPath, []byte("#!/bin/sh\necho isolated-bin-ok\n"), 0o750); err != nil {
		t.Fatal(err)
	}

	// Ensure parent process PATH does not contain binDir.
	t.Setenv("PATH", "/usr/bin:/bin")

	sess, err := NewSession(Config{InstallRoot: installRoot})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	res, err := sess.ExecWithOptions(context.Background(), ExecOptions{ClaimID: "S-001.1"}, cmdName)
	if err != nil {
		t.Fatalf("ExecWithOptions failed to resolve bare command in isolated PATH: %v (stderr=%s)", err, res.Stderr)
	}
	if strings.TrimSpace(res.Stdout) != "isolated-bin-ok" {
		t.Fatalf("unexpected stdout: %q", res.Stdout)
	}
	if res.Record.Command != cmdName {
		t.Errorf("expected Record.Command=%q, got %q", cmdName, res.Record.Command)
	}
}

func TestSessionAssertHostLogClean(t *testing.T) {
	installRoot := t.TempDir()
	const envSecret = "session-secret-token-123456"
	sess, err := NewSession(Config{
		InstallRoot: installRoot,
		Env:         map[string]string{"KB_API_TOKEN": envSecret},
	})
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	logPath := sess.HostLogJSONLPath()
	if err := os.MkdirAll(filepath.Dir(logPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, []byte(`{"level":30,"msg":"host ready"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := sess.AssertHostLogClean(diag.HostLogCheckOptions{LocalMode: true}); err != nil {
		t.Fatalf("expected clean host log to pass, got: %v", err)
	}

	dirty := `{"level":50,"code":"KB_SILENT_FAILURE","msg":"boom with ` + envSecret + `"}` + "\n"
	if err := os.WriteFile(logPath, []byte(dirty), 0o600); err != nil {
		t.Fatal(err)
	}
	err = sess.AssertHostLogClean(diag.HostLogCheckOptions{LocalMode: true})
	if err == nil {
		t.Fatal("expected AssertHostLogClean to fail on level 50 entry")
	}
	if strings.Contains(err.Error(), envSecret) {
		t.Fatalf("session secret leaked in error: %s", err.Error())
	}
}
