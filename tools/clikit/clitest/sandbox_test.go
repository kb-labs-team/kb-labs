//go:build darwin || linux

package clitest

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestSandboxIsolationAndCanonicalRoot(t *testing.T) {
	sb, err := NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	resolved, err := filepath.EvalSymlinks(sb.Root())
	if err != nil {
		t.Fatal(err)
	}
	if sb.Root() != resolved {
		t.Fatalf("sandbox root %q is not canonical (EvalSymlinks=%q)", sb.Root(), resolved)
	}
	env := sb.Env()
	for _, key := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "KB_HOME", "TMPDIR", "PATH"} {
		if env[key] == "" {
			t.Fatalf("sandbox env missing %s", key)
		}
	}
	if !strings.HasPrefix(env["HOME"], sb.Root()) {
		t.Fatalf("HOME %q not under sandbox root %q", env["HOME"], sb.Root())
	}
}

func TestSandboxMissingToolAndFakeNodeVersion(t *testing.T) {
	// Put a real dummy tool alongside a sibling tool in a temp dir on PATH.
	dir := t.TempDir()
	dummy := filepath.Join(dir, "myfaketool")
	sibling := filepath.Join(dir, "mysibling")
	if err := os.WriteFile(dummy, []byte("#!/bin/sh\necho SHOULD-NOT-RUN\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, []byte("#!/bin/sh\necho SIBLING-OK\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(filepath.ListSeparator)+os.Getenv("PATH"))

	sb, err := NewSandbox("", MissingTool("myfaketool"), FakeNodeVersion("18.20.3"))
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Missing tool must fail resolution against sandbox PATH.
	if _, err := RunPipes(ctx, sb.Command("myfaketool"), nil, Options{}); err == nil {
		t.Fatal("expected MissingTool(myfaketool) to fail resolution")
	}

	// Sibling tool in the same directory must remain executable.
	sibOut, err := RunPipes(ctx, sb.Command("mysibling"), nil, Options{})
	if err != nil || sibOut.Exit.Code != 0 || strings.TrimSpace(sibOut.Stdout) != "SIBLING-OK" {
		t.Fatalf("sibling tool failed: out=%+v err=%v", sibOut, err)
	}

	// Fake node version must shadow real node.
	nodeOut, err := RunPipes(ctx, sb.Command("node", "-v"), nil, Options{})
	if err != nil || nodeOut.Exit.Code != 0 || strings.TrimSpace(nodeOut.Stdout) != "v18.20.3" {
		t.Fatalf("fake node failed: out=%+v err=%v", nodeOut, err)
	}
}

func TestSandboxReadOnlyHome(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("ReadOnlyHome chmod enforcement does not apply to root")
	}
	sb, err := NewSandbox("", ReadOnlyHome())
	if err != nil {
		t.Fatalf("NewSandbox(ReadOnlyHome): %v", err)
	}
	root := sb.Root()
	err = os.WriteFile(filepath.Join(sb.Home(), "should-fail"), []byte("nope"), 0o600)
	if err == nil {
		_ = sb.Close()
		t.Fatal("expected write to ReadOnlyHome to fail")
	}
	if err := sb.Close(); err != nil {
		t.Fatalf("Close with ReadOnlyHome failed: %v", err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("sandbox root %q still exists after Close: %v", root, err)
	}
}

func TestSandboxOccupiedPortProxyAndRegistry(t *testing.T) {
	proxyHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusProxyAuthRequired)
		_, _ = w.Write([]byte("auth-required"))
	})
	registryHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("registry-down"))
	})

	sb, err := NewSandbox("",
		OccupiedPort(),
		HTTPProxy(proxyHandler),
		FaultyRegistry(registryHandler),
	)
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	port := sb.OccupiedPort()
	if port <= 0 {
		t.Fatalf("OccupiedPort() = %d, want > 0", port)
	}
	if sb.Env()["KB_TEST_OCCUPIED_PORT"] != strconv.Itoa(port) {
		t.Fatalf("KB_TEST_OCCUPIED_PORT mismatch: %q vs %d", sb.Env()["KB_TEST_OCCUPIED_PORT"], port)
	}
	if ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port)); err == nil {
		_ = ln.Close()
		t.Fatalf("expected port %d to be occupied", port)
	}

	client := &http.Client{Timeout: 3 * time.Second}
	proxyResp, err := client.Get(sb.ProxyURL())
	if err != nil {
		t.Fatalf("GET proxy URL: %v", err)
	}
	_ = proxyResp.Body.Close()
	if proxyResp.StatusCode != http.StatusProxyAuthRequired {
		t.Fatalf("proxy status = %d, want 407", proxyResp.StatusCode)
	}
	if sb.Env()["HTTP_PROXY"] != sb.ProxyURL() || sb.Env()["HTTPS_PROXY"] != sb.ProxyURL() {
		t.Fatalf("proxy env vars not set: %+v", sb.Env())
	}

	regResp, err := client.Get(sb.RegistryURL())
	if err != nil {
		t.Fatalf("GET registry URL: %v", err)
	}
	_ = regResp.Body.Close()
	if regResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("registry status = %d, want 503", regResp.StatusCode)
	}
	if sb.Env()["npm_config_registry"] != sb.RegistryURL() {
		t.Fatalf("registry env var not set: %+v", sb.Env())
	}
}
