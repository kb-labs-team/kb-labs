// Package registryhub manages a disposable, isolated Hub B origin
// (Gateway + Marketplace Registry + State Daemon) for two-origin Journey tests.
//
// All child process groups are configured and torn down strictly through
// github.com/kb-labs/clikit/proc/child so orphan processes never linger and
// Platform A's HOME, ports, secrets, and state remain completely isolated.
package registryhub

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kb-labs/clikit/proc/child"
)

const (
	defaultStartupTimeout = 20 * time.Second
	defaultStopGrace      = 5 * time.Second
	redactedPlaceholder   = "[REDACTED]"
)

// Config controls provisioning of an isolated Hub B instance.
type Config struct {
	// RootDir overrides the temporary directory holding state, data, and publisher HOME.
	// When empty, Start creates a fresh os.MkdirTemp directory removed on Close.
	RootDir string
	// GatewayCmd, RegistryCmd, and StateDaemonCmd specify optional command + args
	// invocations for each real service binary (first element is executable path).
	// When empty, Start rejects with an explicit configuration error.
	GatewayCmd     []string
	RegistryCmd    []string
	StateDaemonCmd []string
	// AllowPublicSignup toggles GATEWAY_ALLOW_PUBLIC_SIGNUP on the Hub B gateway.
	AllowPublicSignup bool
	// Env provides extra environment variables appended after Hub B isolation vars.
	Env map[string]string
	// StartupTimeout bounds readiness polling across all started services.
	StartupTimeout time.Duration
	// HTTPClient overrides the readiness polling HTTP client.
	HTTPClient *http.Client
}

// Ports holds isolated loopback ports allocated for Hub B.
type Ports struct {
	Gateway     int `json:"gateway"`
	Registry    int `json:"registry"`
	StateDaemon int `json:"stateDaemon"`
}

// Instance represents a running isolated Hub B topology.
type Instance struct {
	RootDir        string
	ownsRootDir    bool
	Ports          Ports
	GatewayURL     string
	RegistryURL    string
	StateDaemonURL string
	InternalSecret string
	StateRoot      string
	DataRoot       string
	PublisherHome  string
	ConfigPath     string

	mu      sync.Mutex
	procs   []*managedProc
	closed  bool
	secrets []string
}

type managedProc struct {
	name string
	cmd  *exec.Cmd
	pgid int
	logs *lockedBuffer
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// HubConfigFile captures the materialized isolated configuration for Hub B.
type HubConfigFile struct {
	Schema            string `json:"schema"`
	GatewayURL        string `json:"gatewayUrl"`
	RegistryURL       string `json:"registryUrl"`
	StateDaemonURL    string `json:"stateDaemonUrl"`
	StateRoot         string `json:"stateRoot"`
	DataRoot          string `json:"dataRoot"`
	PublisherHome     string `json:"publisherHome"`
	AllowPublicSignup bool   `json:"allowPublicSignup"`
	Ports             Ports  `json:"ports"`
}

// ReserveFreePorts reserves count distinct loopback TCP ports and closes the
// listeners immediately so child processes can bind them.
func ReserveFreePorts(count int) ([]int, error) {
	if count <= 0 {
		return nil, errors.New("registryhub: port count must be positive")
	}
	listeners := make([]net.Listener, 0, count)
	ports := make([]int, 0, count)
	defer func() {
		for _, ln := range listeners {
			_ = ln.Close()
		}
	}()
	for i := 0; i < count; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, fmt.Errorf("registryhub: reserve port %d: %w", i, err)
		}
		listeners = append(listeners, ln)
		addr, ok := ln.Addr().(*net.TCPAddr)
		if !ok {
			return nil, errors.New("registryhub: unexpected listener address type")
		}
		ports = append(ports, addr.Port)
	}
	return ports, nil
}

