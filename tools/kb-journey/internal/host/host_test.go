package host

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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
