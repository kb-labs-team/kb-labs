package registryhub

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReserveFreePortsAreDistinct(t *testing.T) {
	ports, err := ReserveFreePorts(3)
	if err != nil {
		t.Fatalf("ReserveFreePorts: %v", err)
	}
	if len(ports) != 3 {
		t.Fatalf("expected 3 ports, got %d", len(ports))
	}
	seen := map[int]bool{}
	for _, p := range ports {
		if p <= 0 {
			t.Fatalf("expected positive port, got %d", p)
		}
		if seen[p] {
			t.Fatalf("duplicate port %d", p)
		}
		seen[p] = true
	}
}

func TestMaterializeConfigIsolatesOriginAndOmitsSecrets(t *testing.T) {
	root := t.TempDir()
	secret := "super-secret-internal-key-1234567890"
	inst, err := MaterializeConfig(root, Ports{Gateway: 41001, Registry: 41002, StateDaemon: 41003}, secret, true)
	if err != nil {
		t.Fatalf("MaterializeConfig: %v", err)
	}

	raw, err := os.ReadFile(inst.ConfigPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if strings.Contains(string(raw), secret) {
		t.Fatalf("hub-config.json leaked internal secret")
	}

	var parsed HubConfigFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal config: %v", err)
	}
	if !parsed.AllowPublicSignup {
		t.Fatalf("expected AllowPublicSignup=true")
	}
	if parsed.GatewayURL != "http://127.0.0.1:41001" || parsed.RegistryURL != "http://127.0.0.1:41002" {
		t.Fatalf("unexpected URLs: %+v", parsed)
	}
	if _, err := os.Stat(filepath.Join(inst.PublisherHome, ".kb")); err != nil {
		t.Fatalf("expected isolated publisher .kb dir: %v", err)
	}

	redacted := inst.Redact("leak=" + secret + " ok=true")
	if strings.Contains(redacted, secret) || !strings.Contains(redacted, redactedPlaceholder) {
		t.Fatalf("Redact failed: %q", redacted)
	}
}

func TestStartAndCloseRealChildProcessesWithRedactedDiagnostics(t *testing.T) {
	// Spawn lightweight real HTTP health servers via node (no mocks) to exercise
	// full port isolation, clikit/proc/child process-group spawn, readiness wait,
	// secret redaction in Diagnostics(), and graceful Close teardown.
	serverJS := filepath.Join(t.TempDir(), "health-server.mjs")
	src := `import http from 'node:http';
const port = Number(process.env.GATEWAY_PORT || process.env.KB_REGISTRY_PORT || process.env.KB_STATE_DAEMON_PORT);
if (!Number.isInteger(port) || port <= 0) {
  console.error('missing service-specific port env var');
  process.exit(2);
}
const secret = process.env.GATEWAY_INTERNAL_SECRET ?? '';
const token = process.env.EXTRA_API_TOKEN ?? '';
console.log('boot port=' + port + ' secret=' + secret + ' token=' + token + ' home=' + process.env.HOME);
const s = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'ok', port }));
});
s.listen(port, '127.0.0.1');
process.on('SIGTERM', () => s.close(() => process.exit(0)));
`
	if err := os.WriteFile(serverJS, []byte(src), 0o600); err != nil {
		t.Fatalf("write health-server.mjs: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	extraToken, err := GenerateSecret(16)
	if err != nil {
		t.Fatalf("GenerateSecret: %v", err)
	}
	inst, err := Start(ctx, Config{
		GatewayCmd:        []string{"node", serverJS},
		RegistryCmd:       []string{"node", serverJS},
		StateDaemonCmd:    []string{"node", serverJS},
		AllowPublicSignup: true,
		Env: map[string]string{
			"EXTRA_API_TOKEN": extraToken,
		},
		StartupTimeout: 10 * time.Second,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		if err := inst.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}
	}()

	for _, url := range []string{inst.GatewayURL + "/health", inst.RegistryURL + "/health", inst.StateDaemonURL + "/health"} {
		resp, err := http.Get(url)
		if err != nil {
			t.Fatalf("GET %s: %v", url, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatalf("GET %s returned %d", url, resp.StatusCode)
		}
	}

	diag := inst.Diagnostics()
	if strings.Contains(diag, inst.InternalSecret) {
		t.Fatalf("Diagnostics leaked InternalSecret:\n%s", diag)
	}
	if strings.Contains(diag, extraToken) {
		t.Fatalf("Diagnostics leaked EXTRA_API_TOKEN:\n%s", diag)
	}
	if !strings.Contains(diag, "home="+inst.PublisherHome) {
		t.Fatalf("expected isolated PublisherHome in env, got:\n%s", diag)
	}

	root := inst.RootDir
	if err := inst.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("expected owned temp root removed after Close, got err=%v", err)
	}
}