// GenerateSecret returns a cryptographically random hex string for internal auth.
func GenerateSecret(byteLen int) (string, error) {
	if byteLen < 16 {
		byteLen = 32
	}
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("registryhub: generate secret: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// MaterializeConfig writes isolated directories and hub-config.json (without secrets)
// inside rootDir, returning the populated Instance descriptor.
func MaterializeConfig(rootDir string, ports Ports, secret string, allowPublicSignup bool) (*Instance, error) {
	if strings.TrimSpace(rootDir) == "" {
		return nil, errors.New("registryhub: rootDir is required")
	}
	if strings.TrimSpace(secret) == "" {
		return nil, errors.New("registryhub: internal secret is required")
	}
	if ports.Gateway <= 0 || ports.Registry <= 0 || ports.StateDaemon <= 0 {
		return nil, errors.New("registryhub: all three service ports must be positive")
	}

	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, fmt.Errorf("registryhub: resolve rootDir: %w", err)
	}
	stateRoot := filepath.Join(absRoot, "state")
	dataRoot := filepath.Join(absRoot, "data")
	publisherHome := filepath.Join(absRoot, "publisher-home")
	for _, dir := range []string{stateRoot, dataRoot, publisherHome, filepath.Join(publisherHome, ".kb")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("registryhub: mkdir %s: %w", dir, err)
		}
	}

	inst := &Instance{
		RootDir:        absRoot,
		Ports:          ports,
		GatewayURL:     fmt.Sprintf("http://127.0.0.1:%d", ports.Gateway),
		RegistryURL:    fmt.Sprintf("http://127.0.0.1:%d", ports.Registry),
		StateDaemonURL: fmt.Sprintf("http://127.0.0.1:%d", ports.StateDaemon),
		InternalSecret: secret,
		StateRoot:      stateRoot,
		DataRoot:       dataRoot,
		PublisherHome:  publisherHome,
		ConfigPath:     filepath.Join(absRoot, "hub-config.json"),
		secrets:        []string{secret},
	}

	cfgFile := HubConfigFile{
		Schema:            "kb.registry-hub-fixture/v1",
		GatewayURL:        inst.GatewayURL,
		RegistryURL:       inst.RegistryURL,
		StateDaemonURL:    inst.StateDaemonURL,
		StateRoot:         inst.StateRoot,
		DataRoot:          inst.DataRoot,
		PublisherHome:     inst.PublisherHome,
		AllowPublicSignup: allowPublicSignup,
		Ports:             inst.Ports,
	}
	payload, err := json.MarshalIndent(cfgFile, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("registryhub: marshal hub config: %w", err)
	}
	if err := os.WriteFile(inst.ConfigPath, append(payload, '\n'), 0o600); err != nil {
		return nil, fmt.Errorf("registryhub: write hub config: %w", err)
	}
	return inst, nil
}

