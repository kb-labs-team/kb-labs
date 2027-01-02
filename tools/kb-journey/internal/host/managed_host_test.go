package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/kb-labs/kb-journey/internal/diag"
)

// TestManagedHostHelperProcess acts as a real lightweight HTTP host subprocess
// for ManagedHost integration tests (invoked via os.Args[0] re-exec).
func TestManagedHostHelperProcess(t *testing.T) {
	mode := os.Getenv("KB_JOURNEY_HOST_HELPER")
	if mode == "" {
		return
	}

	switch mode {
	case "child":
		signal.Ignore(syscall.SIGTERM)
		for {
			time.Sleep(100 * time.Millisecond)
		}

	case "healthy", "stubborn-child", "never-healthy":
		port := os.Getenv("KB_HOST_PORT")
		if port == "" {
			fmt.Fprintln(os.Stderr, "missing KB_HOST_PORT")
			os.Exit(2)
		}
		if mode == "stubborn-child" {
			child := exec.Command(os.Args[0], "-test.run=TestManagedHostHelperProcess")
			child.Env = append(os.Environ(), "KB_JOURNEY_HOST_HELPER=child")
			if err := child.Start(); err != nil {
				fmt.Fprintf(os.Stderr, "start grandchild failed: %v\n", err)
				os.Exit(3)
			}
			if pidFile := os.Getenv("CHILD_PID_FILE"); pidFile != "" {
				_ = os.WriteFile(pidFile, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
			}
		}

		var hits atomic.Int32
		mux := http.NewServeMux()
		mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
			if mode == "never-healthy" {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("not ready"))
				return
			}
			if mode == "healthy" && hits.Add(1) < 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("warming up"))
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		})

		srv := &http.Server{
			Addr:    "127.0.0.1:" + port,
			Handler: mux,
		}
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
		go func() {
			<-sigCh
			fmt.Println("helper received SIGTERM")
			ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			_ = srv.Shutdown(ctx)
			os.Exit(0)
		}()

		fmt.Printf("helper listening on 127.0.0.1:%s mode=%s\n", port, mode)
		if tok := os.Getenv("KB_API_TOKEN"); tok != "" {
			fmt.Printf("boot auth token=%s\n", tok)
		}
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
			os.Exit(4)
		}
		os.Exit(0)

	case "boot-fail":
		fmt.Println("helper starting boot-fail")
		if tok := os.Getenv("KB_API_TOKEN"); tok != "" {
			fmt.Fprintf(os.Stderr, "fatal startup error --token %s\n", tok)
		} else {
			fmt.Fprintln(os.Stderr, "fatal startup error")
		}
		os.Exit(17)

	default:
		fmt.Fprintf(os.Stderr, "unknown helper mode %q\n", mode)
		os.Exit(5)
	}
}

func TestAllocatePortsDistinctAndValid(t *testing.T) {
	if _, err := AllocatePorts(-1); err == nil {
		t.Fatalf("expected error for negative port count")
	}
	empty, err := AllocatePorts(0)
	if err != nil || len(empty) != 0 {
		t.Fatalf("expected empty slice for 0 ports, got %v err=%v", empty, err)
	}
	ports, err := AllocatePorts(6)
	if err != nil {
		t.Fatalf("AllocatePorts(6): %v", err)
	}
	if len(ports) != 6 {
		t.Fatalf("expected 6 ports, got %d", len(ports))
	}
	seen := make(map[int]bool, len(ports))
	for _, p := range ports {
		if p <= 0 || p > 65535 {
			t.Fatalf("invalid port %d", p)
		}
		if seen[p] {
			t.Fatalf("duplicate port allocated: %d in %v", p, ports)
		}
		seen[p] = true
	}
}

func TestManagedHostCoWCloneIsolation(t *testing.T) {
	src := t.TempDir()
	mustWrite := func(rel, content string) {
		p := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("state/config.json", `{"origin":"snapshot"}`)
	mustWrite("installer/host/host.pid", "99999\n")
	mustWrite("installer/host/old.log", "stale log\n")

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() {
		_ = mh.Close(context.Background())
	}()

	if runtime.GOOS == "darwin" && mh.ProvisionMode != ProvisionModeCoW {
		t.Errorf("expected APFS CoW mode on darwin, got %q", mh.ProvisionMode)
	}
	if len(mh.Ports) != 2 || mh.Ports[0] == mh.Ports[1] {
		t.Fatalf("expected 2 distinct ports, got %v", mh.Ports)
	}
	if mh.BaseURL != fmt.Sprintf("http://127.0.0.1:%d", mh.Ports[0]) {
		t.Errorf("unexpected BaseURL: %q", mh.BaseURL)
	}
	if mh.GatewayURL != mh.BaseURL {
		t.Errorf("expected GatewayURL %q to match BaseURL %q", mh.GatewayURL, mh.BaseURL)
	}
	if mh.KBHome == "" || mh.KBBin == "" {
		t.Errorf("expected KBHome and KBBin populated, got KBHome=%q KBBin=%q", mh.KBHome, mh.KBBin)
	}

	// Volatile files must be stripped from clone while remaining in source.
	if _, err := os.Stat(filepath.Join(mh.PlatformRoot, "installer/host/host.pid")); !os.IsNotExist(err) {
		t.Errorf("expected host.pid stripped from clone")
	}
	if _, err := os.Stat(filepath.Join(src, "installer/host/host.pid")); err != nil {
		t.Errorf("expected host.pid untouched in source snapshot: %v", err)
	}

	// Mutating the clone must never mutate the source snapshot.
	clonedCfg := filepath.Join(mh.PlatformRoot, "state/config.json")
	if err := os.WriteFile(clonedCfg, []byte(`{"origin":"mutated"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	origData, err := os.ReadFile(filepath.Join(src, "state/config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(origData) != `{"origin":"snapshot"}` {
		t.Fatalf("source snapshot mutated: %s", string(origData))
	}

	workDir := mh.WorkDir
	if err := mh.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(workDir); !os.IsNotExist(err) {
		t.Errorf("expected auto-created WorkDir %q cleaned up after Close", workDir)
	}
}

func TestRebindClonedReceiptHealthURL(t *testing.T) {
	root := t.TempDir()
	receiptPath := filepath.Join(root, ".kb", "v2", "receipt.json")
	if err := os.MkdirAll(filepath.Dir(receiptPath), 0o750); err != nil {
		t.Fatal(err)
	}
	orig := `{
  "schema": "kb.install-receipt/v2",
  "id": "rcpt-1",
  "installationId": "inst-1",
  "plan": {
    "planHash": "hash-keep",
    "host": {
      "command": "kb-host",
      "healthUrl": "http://127.0.0.1:4000/health"
    },
    "artifacts": [{"id": "@kb-labs/core", "sha256": "deadbeef"}]
  }
}`
	if err := os.WriteFile(receiptPath, []byte(orig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedReceiptHealthURL(root, "http://127.0.0.1:51234/"); err != nil {
		t.Fatalf("rebindClonedReceiptHealthURL: %v", err)
	}
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	plan := doc["plan"].(map[string]any)
	hostCfg := plan["host"].(map[string]any)
	if got := hostCfg["healthUrl"]; got != "http://127.0.0.1:51234/health" {
		t.Fatalf("healthUrl = %v, want http://127.0.0.1:51234/health", got)
	}
	if plan["planHash"] != "hash-keep" || doc["installationId"] != "inst-1" {
		t.Fatalf("unexpected mutation of receipt identity fields: %+v", doc)
	}
}

func TestManagedHostLifecycleHealthAndRedactedDossier(t *testing.T) {
	dossierDir := filepath.Join(t.TempDir(), "dossier")
	secretToken := "super-secret-token-value-123456"
	secretPass := "my-secret-password-987654"
	secretURL := "https://admin:url-secret-pw@example.internal/api"

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		Command:            os.Args[0],
		Args:               []string{"-test.run=TestManagedHostHelperProcess"},
		DossierDir:         dossierDir,
		WriteDossierOnStop: true,
		PollInterval:       20 * time.Millisecond,
		ReadyTimeout:       5 * time.Second,
		StopGrace:          500 * time.Millisecond,
		Env: map[string]string{
			"KB_JOURNEY_HOST_HELPER": "healthy",
			"KB_API_TOKEN":           secretToken,
			"DB_PASSWORD":            secretPass,
			"SERVICE_URL":            secretURL,
			"SAFE_LABEL":             "journey-host-test",
		},
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	if err := mh.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if mh.PID() <= 0 || mh.PGID() <= 0 {
		t.Fatalf("expected valid PID/PGID, got pid=%d pgid=%d", mh.PID(), mh.PGID())
	}

	resp, err := http.Get(mh.HealthURL)
	if err != nil {
		t.Fatalf("GET %s: %v", mh.HealthURL, err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected HTTP 200 from health endpoint, got %d", resp.StatusCode)
	}

	pgid := mh.PGID()
	if err := mh.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if processGroupAlive(pgid) {
		t.Fatalf("expected process group %d terminated cleanly", pgid)
	}

	// Verify dossier contents and secret redaction.
	logBytes, err := os.ReadFile(filepath.Join(dossierDir, "host.log"))
	if err != nil {
		t.Fatalf("read dossier host.log: %v", err)
	}
	if !strings.Contains(string(logBytes), "helper listening") {
		t.Errorf("expected startup output in host.log, got: %s", string(logBytes))
	}
	if strings.Contains(string(logBytes), secretToken) {
		t.Errorf("host.log leaked secret token: %s", string(logBytes))
	}

	portsBytes, err := os.ReadFile(filepath.Join(dossierDir, "ports.json"))
	if err != nil {
		t.Fatalf("read dossier ports.json: %v", err)
	}
	var pr PortsRecord
	if err := json.Unmarshal(portsBytes, &pr); err != nil {
		t.Fatalf("decode ports.json: %v", err)
	}
	if pr.HostPort != mh.Ports[0] || pr.GatewayPort != mh.Ports[1] || pr.BaseURL != mh.BaseURL {
		t.Fatalf("unexpected ports.json: %+v", pr)
	}

	envBytes, err := os.ReadFile(filepath.Join(dossierDir, "env-redacted.json"))
	if err != nil {
		t.Fatalf("read dossier env-redacted.json: %v", err)
	}
	var redacted map[string]string
	if err := json.Unmarshal(envBytes, &redacted); err != nil {
		t.Fatalf("decode env-redacted.json: %v", err)
	}
	if redacted["KB_API_TOKEN"] != diag.Redacted {
		t.Errorf("expected KB_API_TOKEN redacted, got %q", redacted["KB_API_TOKEN"])
	}
	if redacted["DB_PASSWORD"] != diag.Redacted {
		t.Errorf("expected DB_PASSWORD redacted, got %q", redacted["DB_PASSWORD"])
	}
	if strings.Contains(redacted["SERVICE_URL"], "url-secret-pw") {
		t.Errorf("SERVICE_URL leaked credentials: %q", redacted["SERVICE_URL"])
	}
	if redacted["SAFE_LABEL"] != "journey-host-test" {
		t.Errorf("expected SAFE_LABEL preserved, got %q", redacted["SAFE_LABEL"])
	}
}

func TestManagedHostTeardownKillsStubbornGrandchild(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix PGID signal escalation test")
	}
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		Command:      os.Args[0],
		Args:         []string{"-test.run=TestManagedHostHelperProcess"},
		PollInterval: 20 * time.Millisecond,
		ReadyTimeout: 5 * time.Second,
		StopGrace:    200 * time.Millisecond,
		Env: map[string]string{
			"KB_JOURNEY_HOST_HELPER": "stubborn-child",
			"CHILD_PID_FILE":         pidFile,
		},
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	if err := mh.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	var childPID int
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		raw, readErr := os.ReadFile(pidFile)
		if readErr == nil {
			if p, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && p > 0 {
				childPID = p
				break
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	if childPID <= 0 {
		t.Fatalf("grandchild PID file was not populated")
	}
	if err := syscall.Kill(childPID, 0); err != nil {
		t.Fatalf("expected grandchild pid=%d alive before Stop: %v", childPID, err)
	}

	pgid := mh.PGID()
	if err := mh.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if processGroupAlive(pgid) {
		t.Fatalf("process group %d still alive after Stop (SIGTERM->SIGKILL escalation failed)", pgid)
	}

	reapDeadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(reapDeadline) {
		if err := syscall.Kill(childPID, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("stubborn grandchild pid=%d leaked after PGID teardown", childPID)
}

func TestManagedHostBootFailureCapturesDossier(t *testing.T) {
	t.Run("early exit", func(t *testing.T) {
		dossierDir := filepath.Join(t.TempDir(), "boot-fail-dossier")
		secretToken := "boot-fail-secret-token-999999"
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			Command:      os.Args[0],
			Args:         []string{"-test.run=TestManagedHostHelperProcess"},
			DossierDir:   dossierDir,
			PollInterval: 20 * time.Millisecond,
			ReadyTimeout: 5 * time.Second,
			Env: map[string]string{
				"KB_JOURNEY_HOST_HELPER": "boot-fail",
				"KB_API_TOKEN":           secretToken,
			},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		startErr := mh.Start(context.Background())
		if startErr == nil {
			t.Fatalf("expected Start to fail on early exit")
		}
		if strings.Contains(startErr.Error(), secretToken) {
			t.Errorf("Start error leaked secret token: %v", startErr)
		}
		for _, name := range []string{"host.log", "ports.json", "env-redacted.json"} {
			if _, statErr := os.Stat(filepath.Join(dossierDir, name)); statErr != nil {
				t.Errorf("expected dossier file %s: %v", name, statErr)
			}
		}
		logRaw, _ := os.ReadFile(filepath.Join(dossierDir, "host.log"))
		if strings.Contains(string(logRaw), secretToken) {
			t.Errorf("dossier host.log leaked secret token: %s", string(logRaw))
		}
		if !strings.Contains(string(logRaw), "fatal startup error") {
			t.Errorf("dossier host.log missing startup error: %s", string(logRaw))
		}
	})

	t.Run("readiness timeout", func(t *testing.T) {
		dossierDir := filepath.Join(t.TempDir(), "timeout-dossier")
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			Command:      os.Args[0],
			Args:         []string{"-test.run=TestManagedHostHelperProcess"},
			DossierDir:   dossierDir,
			PollInterval: 15 * time.Millisecond,
			ReadyTimeout: 120 * time.Millisecond,
			StopGrace:    200 * time.Millisecond,
			Env: map[string]string{
				"KB_JOURNEY_HOST_HELPER": "never-healthy",
			},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		if err := mh.Start(context.Background()); err == nil {
			t.Fatalf("expected Start to fail on readiness timeout")
		}
		if processGroupAlive(mh.PGID()) {
			t.Fatalf("expected process group %d torn down after readiness timeout", mh.PGID())
		}
		for _, name := range []string{"host.log", "ports.json", "env-redacted.json"} {
			if _, statErr := os.Stat(filepath.Join(dossierDir, name)); statErr != nil {
				t.Errorf("expected dossier file %s: %v", name, statErr)
			}
		}
	})
}

func TestBuildManagedEnvMapPreservesPlaywrightAndNodePath(t *testing.T) {
	t.Run("non-empty values preserved", func(t *testing.T) {
		t.Setenv("PLAYWRIGHT_BROWSERS_PATH", "/tmp/pw-browsers")
		t.Setenv("NODE_PATH", "/tmp/node-modules")
		env := buildManagedEnvMap("/install", "/platform", "/kb-home", "/xdg", []int{4001, 4002}, "http://127.0.0.1:4001", "http://127.0.0.1:4002", nil, nil)
		if env["PLAYWRIGHT_BROWSERS_PATH"] != "/tmp/pw-browsers" {
			t.Errorf("expected PLAYWRIGHT_BROWSERS_PATH preserved, got %q", env["PLAYWRIGHT_BROWSERS_PATH"])
		}
		if env["NODE_PATH"] != "/tmp/node-modules" {
			t.Errorf("expected NODE_PATH preserved, got %q", env["NODE_PATH"])
		}
	})

	t.Run("empty values omitted", func(t *testing.T) {
		t.Setenv("PLAYWRIGHT_BROWSERS_PATH", "")
		t.Setenv("NODE_PATH", "   ")
		env := buildManagedEnvMap("/install", "/platform", "/kb-home", "/xdg", []int{4001, 4002}, "http://127.0.0.1:4001", "http://127.0.0.1:4002", nil, nil)
		if _, ok := env["PLAYWRIGHT_BROWSERS_PATH"]; ok {
			t.Errorf("expected empty PLAYWRIGHT_BROWSERS_PATH omitted, got %q", env["PLAYWRIGHT_BROWSERS_PATH"])
		}
		if _, ok := env["NODE_PATH"]; ok {
			t.Errorf("expected whitespace NODE_PATH omitted, got %q", env["NODE_PATH"])
		}
	})
}

func TestBuildManagedEnvMapSetsGatewayHostAndPort(t *testing.T) {
	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		Ports: []int{4101, 4102},
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	env := mh.EnvMap()
	if env["GATEWAY_PORT"] != "4101" {
		t.Errorf("expected GATEWAY_PORT=4101, got %q", env["GATEWAY_PORT"])
	}
	if env["GATEWAY_HOST"] != "127.0.0.1" {
		t.Errorf("expected GATEWAY_HOST=127.0.0.1, got %q", env["GATEWAY_HOST"])
	}
	if env["KB_HOST_PORT"] != "4101" || env["PORT"] != "4101" {
		t.Errorf("expected KB_HOST_PORT=PORT=4101, got KB_HOST_PORT=%q PORT=%q", env["KB_HOST_PORT"], env["PORT"])
	}
	if env["KB_GATEWAY_PORT"] != "4101" {
		t.Errorf("expected KB_GATEWAY_PORT=4101, got %q", env["KB_GATEWAY_PORT"])
	}
	if env["GATEWAY_URL"] != env["KB_GATEWAY_URL"] || env["GATEWAY_URL"] != "http://127.0.0.1:4101" {
		t.Errorf("expected GATEWAY_URL=KB_GATEWAY_URL=http://127.0.0.1:4101, got GATEWAY_URL=%q KB_GATEWAY_URL=%q", env["GATEWAY_URL"], env["KB_GATEWAY_URL"])
	}
	if _, ok := env["STUDIO_URL"]; ok {
		t.Errorf("expected STUDIO_URL omitted when Studio is not configured, got %q", env["STUDIO_URL"])
	}
}

func TestBuildManagedEnvMapExportsGatewayAndStudioURLs(t *testing.T) {
	t.Run("third port exports STUDIO_URL and KB_STUDIO_PORT", func(t *testing.T) {
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			Ports: []int{4201, 4202, 4203},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		env := mh.EnvMap()
		if env["GATEWAY_URL"] != "http://127.0.0.1:4201" || env["KB_GATEWAY_URL"] != "http://127.0.0.1:4201" {
			t.Errorf("unexpected gateway URLs: GATEWAY_URL=%q KB_GATEWAY_URL=%q", env["GATEWAY_URL"], env["KB_GATEWAY_URL"])
		}
		if env["STUDIO_URL"] != "http://127.0.0.1:4203" || env["KB_STUDIO_PORT"] != "4203" {
			t.Errorf("unexpected studio env: STUDIO_URL=%q KB_STUDIO_PORT=%q", env["STUDIO_URL"], env["KB_STUDIO_PORT"])
		}
	})

	t.Run("overlay STUDIO_PORT and KB_GATEWAY_URL derive URLs", func(t *testing.T) {
		env := buildManagedEnvMap(
			"/install", "/platform", "/kb-home", "/xdg",
			[]int{4301, 4302}, "http://127.0.0.1:4301", "http://127.0.0.1:4302",
			nil,
			map[string]string{
				"KB_GATEWAY_URL": "http://127.0.0.1:4999",
				"STUDIO_PORT":    "3099",
			},
		)
		if env["GATEWAY_URL"] != "http://127.0.0.1:4999" {
			t.Errorf("expected GATEWAY_URL synced from overlay KB_GATEWAY_URL, got %q", env["GATEWAY_URL"])
		}
		if env["STUDIO_URL"] != "http://127.0.0.1:3099" {
			t.Errorf("expected STUDIO_URL derived from STUDIO_PORT, got %q", env["STUDIO_URL"])
		}
	})

	t.Run("process KB_STUDIO_URL preserved into STUDIO_URL", func(t *testing.T) {
		t.Setenv("STUDIO_URL", "")
		t.Setenv("KB_STUDIO_URL", "http://127.0.0.1:3105")
		t.Setenv("STUDIO_PORT", "")
		t.Setenv("KB_STUDIO_PORT", "")
		env := buildManagedEnvMap(
			"/install", "/platform", "/kb-home", "/xdg",
			[]int{4401, 4402}, "http://127.0.0.1:4401", "http://127.0.0.1:4402",
			nil, nil,
		)
		if env["STUDIO_URL"] != "http://127.0.0.1:3105" {
			t.Errorf("expected STUDIO_URL derived from KB_STUDIO_URL, got %q", env["STUDIO_URL"])
		}
	})
}

func TestManagedHostVersionedLayoutPlatformRootAndGatewayRebind(t *testing.T) {
	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "1.0.0")
	stateDir := filepath.Join(src, "state")
	if err := os.MkdirAll(filepath.Join(versionDir, ".kb"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o750); err != nil {
		t.Fatal(err)
	}
	origCfg := `{
  "platform": {
    "deployment": { "topology": "local" },
    "adapterOptions": {
      "serviceTransport": {
        "services": {
          "gateway": { "url": "http://127.0.0.1:4000" }
        }
      }
    }
  },
  "gateway": { "port": 4000, "access": { "mode": "local" } }
}
`
	srcCfgPath := filepath.Join(stateDir, "kb.config.json")
	if err := os.WriteFile(srcCfgPath, []byte(origCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "..", "state", "kb.config.json"), filepath.Join(versionDir, ".kb", "kb.config.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "1.0.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	env := mh.EnvMap()
	wantActiveRoot := filepath.Join(mh.PlatformRoot, "current")
	if resolved, err := filepath.EvalSymlinks(filepath.Dir(wantActiveRoot)); err == nil {
		wantActiveRoot = filepath.Join(resolved, "current")
	}
	if env["KB_PLATFORM_ROOT"] != wantActiveRoot {
		t.Errorf("KB_PLATFORM_ROOT = %q, want %q", env["KB_PLATFORM_ROOT"], wantActiveRoot)
	}
	if env["KB_GATEWAY_URL"] != mh.BaseURL {
		t.Errorf("KB_GATEWAY_URL = %q, want %q", env["KB_GATEWAY_URL"], mh.BaseURL)
	}
	if env["GATEWAY_URL"] != mh.BaseURL {
		t.Errorf("GATEWAY_URL = %q, want %q", env["GATEWAY_URL"], mh.BaseURL)
	}

	clonedRaw, err := os.ReadFile(filepath.Join(mh.PlatformRoot, "state", "kb.config.json"))
	if err != nil {
		t.Fatalf("read cloned config: %v", err)
	}
	var cloned struct {
		Platform struct {
			Deployment struct {
				Topology string `json:"topology"`
			} `json:"deployment"`
			AdapterOptions struct {
				ServiceTransport struct {
					Services struct {
						Gateway struct {
							URL string `json:"url"`
						} `json:"gateway"`
					} `json:"services"`
				} `json:"serviceTransport"`
			} `json:"adapterOptions"`
		} `json:"platform"`
		Gateway struct {
			Port int `json:"port"`
		} `json:"gateway"`
	}
	if err := json.Unmarshal(clonedRaw, &cloned); err != nil {
		t.Fatalf("decode cloned config: %v", err)
	}
	if cloned.Platform.Deployment.Topology != "local" {
		t.Errorf("cloned topology = %q, want local", cloned.Platform.Deployment.Topology)
	}
	if cloned.Platform.AdapterOptions.ServiceTransport.Services.Gateway.URL != mh.BaseURL {
		t.Errorf("cloned gateway url = %q, want %q", cloned.Platform.AdapterOptions.ServiceTransport.Services.Gateway.URL, mh.BaseURL)
	}
	if cloned.Gateway.Port != mh.Ports[0] {
		t.Errorf("cloned gateway port = %d, want %d", cloned.Gateway.Port, mh.Ports[0])
	}

	// Source snapshot must remain unchanged.
	srcAfter, err := os.ReadFile(srcCfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(srcAfter), `"http://127.0.0.1:4000"`) {
		t.Fatalf("source snapshot config was mutated: %s", string(srcAfter))
	}
}

func TestManagedHostRebindsGeneratedRuntimeConfig(t *testing.T) {
	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "1.0.0")
	genPath := filepath.Join(versionDir, contracts.GeneratedRuntimeConfigPath())
	if err := os.MkdirAll(filepath.Dir(genPath), 0o750); err != nil {
		t.Fatal(err)
	}
	origGen := `{
  "platform": {
    "deployment": { "topology": "local" },
    "adapterOptions": {
      "serviceTransport": {
        "services": {
          "gateway": { "url": "http://127.0.0.1:4000" }
        }
      }
    }
  },
  "gateway": { "port": 4000, "url": "http://127.0.0.1:4000", "access": { "mode": "local" } }
}
`
	if err := os.WriteFile(genPath, []byte(origGen), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(src, "state"), 0o750); err != nil {
		t.Fatal(err)
	}
	// Commented user .jsonc must be skipped safely without failing provisioning.
	jsoncPath := filepath.Join(src, "state", "kb.config.jsonc")
	if err := os.WriteFile(jsoncPath, []byte("// user comment\n{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "1.0.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	clonedRaw, err := os.ReadFile(filepath.Join(mh.PlatformRoot, "current", contracts.GeneratedRuntimeConfigPath()))
	if err != nil {
		t.Fatalf("read cloned generated config: %v", err)
	}
	var cloned struct {
		Platform struct {
			Deployment struct {
				Topology string `json:"topology"`
			} `json:"deployment"`
			AdapterOptions struct {
				ServiceTransport struct {
					Services struct {
						Gateway struct {
							URL string `json:"url"`
						} `json:"gateway"`
					} `json:"services"`
				} `json:"serviceTransport"`
			} `json:"adapterOptions"`
		} `json:"platform"`
		Gateway struct {
			Port int    `json:"port"`
			URL  string `json:"url"`
		} `json:"gateway"`
	}
	if err := json.Unmarshal(clonedRaw, &cloned); err != nil {
		t.Fatalf("decode cloned generated config: %v", err)
	}
	if cloned.Platform.Deployment.Topology != "local" {
		t.Errorf("cloned topology = %q, want local", cloned.Platform.Deployment.Topology)
	}
	if cloned.Platform.AdapterOptions.ServiceTransport.Services.Gateway.URL != mh.BaseURL {
		t.Errorf("cloned serviceTransport gateway url = %q, want %q", cloned.Platform.AdapterOptions.ServiceTransport.Services.Gateway.URL, mh.BaseURL)
	}
	if cloned.Gateway.Port != mh.Ports[0] {
		t.Errorf("cloned gateway port = %d, want %d", cloned.Gateway.Port, mh.Ports[0])
	}
	if cloned.Gateway.URL != mh.BaseURL {
		t.Errorf("cloned gateway url = %q, want %q", cloned.Gateway.URL, mh.BaseURL)
	}

	// Source snapshot generated runtime config must remain untouched.
	srcAfter, err := os.ReadFile(genPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(srcAfter), `"http://127.0.0.1:4000"`) {
		t.Fatalf("source snapshot generated config was mutated: %s", string(srcAfter))
	}
}

func TestManagedHostRebindsLoopbackMarketplaceSources(t *testing.T) {
	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "1.0.0")
	genPath := filepath.Join(versionDir, contracts.GeneratedRuntimeConfigPath())
	if err := os.MkdirAll(filepath.Dir(genPath), 0o750); err != nil {
		t.Fatal(err)
	}
	origGen := `{
  "marketplace": {
    "sources": [
      { "kind": "npm", "url": "http://127.0.0.1:38888" },
      { "kind": "registry", "url": "http://localhost:39999/" },
      { "kind": "npm", "url": "https://registry.npmjs.org" },
      { "kind": "npm", "url": "http://verdaccio:4873" }
    ]
  }
}
`
	if err := os.WriteFile(genPath, []byte(origGen), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(src, "state"), 0o750); err != nil {
		t.Fatal(err)
	}
	stateCfg := filepath.Join(src, "state", "kb.config.json")
	if err := os.WriteFile(stateCfg, []byte(origGen), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "1.0.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}

	targetRegistry := "http://127.0.0.1:42979"
	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
		Env: map[string]string{
			"KB_TEST_REGISTRY_URL": targetRegistry,
		},
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	if got := mh.EnvMap()["KB_TEST_REGISTRY_URL"]; got != targetRegistry {
		t.Fatalf("EnvMap KB_TEST_REGISTRY_URL = %q, want %q", got, targetRegistry)
	}

	for _, rel := range []string{
		filepath.Join("current", contracts.GeneratedRuntimeConfigPath()),
		filepath.Join("state", "kb.config.json"),
	} {
		raw, err := os.ReadFile(filepath.Join(mh.PlatformRoot, rel))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		var doc struct {
			Marketplace struct {
				Sources []struct {
					Kind string `json:"kind"`
					URL  string `json:"url"`
				} `json:"sources"`
			} `json:"marketplace"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("decode %s: %v", rel, err)
		}
		got := []string{
			doc.Marketplace.Sources[0].URL,
			doc.Marketplace.Sources[1].URL,
			doc.Marketplace.Sources[2].URL,
			doc.Marketplace.Sources[3].URL,
		}
		want := []string{
			targetRegistry,
			targetRegistry,
			"https://registry.npmjs.org",
			"http://verdaccio:4873",
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("%s source[%d].url = %q, want %q", rel, i, got[i], want[i])
			}
		}
	}

	srcAfter, err := os.ReadFile(genPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(srcAfter), `"http://127.0.0.1:38888"`) {
		t.Fatalf("source snapshot marketplace.sources was mutated: %s", string(srcAfter))
	}
}