// Start provisions an isolated Hub B origin, spawns its configured service binaries
// in dedicated process groups via clikit/proc/child, and waits for /health readiness.
// On any startup error, all started processes are terminated and cleaned up.
func Start(ctx context.Context, cfg Config) (*Instance, error) {
	if len(cfg.GatewayCmd) == 0 || len(cfg.RegistryCmd) == 0 {
		return nil, errors.New("registryhub: GatewayCmd and RegistryCmd are required")
	}
	timeout := cfg.StartupTimeout
	if timeout <= 0 {
		timeout = defaultStartupTimeout
	}
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 2 * time.Second}
	}

	rootDir := cfg.RootDir
	ownsRoot := false
	if strings.TrimSpace(rootDir) == "" {
		tmp, err := os.MkdirTemp("", "kb-registry-hub-*")
		if err != nil {
			return nil, fmt.Errorf("registryhub: create temp root: %w", err)
		}
		rootDir = tmp
		ownsRoot = true
	}

	freePorts, err := ReserveFreePorts(3)
	if err != nil {
		if ownsRoot {
			_ = os.RemoveAll(rootDir)
		}
		return nil, err
	}
	secret, err := GenerateSecret(32)
	if err != nil {
		if ownsRoot {
			_ = os.RemoveAll(rootDir)
		}
		return nil, err
	}
	ports := Ports{
		Gateway:     freePorts[0],
		Registry:    freePorts[1],
		StateDaemon: freePorts[2],
	}
	inst, err := MaterializeConfig(rootDir, ports, secret, cfg.AllowPublicSignup)
	if err != nil {
		if ownsRoot {
			_ = os.RemoveAll(rootDir)
		}
		return nil, err
	}
	inst.ownsRootDir = ownsRoot

	for _, val := range cfg.Env {
		if len(val) >= 12 {
			upper := strings.ToUpper(val)
			if strings.Contains(upper, "SECRET") || strings.Contains(upper, "TOKEN") || strings.Contains(upper, "PASSWORD") {
				inst.secrets = append(inst.secrets, val)
			}
		}
	}
	for k, v := range cfg.Env {
		upper := strings.ToUpper(k)
		if v != "" && (strings.Contains(upper, "SECRET") || strings.Contains(upper, "TOKEN") || strings.Contains(upper, "PASSWORD")) {
			inst.secrets = append(inst.secrets, v)
		}
	}

	baseEnv := inst.buildBaseEnv(cfg)
	type serviceSpec struct {
		name      string
		cmdArgs   []string
		healthURL string
		extraEnv  []string
	}
	specs := make([]serviceSpec, 0, 3)
	if len(cfg.StateDaemonCmd) > 0 {
		specs = append(specs, serviceSpec{
			name:      "state-daemon",
			cmdArgs:   cfg.StateDaemonCmd,
			healthURL: inst.StateDaemonURL + "/health",
			extraEnv: []string{
				fmt.Sprintf("KB_STATE_DAEMON_PORT=%d", ports.StateDaemon),
				fmt.Sprintf("PORT=%d", ports.StateDaemon),
			},
		})
	}
	specs = append(specs,
		serviceSpec{
			name:      "marketplace-registry",
			cmdArgs:   cfg.RegistryCmd,
			healthURL: inst.RegistryURL + "/health",
			extraEnv: []string{
				fmt.Sprintf("KB_REGISTRY_PORT=%d", ports.Registry),
				"KB_REGISTRY_HOST=127.0.0.1",
				fmt.Sprintf("KB_REGISTRY_URL=%s", inst.RegistryURL),
			},
		},
		serviceSpec{
			name:      "gateway",
			cmdArgs:   cfg.GatewayCmd,
			healthURL: inst.GatewayURL + "/health",
			extraEnv: []string{
				fmt.Sprintf("GATEWAY_PORT=%d", ports.Gateway),
				fmt.Sprintf("KB_REGISTRY_URL=%s", inst.RegistryURL),
			},
		},
	)

	// Share one overall startup deadline across all services and bound in-flight probes.
	startupCtx, cancelStartup := context.WithTimeout(ctx, timeout)
	defer cancelStartup()
	for _, spec := range specs {
		if err := inst.spawn(startupCtx, spec.name, spec.cmdArgs, append(append([]string{}, baseEnv...), spec.extraEnv...)); err != nil {
			_ = inst.Close()
			return nil, err
		}
		if err := waitReady(startupCtx, httpClient, spec.healthURL); err != nil {
			diag := inst.Diagnostics()
			_ = inst.Close()
			return nil, fmt.Errorf("registryhub: %s failed readiness (%s): %w\n%s", spec.name, spec.healthURL, err, diag)
		}
	}
	return inst, nil
}