func TestManagedHostDropsDefaultProdRegistryOnlyForCandidateLoopbackSnapshots(t *testing.T) {
	writeSnapshot := func(t *testing.T, origGen string, withMarker bool) string {
		t.Helper()
		src := t.TempDir()
		versionDir := filepath.Join(src, "versions", "1.0.0")
		genPath := filepath.Join(versionDir, contracts.GeneratedRuntimeConfigPath())
		if err := os.MkdirAll(filepath.Dir(genPath), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(genPath, []byte(origGen), 0o600); err != nil {
			t.Fatal(err)
		}
		if withMarker {
			stateDir := filepath.Join(src, "state")
			if err := os.MkdirAll(stateDir, 0o750); err != nil {
				t.Fatal(err)
			}
			marker := `{"schema":"` + CandidateSnapshotMarkerSchema + `","npmCandidateOnly":true}` + "\n"
			if err := os.WriteFile(filepath.Join(stateDir, CandidateSnapshotMarkerFile), []byte(marker), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(filepath.Join("versions", "1.0.0"), filepath.Join(src, "current")); err != nil {
			t.Fatal(err)
		}
		return src
	}
	readSources := func(t *testing.T, platformRoot string) []struct {
		Kind string `json:"kind"`
		URL  string `json:"url"`
	} {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(platformRoot, "current", contracts.GeneratedRuntimeConfigPath()))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Marketplace struct {
				Sources []struct {
					Kind string `json:"kind"`
					URL  string `json:"url"`
				} `json:"sources"`
			} `json:"marketplace"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		return doc.Marketplace.Sources
	}

	const canonicalPair = `{
  "marketplace": {
    "sources": [
      { "kind": "registry", "url": "https://api.kblabs.ru/api/v1/registry", "signingPublicKey": "ed25519:prod" },
      { "kind": "npm", "url": "http://127.0.0.1:38888" }
    ]
  }
}
`

	t.Run("drops canonical api.kblabs.ru registry for marked candidate snapshot when opted in", func(t *testing.T) {
		src := writeSnapshot(t, canonicalPair, true)
		targetRegistry := "http://127.0.0.1:42979"
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir:           src,
			AllowCandidateNpmOnly: true,
			Env:                   map[string]string{"KB_TEST_REGISTRY_URL": targetRegistry},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		got := readSources(t, mh.PlatformRoot)
		if len(got) != 1 || got[0].Kind != "npm" || got[0].URL != targetRegistry {
			t.Fatalf("cloned marketplace.sources = %+v, want single npm source %q", got, targetRegistry)
		}

		srcAfter, err := os.ReadFile(filepath.Join(src, "versions", "1.0.0", contracts.GeneratedRuntimeConfigPath()))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(srcAfter), `"https://api.kblabs.ru/api/v1/registry"`) {
			t.Fatalf("source snapshot marketplace.sources was mutated: %s", string(srcAfter))
		}
	})

	t.Run("preserves canonical registry on marked candidate snapshot for registry-dependent journeys", func(t *testing.T) {
		src := writeSnapshot(t, canonicalPair, true)
		targetRegistry := "http://127.0.0.1:42979"
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir:           src,
			AllowCandidateNpmOnly: false,
			Env:                   map[string]string{"KB_TEST_REGISTRY_URL": targetRegistry},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		got := readSources(t, mh.PlatformRoot)
		if len(got) != 2 || got[0].Kind != "registry" || got[0].URL != "https://api.kblabs.ru/api/v1/registry" || got[1].URL != targetRegistry {
			t.Fatalf("cloned marketplace.sources = %+v, want registry preserved and npm rebound to %q", got, targetRegistry)
		}
	})

	t.Run("preserves canonical registry on unmarked non-candidate snapshot even when opted in", func(t *testing.T) {
		src := writeSnapshot(t, canonicalPair, false)
		targetRegistry := "http://127.0.0.1:42979"
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir:           src,
			AllowCandidateNpmOnly: true,
			Env:                   map[string]string{"KB_TEST_REGISTRY_URL": targetRegistry},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		got := readSources(t, mh.PlatformRoot)
		if len(got) != 2 || got[0].Kind != "registry" || got[0].URL != "https://api.kblabs.ru/api/v1/registry" || got[1].URL != targetRegistry {
			t.Fatalf("cloned marketplace.sources = %+v, want registry preserved on unmarked snapshot", got)
		}
	})

	t.Run("preserves custom endpoint on api.kblabs.ru hostname", func(t *testing.T) {
		customCfg := `{
  "marketplace": {
    "sources": [
      { "kind": "registry", "url": "https://api.kblabs.ru:8443/private/registry", "signingPublicKey": "ed25519:private" },
      { "kind": "npm", "url": "http://127.0.0.1:38888" }
    ]
  }
}
`
		src := writeSnapshot(t, customCfg, true)
		targetRegistry := "http://127.0.0.1:42979"
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir:           src,
			AllowCandidateNpmOnly: true,
			Env:                   map[string]string{"KB_TEST_REGISTRY_URL": targetRegistry},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		got := readSources(t, mh.PlatformRoot)
		if len(got) != 2 || got[0].URL != "https://api.kblabs.ru:8443/private/registry" || got[1].URL != targetRegistry {
			t.Fatalf("cloned marketplace.sources = %+v, want custom api.kblabs.ru endpoint preserved", got)
		}
	})

	t.Run("preserves default api.kblabs.ru registry when no loopback npm source exists", func(t *testing.T) {
		origGen := `{
  "marketplace": {
    "sources": [
      { "kind": "registry", "url": "https://api.kblabs.ru/api/v1/registry", "signingPublicKey": "ed25519:prod" },
      { "kind": "npm", "url": "https://registry.npmjs.org" }
    ]
  }
}
`
		src := writeSnapshot(t, origGen, true)
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir:           src,
			AllowCandidateNpmOnly: true,
			Env:                   map[string]string{"KB_TEST_REGISTRY_URL": "http://127.0.0.1:42979"},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		got := readSources(t, mh.PlatformRoot)
		if len(got) != 2 ||
			got[0].URL != "https://api.kblabs.ru/api/v1/registry" ||
			got[1].URL != "https://registry.npmjs.org" {
			t.Fatalf("cloned marketplace.sources = %+v, want untouched production defaults", got)
		}
	})

	t.Run("isDefaultProductionRegistryURL matches only canonical endpoint", func(t *testing.T) {
		cases := []struct {
			raw  string
			want bool
		}{
			{"https://api.kblabs.ru/api/v1/registry", true},
			{"https://api.kblabs.ru/api/v1/registry/", true},
			{"https://api.kblabs.ru:443/api/v1/registry", true},
			{"https://API.KBLABS.RU/api/v1/registry/", true},
			{"https://api.kblabs.ru:8443/private/registry", false},
			{"https://api.kblabs.ru:8443/api/v1/registry", false},
			{"https://api.kblabs.ru/private/registry", false},
			{"http://api.kblabs.ru/api/v1/registry", false},
			{"https://api.kblabs.ru/api/v1/registry?env=staging", false},
			{"https://registry.example.test/api/v1/registry", false},
		}
		for _, tc := range cases {
			if got := isDefaultProductionRegistryURL(tc.raw); got != tc.want {
				t.Errorf("isDefaultProductionRegistryURL(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		}
	})
}

func TestManagedHostReceiptIdentityRebindAndEphemeralSecrets(t *testing.T) {
	isHex64 := func(s string) bool {
		if len(s) != 64 {
			return false
		}
		for _, r := range s {
			if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
				return false
			}
		}
		return true
	}

	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "1.0.0")
	receiptDir := filepath.Join(versionDir, ".kb", "v2")
	if err := os.MkdirAll(receiptDir, 0o750); err != nil {
		t.Fatal(err)
	}
	origReceipt := `{
  "installationId": "inst-test-123",
  "verification": {
    "hostHealthUrl": "http://127.0.0.1:4000/health"
  }
}
`
	srcReceiptPath := filepath.Join(receiptDir, "receipt.json")
	if err := os.WriteFile(srcReceiptPath, []byte(origReceipt), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "1.0.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}

	t.Run("snapshot clone injects KB_INSTALLATION_ID, rebinds receipt healthUrl, generates ephemeral secrets", func(t *testing.T) {
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir: src,
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		env := mh.EnvMap()
		if env["KB_INSTALLATION_ID"] != "inst-test-123" {
			t.Errorf("KB_INSTALLATION_ID = %q, want inst-test-123", env["KB_INSTALLATION_ID"])
		}
		if !isHex64(env["GATEWAY_JWT_SECRET"]) {
			t.Errorf("expected 64-hex GATEWAY_JWT_SECRET, got len=%d", len(env["GATEWAY_JWT_SECRET"]))
		}
		if !isHex64(env["GATEWAY_INTERNAL_SECRET"]) {
			t.Errorf("expected 64-hex GATEWAY_INTERNAL_SECRET, got len=%d", len(env["GATEWAY_INTERNAL_SECRET"]))
		}
		if env["GATEWAY_JWT_SECRET"] == env["GATEWAY_INTERNAL_SECRET"] {
			t.Errorf("expected distinct JWT and internal secrets")
		}

		// Verify dossier redacts the generated gateway secrets.
		redacted := RedactEnv(env)
		if redacted["GATEWAY_JWT_SECRET"] != diag.Redacted {
			t.Errorf("expected GATEWAY_JWT_SECRET redacted, got %q", redacted["GATEWAY_JWT_SECRET"])
		}
		if redacted["GATEWAY_INTERNAL_SECRET"] != diag.Redacted {
			t.Errorf("expected GATEWAY_INTERNAL_SECRET redacted, got %q", redacted["GATEWAY_INTERNAL_SECRET"])
		}

		clonedRaw, err := os.ReadFile(filepath.Join(mh.PlatformRoot, "current", ".kb", "v2", "receipt.json"))
		if err != nil {
			t.Fatalf("read cloned receipt: %v", err)
		}
		var cloned struct {
			InstallationID string `json:"installationId"`
			Verification   struct {
				HostHealthURL string `json:"hostHealthUrl"`
			} `json:"verification"`
		}
		if err := json.Unmarshal(clonedRaw, &cloned); err != nil {
			t.Fatalf("decode cloned receipt: %v", err)
		}
		wantHealth := mh.BaseURL + "/health"
		if cloned.InstallationID != "inst-test-123" {
			t.Errorf("cloned installationId = %q, want inst-test-123", cloned.InstallationID)
		}
		if cloned.Verification.HostHealthURL != wantHealth {
			t.Errorf("cloned hostHealthUrl = %q, want %q", cloned.Verification.HostHealthURL, wantHealth)
		}

		// Source snapshot receipt must remain untouched.
		srcAfter, err := os.ReadFile(srcReceiptPath)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(srcAfter), `"http://127.0.0.1:4000/health"`) {
			t.Fatalf("source snapshot receipt was mutated: %s", string(srcAfter))
		}
	})

	t.Run("caller env overrides take precedence", func(t *testing.T) {
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
			SnapshotDir: src,
			Env: map[string]string{
				"KB_INSTALLATION_ID":      "override-id",
				"GATEWAY_JWT_SECRET":      "override-jwt",
				"GATEWAY_INTERNAL_SECRET": "override-internal",
			},
		})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		env := mh.EnvMap()
		if env["KB_INSTALLATION_ID"] != "override-id" ||
			env["GATEWAY_JWT_SECRET"] != "override-jwt" ||
			env["GATEWAY_INTERNAL_SECRET"] != "override-internal" {
			t.Errorf("expected explicit caller overrides preserved, got id=%q", env["KB_INSTALLATION_ID"])
		}
	})

	t.Run("non-snapshot host without receipt succeeds", func(t *testing.T) {
		mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{})
		if err != nil {
			t.Fatalf("ProvisionManagedHost: %v", err)
		}
		defer func() { _ = mh.Close(context.Background()) }()

		env := mh.EnvMap()
		if env["KB_INSTALLATION_ID"] != "" {
			t.Errorf("expected empty KB_INSTALLATION_ID without receipt, got %q", env["KB_INSTALLATION_ID"])
		}
		if !isHex64(env["GATEWAY_JWT_SECRET"]) || !isHex64(env["GATEWAY_INTERNAL_SECRET"]) {
			t.Errorf("expected generated 64-hex gateway secrets on non-snapshot host")
		}
	})
}

func TestRewriteHealthURL(t *testing.T) {
	tests := []struct {
		name string
		base string
		spec string
		want string
	}{
		{
			name: "preserves path and query on ephemeral port",
			base: "http://127.0.0.1:49152",
			spec: "http://127.0.0.1:5050/ready?deep=1&mode=strict",
			want: "http://127.0.0.1:49152/ready?deep=1&mode=strict",
		},
		{
			name: "preserves /health path",
			base: "http://127.0.0.1:49153",
			spec: "http://localhost:4000/health",
			want: "http://127.0.0.1:49153/health",
		},
		{
			name: "defaults empty path to /health",
			base: "http://127.0.0.1:49154",
			spec: "http://127.0.0.1:5050",
			want: "http://127.0.0.1:49154/health",
		},
		{
			name: "invalid base falls back to spec URL",
			base: "://bad",
			spec: "http://127.0.0.1:5050/ready",
			want: "http://127.0.0.1:5050/ready",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := rewriteHealthURL(tc.base, tc.spec); got != tc.want {
				t.Errorf("rewriteHealthURL(%q, %q) = %q, want %q", tc.base, tc.spec, got, tc.want)
			}
		})
	}
}

func TestManagedHostRebindsClonedKBShim(t *testing.T) {
	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "2.122.0")
	shimPath := filepath.Join(versionDir, ".kb", "v2", "bin", "kb")
	if err := os.MkdirAll(filepath.Dir(shimPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "2.122.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}
	staleShim := "#!/bin/sh\n# kb-create managed shim\nif [ -z \"${KB_HOME:-}\" ]; then KB_HOME='/stale/build/home'; export KB_HOME; fi\nif [ -z \"${KB_PLATFORM_ROOT:-}\" ]; then KB_PLATFORM_ROOT='/stale/build/current'; export KB_PLATFORM_ROOT; fi\nexec node '/stale/build/current/node_modules/@kb-labs/cli-bin/dist/bin.js' \"$@\"\n"
	if err := os.WriteFile(shimPath, []byte(staleShim), 0o750); err != nil {
		t.Fatal(err)
	}

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
		PortCount:   2,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	clonedShimPath := filepath.Join(mh.PlatformRoot, "versions", "2.122.0", ".kb", "v2", "bin", "kb")
	clonedShim, err := os.ReadFile(clonedShimPath)
	if err != nil {
		t.Fatalf("read cloned shim: %v", err)
	}
	if strings.Contains(string(clonedShim), "/stale/build/") {
		t.Fatalf("cloned shim still references stale build root:\n%s", string(clonedShim))
	}
	if !strings.Contains(string(clonedShim), mh.PlatformRoot) {
		t.Fatalf("cloned shim missing cloned platformRoot %q:\n%s", mh.PlatformRoot, string(clonedShim))
	}

	srcShimAfter, err := os.ReadFile(shimPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(srcShimAfter) != staleShim {
		t.Fatalf("source snapshot shim was mutated:\n%s", string(srcShimAfter))
	}
}

func TestManagedHostRebindsClonedWorkspaceOverrides(t *testing.T) {
	shaA := strings.Repeat("a", 64)
	shaB := strings.Repeat("b", 64)
	src := t.TempDir()
	versionDir := filepath.Join(src, "versions", "2.122.0")
	pkgDir := filepath.Join(versionDir, ".kb", "v2", "cache", "packages")
	mpPkgDir := filepath.Join(versionDir, ".kb", "v2", "cache", "marketplace", "packages")
	if err := os.MkdirAll(pkgDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(mpPkgDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, shaA+".tgz"), []byte("archive-a"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mpPkgDir, shaB+".tgz"), []byte("archive-b"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("versions", "2.122.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}
	origWorkspace := strings.Join([]string{
		"packages:",
		"  - .",
		"overrides:",
		"  '@kb-labs/core': file:/old/runner/.kb/v2/cache/packages/" + shaA + ".tgz",
		"  '@kb-labs/plugin-a': file:/old/runner/.kb/v2/cache/marketplace/packages/" + shaB + ".tgz",
		"  local-unsealed: file:/custom/local/pkg.tgz",
		"  pinned-semver: 1.2.3",
		"",
	}, "\n")
	wsPath := filepath.Join(versionDir, "pnpm-workspace.yaml")
	if err := os.WriteFile(wsPath, []byte(origWorkspace), 0o644); err != nil {
		t.Fatal(err)
	}

	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: src,
		PortCount:   2,
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	clonedActive := filepath.Join(mh.PlatformRoot, "versions", "2.122.0")
	realCache, err := filepath.EvalSymlinks(filepath.Join(clonedActive, ".kb", "v2", "cache"))
	if err != nil {
		t.Fatalf("EvalSymlinks cache: %v", err)
	}
	rawCloned, err := os.ReadFile(filepath.Join(clonedActive, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatalf("read cloned pnpm-workspace.yaml: %v", err)
	}
	clonedStr := string(rawCloned)
	wantA := "file:" + filepath.ToSlash(filepath.Join(realCache, "packages", shaA+".tgz"))
	wantB := "file:" + filepath.ToSlash(filepath.Join(realCache, "marketplace", "packages", shaB+".tgz"))
	if !strings.Contains(clonedStr, wantA) {
		t.Fatalf("expected rebound core override %q in:\n%s", wantA, clonedStr)
	}
	if !strings.Contains(clonedStr, wantB) {
		t.Fatalf("expected rebound marketplace override %q in:\n%s", wantB, clonedStr)
	}
	if !strings.Contains(clonedStr, "file:/custom/local/pkg.tgz") {
		t.Fatalf("non-sealed override should be untouched:\n%s", clonedStr)
	}
	if !strings.Contains(clonedStr, "1.2.3") {
		t.Fatalf("semver override should be untouched:\n%s", clonedStr)
	}
	if strings.Contains(clonedStr, "/old/runner/") {
		t.Fatalf("stale runner path leaked into cloned pnpm-workspace.yaml:\n%s", clonedStr)
	}
	srcAfter, err := os.ReadFile(wsPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(srcAfter) != origWorkspace {
		t.Fatalf("source snapshot pnpm-workspace.yaml was mutated:\n%s", string(srcAfter))
	}

	// Missing archive in cache must fail closed.
	missingDir := t.TempDir()
	missingCache := filepath.Join(missingDir, ".kb", "v2", "cache", "packages")
	if err := os.MkdirAll(missingCache, 0o750); err != nil {
		t.Fatal(err)
	}
	missingWS := "overrides:\n  '@kb-labs/missing': file:/old/runner/.kb/v2/cache/packages/" + strings.Repeat("c", 64) + ".tgz\n"
	if err := os.WriteFile(filepath.Join(missingDir, "pnpm-workspace.yaml"), []byte(missingWS), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(missingDir, missingDir); err == nil {
		t.Fatal("expected error when sealed override archive is missing from cloned cache")
	}

	// Relative .kb/v2/cache and external state/cache paths must also rebind cleanly.
	relRoot := t.TempDir()
	relActive := filepath.Join(relRoot, "versions", "2.122.0")
	relCoreCache := filepath.Join(relActive, ".kb", "v2", "cache", "packages")
	extStateCache := filepath.Join(relRoot, "state", "cache", "marketplace", "packages")
	if err := os.MkdirAll(relCoreCache, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(extStateCache, 0o750); err != nil {
		t.Fatal(err)
	}
	shaRel := strings.Repeat("d", 64)
	shaExt := strings.Repeat("e", 64)
	if err := os.WriteFile(filepath.Join(relCoreCache, shaRel+".tgz"), []byte("rel"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extStateCache, shaExt+".tgz"), []byte("ext"), 0o644); err != nil {
		t.Fatal(err)
	}
	relWS := strings.Join([]string{
		"overrides:",
		"  '@kb-labs/rel-core': file:.kb/v2/cache/packages/" + shaRel + ".tgz",
		"  '@kb-labs/ext-mkt': file:../../state/cache/marketplace/packages/" + shaExt + ".tgz",
		"  '@kb-labs/local': file:../local/pkg.tgz",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(relActive, "pnpm-workspace.yaml"), []byte(relWS), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(relRoot, relActive); err != nil {
		t.Fatalf("rebindClonedWorkspaceOverrides relative/state: %v", err)
	}
	realRelCore, _ := filepath.EvalSymlinks(filepath.Join(relActive, ".kb", "v2", "cache"))
	realExtState, _ := filepath.EvalSymlinks(filepath.Join(relRoot, "state", "cache"))
	gotRelRaw, err := os.ReadFile(filepath.Join(relActive, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	gotRel := string(gotRelRaw)
	wantRel := "file:" + filepath.ToSlash(filepath.Join(realRelCore, "packages", shaRel+".tgz"))
	wantExt := "file:" + filepath.ToSlash(filepath.Join(realExtState, "marketplace", "packages", shaExt+".tgz"))
	if !strings.Contains(gotRel, wantRel) {
		t.Fatalf("expected rebound relative override %q in:\n%s", wantRel, gotRel)
	}
	if !strings.Contains(gotRel, wantExt) {
		t.Fatalf("expected rebound external state override %q in:\n%s", wantExt, gotRel)
	}
	if !strings.Contains(gotRel, "file:../local/pkg.tgz") {
		t.Fatalf("non-sealed relative override should remain untouched:\n%s", gotRel)
	}

	// Missing external state/cache archive must fail closed.
	missingStateWS := "overrides:\n  '@kb-labs/missing-state': file:/old/state/cache/packages/" + strings.Repeat("f", 64) + ".tgz\n"
	if err := os.WriteFile(filepath.Join(relActive, "pnpm-workspace.yaml"), []byte(missingStateWS), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(relRoot, relActive); err == nil {
		t.Fatal("expected error when external state/cache override archive is missing")
	}
}

func TestManagedHostRebindsClonedInstallLayout(t *testing.T) {
	src := t.TempDir()
	verDir := filepath.Join(src, "versions", "2.124.0")
	if err := os.MkdirAll(verDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("/stale/build/installed", "versions", "2.124.0"), filepath.Join(src, "current")); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.ForPlatformPath(src)
	if err != nil {
		t.Fatalf("ForPlatformPath: %v", err)
	}
	metaPath := filepath.Join(layout.InstallerStateDir(), "layout.json")
	if err := os.MkdirAll(filepath.Dir(metaPath), 0o750); err != nil {
		t.Fatal(err)
	}
	metaRaw := `{"schema":"kb.install-layout/v1","installationId":"inst-1","initialTarget":"/stale/build/installed","lastHealthyRoot":"/stale/build/installed/versions/2.124.0","recoveryRoot":"/stale/build/installed/versions/2.124.0"}`
	if err := os.WriteFile(metaPath, []byte(metaRaw), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := rebindClonedInstallLayout(src, verDir); err != nil {
		t.Fatalf("rebindClonedInstallLayout: %v", err)
	}

	linkTarget, err := os.Readlink(filepath.Join(src, "current"))
	if err != nil {
		t.Fatalf("Readlink: %v", err)
	}
	if linkTarget != filepath.Join("versions", "2.124.0") {
		t.Fatalf("expected relative current symlink, got %q", linkTarget)
	}
	updatedRaw, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatalf("read layout.json: %v", err)
	}
	updated := string(updatedRaw)
	if strings.Contains(updated, "/stale/build/installed") {
		t.Fatalf("stale build path remained in layout.json:\n%s", updated)
	}
	if !strings.Contains(updated, verDir) {
		t.Fatalf("expected rebound version root %q in layout.json:\n%s", verDir, updated)
	}
}

func TestManagedHostRebindsAllWorkspaceFilesAndNpmrc(t *testing.T) {
	snap := t.TempDir()
	active := filepath.Join(snap, "versions", "2.130.0")
	coreCache := filepath.Join(active, ".kb", "v2", "cache", "packages")
	mktCache := filepath.Join(active, ".kb", "v2", "cache", "marketplace", "packages")
	extStateCache := filepath.Join(snap, "state", "cache", "packages")
	for _, dir := range []string{coreCache, mktCache, extStateCache, filepath.Join(active, ".kb", "v2")} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join("versions", "2.130.0"), filepath.Join(snap, "current")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(active, ".kb", "v2", "receipt.json"), []byte(`{
		"schema":"kb.install-receipt/v2",
		"installationId":"inst-rebind-4files",
		"plan":{"host":{"healthUrl":"http://127.0.0.1:4999/health"},"request":{"gatewayUrl":"http://127.0.0.1:4999"}}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	shaCore := strings.Repeat("1", 64)
	shaMkt := strings.Repeat("2", 64)
	shaExt := strings.Repeat("3", 64)
	if err := os.WriteFile(filepath.Join(coreCache, shaCore+".tgz"), []byte("core"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mktCache, shaMkt+".tgz"), []byte("mkt"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(extStateCache, shaExt+".tgz"), []byte("ext"), 0o644); err != nil {
		t.Fatal(err)
	}

	wsOrig := strings.Join([]string{
		"overrides:",
		"  '@kb-labs/core': file:/old/runner/.kb/v2/cache/packages/" + shaCore + ".tgz",
		"  '@kb-labs/custom': file:/custom/local/pkg.tgz",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(active, "pnpm-workspace.yaml"), []byte(wsOrig), 0o644); err != nil {
		t.Fatal(err)
	}

	pkgOrig := `{
  "name": "kb-platform-runtime",
  "dependencies": {
    "@kb-labs/core": "file:/old/runner/.kb/v2/cache/packages/` + shaCore + `.tgz",
    "@vendor/keep": ">=1.0.0 <2.0.0",
    "@vendor/local": "file:/custom/local/helper.tgz"
  },
  "kbCreatePlatformRuntimeProviders": {
    "@kb-labs/mkt-provider": "file:/old/runner/.kb/v2/cache/marketplace/packages/` + shaMkt + `.tgz",
    "@kb-labs/state-provider": "file:../../state/cache/packages/` + shaExt + `.tgz",
    "@vendor/unchanged": "2.0.0"
  }
}
`
	if err := os.WriteFile(filepath.Join(active, "package.json"), []byte(pkgOrig), 0o644); err != nil {
		t.Fatal(err)
	}

	lockOrig := strings.Join([]string{
		"lockfileVersion: '9.0'",
		"overrides:",
		"  '@kb-labs/core': file:/old/runner/.kb/v2/cache/packages/" + shaCore + ".tgz",
		"  '@vendor/keep': 1.2.3",
		"importers:",
		"  .:",
		"    dependencies:",
		"      '@kb-labs/mkt-provider':",
		"        specifier: file:/old/runner/.kb/v2/cache/marketplace/packages/" + shaMkt + ".tgz",
		"        version: file:/old/runner/.kb/v2/cache/marketplace/packages/" + shaMkt + ".tgz(peer@1.0.0)",
		"      '@vendor/local':",
		"        specifier: file:/custom/local/helper.tgz",
		"        version: file:/custom/local/helper.tgz",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(active, "pnpm-lock.yaml"), []byte(lockOrig), 0o644); err != nil {
		t.Fatal(err)
	}

	npmrcOrig := strings.Join([]string{
		"# comment preserved",
		"registry=http://127.0.0.1:4873",
		"@kb-labs:registry=http://localhost:4873/",
		"@other:registry=https://other.example.test",
		"shamefully-hoist=true",
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(active, ".npmrc"), []byte(npmrcOrig), 0o600); err != nil {
		t.Fatal(err)
	}

	newRegURL := "http://127.0.0.1:59123"
	mh, err := ProvisionManagedHost(context.Background(), ManagedHostConfig{
		SnapshotDir: snap,
		Env: map[string]string{
			"KB_TEST_REGISTRY_URL": newRegURL,
		},
	})
	if err != nil {
		t.Fatalf("ProvisionManagedHost: %v", err)
	}
	defer func() { _ = mh.Close(context.Background()) }()

	clonedActive := filepath.Join(mh.PlatformRoot, "versions", "2.130.0")
	realCoreCache, err := filepath.EvalSymlinks(filepath.Join(clonedActive, ".kb", "v2", "cache"))
	if err != nil {
		t.Fatal(err)
	}
	realStateCache, err := filepath.EvalSymlinks(filepath.Join(mh.PlatformRoot, "state", "cache"))
	if err != nil {
		t.Fatal(err)
	}
	wantCore := "file:" + filepath.ToSlash(filepath.Join(realCoreCache, "packages", shaCore+".tgz"))
	wantMkt := "file:" + filepath.ToSlash(filepath.Join(realCoreCache, "marketplace", "packages", shaMkt+".tgz"))
	wantExt := "file:" + filepath.ToSlash(filepath.Join(realStateCache, "packages", shaExt+".tgz"))

	// 1. pnpm-workspace.yaml
	gotWS, err := os.ReadFile(filepath.Join(clonedActive, "pnpm-workspace.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(gotWS), wantCore) || !strings.Contains(string(gotWS), "file:/custom/local/pkg.tgz") || strings.Contains(string(gotWS), "/old/runner/") {
		t.Fatalf("unexpected cloned pnpm-workspace.yaml:\n%s", gotWS)
	}

	// 2. package.json
	gotPkgRaw, err := os.ReadFile(filepath.Join(clonedActive, "package.json"))
	if err != nil {
		t.Fatal(err)
	}
	gotPkgStr := string(gotPkgRaw)
	if strings.Contains(gotPkgStr, "/old/runner/") || strings.Contains(gotPkgStr, `\u003e`) {
		t.Fatalf("stale path or escaped HTML in cloned package.json:\n%s", gotPkgStr)
	}
	var gotPkg struct {
		Dependencies map[string]string `json:"dependencies"`
		Providers    map[string]string `json:"kbCreatePlatformRuntimeProviders"`
	}
	if err := json.Unmarshal(gotPkgRaw, &gotPkg); err != nil {
		t.Fatalf("unmarshal cloned package.json: %v", err)
	}
	if gotPkg.Dependencies["@kb-labs/core"] != wantCore {
		t.Fatalf("dependencies[@kb-labs/core]=%q want %q", gotPkg.Dependencies["@kb-labs/core"], wantCore)
	}
	if gotPkg.Dependencies["@vendor/keep"] != ">=1.0.0 <2.0.0" || gotPkg.Dependencies["@vendor/local"] != "file:/custom/local/helper.tgz" {
		t.Fatalf("unrelated dependencies altered: %#v", gotPkg.Dependencies)
	}
	if gotPkg.Providers["@kb-labs/mkt-provider"] != wantMkt {
		t.Fatalf("providers[@kb-labs/mkt-provider]=%q want %q", gotPkg.Providers["@kb-labs/mkt-provider"], wantMkt)
	}
	if gotPkg.Providers["@kb-labs/state-provider"] != wantExt {
		t.Fatalf("providers[@kb-labs/state-provider]=%q want %q", gotPkg.Providers["@kb-labs/state-provider"], wantExt)
	}
	if gotPkg.Providers["@vendor/unchanged"] != "2.0.0" {
		t.Fatalf("unrelated provider altered: %#v", gotPkg.Providers)
	}

	// 3. pnpm-lock.yaml
	gotLock, err := os.ReadFile(filepath.Join(clonedActive, "pnpm-lock.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	gotLockStr := string(gotLock)
	if strings.Contains(gotLockStr, "/old/runner/") {
		t.Fatalf("stale path leaked into cloned pnpm-lock.yaml:\n%s", gotLockStr)
	}
	if !strings.Contains(gotLockStr, wantCore) || !strings.Contains(gotLockStr, wantMkt+"(peer@1.0.0)") {
		t.Fatalf("expected rebound lockfile entries in:\n%s", gotLockStr)
	}
	if !strings.Contains(gotLockStr, "file:/custom/local/helper.tgz") || !strings.Contains(gotLockStr, "'@vendor/keep': 1.2.3") {
		t.Fatalf("unrelated lockfile entries altered:\n%s", gotLockStr)
	}

	// 4. .npmrc
	gotNpmrc, err := os.ReadFile(filepath.Join(clonedActive, ".npmrc"))
	if err != nil {
		t.Fatal(err)
	}
	wantNpmrc := strings.Join([]string{
		"# comment preserved",
		"registry=" + newRegURL,
		"@kb-labs:registry=" + newRegURL,
		"@other:registry=https://other.example.test",
		"shamefully-hoist=true",
		"",
	}, "\n")
	if string(gotNpmrc) != wantNpmrc {
		t.Fatalf("cloned .npmrc =\n%q\nwant:\n%q", string(gotNpmrc), wantNpmrc)
	}

	// Non-loopback registry= in .npmrc must remain untouched.
	pubNpmrc := "registry=https://registry.npmjs.org/\n@kb-labs:registry=http://127.0.0.1:4873\n"
	if err := os.WriteFile(filepath.Join(clonedActive, ".npmrc"), []byte(pubNpmrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedNpmrc(clonedActive, newRegURL); err != nil {
		t.Fatalf("rebindClonedNpmrc public registry: %v", err)
	}
	gotPubNpmrc, err := os.ReadFile(filepath.Join(clonedActive, ".npmrc"))
	if err != nil {
		t.Fatal(err)
	}
	if wantPub := "registry=https://registry.npmjs.org/\n@kb-labs:registry=" + newRegURL + "\n"; string(gotPubNpmrc) != wantPub {
		t.Fatalf("public .npmrc = %q want %q", string(gotPubNpmrc), wantPub)
	}

	// Missing archive referenced in package.json or pnpm-lock.yaml must fail closed.
	missingPkg := filepath.Join(t.TempDir())
	if err := os.MkdirAll(filepath.Join(missingPkg, ".kb", "v2", "cache", "packages"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(missingPkg, "package.json"), []byte(`{"dependencies":{"@kb-labs/miss":"file:/old/.kb/v2/cache/packages/`+strings.Repeat("a", 64)+`.tgz"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(missingPkg, missingPkg); err == nil {
		t.Fatal("expected error for missing archive referenced in package.json")
	}

	missingLock := filepath.Join(t.TempDir())
	if err := os.MkdirAll(filepath.Join(missingLock, ".kb", "v2", "cache", "packages"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(missingLock, "pnpm-lock.yaml"), []byte("overrides:\n  '@kb-labs/miss': file:/old/.kb/v2/cache/packages/"+strings.Repeat("b", 64)+".tgz\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(missingLock, missingLock); err == nil {
		t.Fatal("expected error for missing archive referenced in pnpm-lock.yaml")
	}

	// Source snapshot must remain untouched.
	srcPkgAfter, _ := os.ReadFile(filepath.Join(active, "package.json"))
	if string(srcPkgAfter) != pkgOrig {
		t.Fatalf("source snapshot package.json was mutated")
	}
	srcLockAfter, _ := os.ReadFile(filepath.Join(active, "pnpm-lock.yaml"))
	if string(srcLockAfter) != lockOrig {
		t.Fatalf("source snapshot pnpm-lock.yaml was mutated")
	}
	srcNpmrcAfter, _ := os.ReadFile(filepath.Join(active, ".npmrc"))
	if string(srcNpmrcAfter) != npmrcOrig {
		t.Fatalf("source snapshot .npmrc was mutated")
	}
}

func TestManagedHostRebindsClonedNodeModulesYAML(t *testing.T) {
	snap := t.TempDir()
	active := filepath.Join(snap, "versions", "2.130.0")
	storeDir := filepath.Join(snap, "state", "package-manager", "pnpm-store")
	coreCache := filepath.Join(active, ".kb", "v2", "cache", "packages")
	nmDir := filepath.Join(active, "node_modules")
	for _, dir := range []string{storeDir, coreCache, nmDir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	shaCore := strings.Repeat("c", 64)
	if err := os.WriteFile(filepath.Join(coreCache, shaCore+".tgz"), []byte("core"), 0o644); err != nil {
		t.Fatal(err)
	}
	modulesOrig := strings.Join([]string{
		"storeDir: /old/runner/platform/state/package-manager/pnpm-store/v10",
		"included:",
		"  dependencies: true",
		"virtualStoreDir: .pnpm",
		"overrides:",
		"  '@kb-labs/core': file:/old/runner/.kb/v2/cache/packages/" + shaCore + ".tgz",
		"",
	}, "\n")
	modulesPath := filepath.Join(nmDir, ".modules.yaml")
	if err := os.WriteFile(modulesPath, []byte(modulesOrig), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(snap, active); err != nil {
		t.Fatalf("rebindClonedWorkspaceOverrides: %v", err)
	}
	got, err := os.ReadFile(modulesPath)
	if err != nil {
		t.Fatal(err)
	}
	realStore, err := filepath.EvalSymlinks(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	realCache, err := filepath.EvalSymlinks(coreCache)
	if err != nil {
		t.Fatal(err)
	}
	wantStoreLine := "storeDir: " + filepath.ToSlash(realStore) + "/v10"
	if !strings.Contains(string(got), wantStoreLine) {
		t.Fatalf("expected %q in .modules.yaml, got:\n%s", wantStoreLine, string(got))
	}
	wantCache := "file:" + filepath.ToSlash(filepath.Join(realCache, shaCore+".tgz"))
	if !strings.Contains(string(got), wantCache) {
		t.Fatalf("expected %q in .modules.yaml, got:\n%s", wantCache, string(got))
	}
}

func TestManagedHostRebindsClonedNodeModulesPnpmV11JSON(t *testing.T) {
	snap := t.TempDir()
	active := filepath.Join(snap, "versions", "2.130.0")
	storeDir := filepath.Join(snap, "state", "package-manager", "pnpm-store")
	coreCache := filepath.Join(active, ".kb", "v2", "cache", "packages")
	nmDir := filepath.Join(active, "node_modules")
	for _, dir := range []string{storeDir, coreCache, nmDir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	shaCore := strings.Repeat("d", 64)
	if err := os.WriteFile(filepath.Join(coreCache, shaCore+".tgz"), []byte("core"), 0o644); err != nil {
		t.Fatal(err)
	}
	modulesOrig := strings.Join([]string{
		"{",
		`  "storeDir": "/old/runner/platform/state/package-manager/pnpm-store/v11",`,
		`  "virtualStoreDir": ".pnpm",`,
		`  "overrides": {`,
		`    "@kb-labs/core": "file:/old/runner/.kb/v2/cache/packages/` + shaCore + `.tgz"`,
		`  }`,
		"}",
		"",
	}, "\n")
	modulesPath := filepath.Join(nmDir, ".modules.yaml")
	if err := os.WriteFile(modulesPath, []byte(modulesOrig), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := rebindClonedWorkspaceOverrides(snap, active); err != nil {
		t.Fatalf("rebindClonedWorkspaceOverrides: %v", err)
	}
	got, err := os.ReadFile(modulesPath)
	if err != nil {
		t.Fatal(err)
	}
	realStore, err := filepath.EvalSymlinks(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	realCache, err := filepath.EvalSymlinks(coreCache)
	if err != nil {
		t.Fatal(err)
	}
	wantStoreLine := `  "storeDir": "` + filepath.ToSlash(realStore) + `/v11",`
	if !strings.Contains(string(got), wantStoreLine) {
		t.Fatalf("expected %q in pnpm v11 .modules.yaml, got:\n%s", wantStoreLine, string(got))
	}
	wantCache := `"file:` + filepath.ToSlash(filepath.Join(realCache, shaCore+".tgz")) + `"`
	if !strings.Contains(string(got), wantCache) {
		t.Fatalf("expected %q in pnpm v11 .modules.yaml, got:\n%s", wantCache, string(got))
	}
	var parsed map[string]any
	if err := json.Unmarshal(got, &parsed); err != nil {
		t.Fatalf("rebound pnpm v11 .modules.yaml must remain valid JSON: %v\n%s", err, string(got))
	}
}

func TestBuildManagedEnvMapPrefersInstallBinBeforeCurrentBin(t *testing.T) {
	installRoot := t.TempDir()
	binDir := filepath.Join(installRoot, "bin")
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "kb-create"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := buildManagedEnvMap(installRoot, installRoot, filepath.Join(installRoot, "kb-home"), filepath.Join(installRoot, "xdg"), []int{4301, 4302}, "http://127.0.0.1:4301", "http://127.0.0.1:4302", nil, nil)
	parts := strings.Split(env["PATH"], string(os.PathListSeparator))
	wantFirst := filepath.Join(installRoot, "bin")
	wantSecond := filepath.Join(installRoot, "current", ".kb", "v2", "bin")
	if len(parts) < 2 || parts[0] != wantFirst || parts[1] != wantSecond {
		t.Fatalf("PATH order = %v, want [%q, %q, ...]", parts, wantFirst, wantSecond)
	}
}