func (inst *Instance) buildBaseEnv(cfg Config) []string {
	allowSignup := "false"
	if cfg.AllowPublicSignup {
		allowSignup = "true"
	}
	env := []string{
		"HOME=" + inst.PublisherHome,
		"HOST=127.0.0.1",
		"KB_STATE_DIR=" + inst.StateRoot,
		"KB_DATA_DIR=" + inst.DataRoot,
		"KB_STATE_DAEMON_URL=" + inst.StateDaemonURL,
		"GATEWAY_INTERNAL_SECRET=" + inst.InternalSecret,
		"GATEWAY_ALLOW_PUBLIC_SIGNUP=" + allowSignup,
		"PATH=" + os.Getenv("PATH"),
	}
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	return env
}

func (inst *Instance) spawn(ctx context.Context, name string, cmdArgs []string, env []string) error {
	if len(cmdArgs) == 0 {
		return fmt.Errorf("registryhub: empty command for %s", name)
	}
	// Intentionally avoid CommandContext here so Close controls graceful tree teardown.
	_ = ctx
	cmd := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = inst.RootDir
	cmd.Env = env
	if err := child.Configure(cmd, child.ProcessGroup); err != nil {
		return fmt.Errorf("registryhub: configure process group for %s: %w", name, err)
	}
	logs := &lockedBuffer{}
	cmd.Stdout = logs
	cmd.Stderr = logs
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("registryhub: start %s: %w", name, err)
	}
	pgid := cmd.Process.Pid
	if actual, err := syscall.Getpgid(cmd.Process.Pid); err == nil && actual > 0 {
		pgid = actual
	}
	inst.mu.Lock()
	inst.procs = append(inst.procs, &managedProc{
		name: name,
		cmd:  cmd,
		pgid: pgid,
		logs: logs,
	})
	inst.mu.Unlock()
	return nil
}

func waitReady(ctx context.Context, client *http.Client, url string) error {
	var lastErr error
	for {
		if err := ctx.Err(); err != nil {
			if lastErr != nil {
				return fmt.Errorf("%w (last probe error: %v)", err, lastErr)
			}
			return err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
		} else {
			lastErr = err
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("%w (last probe error: %v)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
}

// Redact replaces all known secrets in text with [REDACTED].
func (inst *Instance) Redact(text string) string {
	out := text
	for _, secret := range inst.secrets {
		if secret != "" {
			out = strings.ReplaceAll(out, secret, redactedPlaceholder)
		}
	}
	return out
}

// Diagnostics returns redacted combined stdout/stderr logs from all Hub B services.
func (inst *Instance) Diagnostics() string {
	inst.mu.Lock()
	procs := append([]*managedProc{}, inst.procs...)
	inst.mu.Unlock()

	var b strings.Builder
	for _, p := range procs {
		b.WriteString("=== ")
		b.WriteString(p.name)
		b.WriteString(" ===\n")
		b.WriteString(inst.Redact(p.logs.String()))
		b.WriteByte('\n')
	}
	return b.String()
}

// Close gracefully terminates all Hub B process trees and removes temporary state
// when RootDir was created by Start.
func (inst *Instance) Close() error {
	inst.mu.Lock()
	if inst.closed {
		inst.mu.Unlock()
		return nil
	}
	inst.closed = true
	procs := append([]*managedProc{}, inst.procs...)
	inst.mu.Unlock()

	var firstErr error
	// Shut down in reverse start order (gateway -> registry -> state-daemon).
	for i := len(procs) - 1; i >= 0; i-- {
		p := procs[i]
		if p.pgid > 0 {
			_ = child.TerminateTree(p.pgid)
		}
		done := make(chan struct{})
		go func(proc *managedProc) {
			_ = proc.cmd.Wait()
			close(done)
		}(p)
		select {
		case <-done:
		case <-time.After(defaultStopGrace):
			if p.pgid > 0 {
				_ = child.KillTree(p.pgid)
			}
			select {
			case <-done:
			case <-time.After(2 * time.Second):
			}
		}
	}
	if inst.ownsRootDir && inst.RootDir != "" {
		if err := os.RemoveAll(inst.RootDir); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
