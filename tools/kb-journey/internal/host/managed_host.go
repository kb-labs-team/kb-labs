package host

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	creategateway "github.com/kb-labs/create/v2/gateway"
	createhost "github.com/kb-labs/create/v2/host"
	createshim "github.com/kb-labs/create/v2/shim"
	"github.com/kb-labs/create/v2/versionroot"

	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/snapshot"
	"gopkg.in/yaml.v3"
)

const (
	// DefaultStopGrace bounds wait after SIGTERM before SIGKILL fallback.
	DefaultStopGrace = 5 * time.Second

	// DefaultManagedPortCount allocates distinct host and gateway ports by default.
	DefaultManagedPortCount = 2

	// hostLogResidueLimit bounds inline host.log excerpts included in boot errors.
	hostLogResidueLimit = 4096

	// killWaitTimeout bounds post-SIGKILL verification polling.
	killWaitTimeout = 2 * time.Second
)

// Provision mode values recorded on ManagedHost.ProvisionMode.
const (
	ProvisionModeDirect       = "direct"
	ProvisionModeCoW          = "cow"
	ProvisionModeCoWRestore   = "cow-restore"
	ProvisionModeCopyFallback = "copy-fallback"
)

// PortsRecord is written to ports.json inside a ManagedHost dossier.
type PortsRecord struct {
	Ports       []int  `json:"ports"`
	HostPort    int    `json:"hostPort,omitempty"`
	GatewayPort int    `json:"gatewayPort,omitempty"`
	BaseURL     string `json:"baseUrl,omitempty"`
	GatewayURL  string `json:"gatewayUrl,omitempty"`
	HealthURL   string `json:"healthUrl,omitempty"`
}

// ManagedHostConfig configures an isolated, port-allocated, process-group
// supervised host backed optionally by a CoW snapshot clone.
type ManagedHostConfig struct {
	// SnapshotDir optionally points to a base installed platform snapshot
	// directory to clone into an isolated directory via internal/snapshot
	// (CoW when supported, leaving SnapshotDir untouched).
	SnapshotDir string

	// PlatformRoot optionally sets the platform root directory.
	// When SnapshotDir is set and PlatformRoot is empty, an isolated directory
	// under WorkDir is created automatically.
	PlatformRoot string

	// WorkDir optionally specifies where host.log and managed temp state live.
	// When empty, an isolated temp directory is created and removed by Cleanup.
	WorkDir string

	// DossierDir optionally specifies where host.log, ports.json, and
	// env-redacted.json are written on failure or on Stop when
	// WriteDossierOnStop is true.
	DossierDir string

	// WriteDossierOnStop writes the dossier even when teardown succeeds cleanly.
	WriteDossierOnStop bool

	// Command and Args specify the host executable to run. When Command is empty,
	// Start attempts to load the HostSpec from PlatformRoot's active receipt.
	Command string
	Args    []string
	CmdDir  string

	// PortCount controls how many distinct loopback ports to allocate when Ports
	// is empty. Defaults to DefaultManagedPortCount (2).
	PortCount int

	// Ports optionally provides pre-allocated distinct loopback TCP ports.
	Ports []int

	// AllowCandidateNpmOnly permits dropping the canonical production Registry
	// source (https://api.kblabs.ru/api/v1/registry) when rebinding a cloned
	// candidate snapshot that explicitly carries the candidate provenance marker
	// (state/journey-candidate-snapshot.json) alongside a loopback npm source and
	// loopback KB_TEST_REGISTRY_URL. Registry-dependent journeys leave this false.
	AllowCandidateNpmOnly bool

	// Env overlays extra environment variables onto the isolated host env.
	Env map[string]string

	// ExtraPATH prepends directories to PATH in the isolated host env.
	ExtraPATH []string

	// HealthURL overrides the default readiness URL (BaseURL + "/health").
	HealthURL string

	// ReadyTimeout bounds health readiness polling. Defaults to DefaultReadyTimeout.
	ReadyTimeout time.Duration

	// PollInterval controls health probe cadence. Defaults to DefaultPollInterval.
	PollInterval time.Duration

	// StopGrace bounds wait after SIGTERM before falling back to SIGKILL.
	StopGrace time.Duration

	// HTTPClient optionally overrides the HTTP client used for health polling.
	HTTPClient *http.Client

	// KeepWorkDirOnFailure preserves an auto-created WorkDir when Start fails.
	KeepWorkDirOnFailure bool
}

// ManagedHost owns an isolated platform root (optionally CoW-cloned from a
// snapshot directory), ephemeral loopback ports, a supervised host process
// group, streaming host.log capture, and redacted dossier output.
type ManagedHost struct {
	Ports         []int
	BaseURL       string
	GatewayURL    string
	HealthURL     string
	PlatformRoot  string
	KBHome        string
	XDGDataHome   string
	KBBin         string
	WorkDir       string
	HostLogPath   string
	ProvisionMode string

	cfg        ManagedHostConfig
	envMap     map[string]string
	ownWorkDir bool

	mu             sync.Mutex
	cmd            *exec.Cmd
	pid            int
	pgid           int
	viaKBCreate    bool
	kbCreateBin    string
	supervisorRoot string
	logFile        *os.File
	waitDone       chan error
	exited         bool
	exitErr        error
	started        bool
	stopped        bool
	failed         bool
	dossierPath    string
}

// AllocatePorts allocates count distinct free loopback TCP ports on 127.0.0.1.
// All probe listeners are kept open until the full set is reserved so the
// kernel guarantees uniqueness, then closed cleanly before returning.
func AllocatePorts(count int) ([]int, error) {
	if count < 0 {
		return nil, fmt.Errorf("port count must be non-negative, got %d", count)
	}
	if count == 0 {
		return nil, nil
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
			return nil, fmt.Errorf("allocate loopback port %d/%d: %w", i+1, count, err)
		}
		listeners = append(listeners, ln)
		tcpAddr, ok := ln.Addr().(*net.TCPAddr)
		if !ok || tcpAddr.Port <= 0 {
			return nil, fmt.Errorf("unexpected listener address %v", ln.Addr())
		}
		ports = append(ports, tcpAddr.Port)
	}
	return ports, nil
}

// ProvisionManagedHost optionally clones cfg.SnapshotDir via internal/snapshot
// (CoW when supported), allocates distinct loopback ports, resolves isolated
// platform paths and env, and prepares host.log capture.
func ProvisionManagedHost(ctx context.Context, cfg ManagedHostConfig) (*ManagedHost, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if cfg.ReadyTimeout <= 0 {
		cfg.ReadyTimeout = DefaultReadyTimeout
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = DefaultPollInterval
	}
	if cfg.StopGrace <= 0 {
		cfg.StopGrace = DefaultStopGrace
	}

	var ports []int
	if len(cfg.Ports) > 0 {
		seen := make(map[int]bool, len(cfg.Ports))
		ports = make([]int, len(cfg.Ports))
		for i, p := range cfg.Ports {
			if p <= 0 || p > 65535 {
				return nil, fmt.Errorf("invalid port %d", p)
			}
			if seen[p] {
				return nil, fmt.Errorf("duplicate port %d", p)
			}
			seen[p] = true
			ports[i] = p
		}
	} else {
		count := cfg.PortCount
		if count <= 0 {
			count = DefaultManagedPortCount
		}
		var err error
		ports, err = AllocatePorts(count)
		if err != nil {
			return nil, err
		}
	}

	workDir := strings.TrimSpace(cfg.WorkDir)
	ownWorkDir := false
	if workDir == "" {
		tmp, err := os.MkdirTemp("", "kb-journey-host-*")
		if err != nil {
			return nil, fmt.Errorf("create managed host work dir: %w", err)
		}
		workDir = tmp
		ownWorkDir = true
	} else {
		absWork, err := filepath.Abs(workDir)
		if err != nil {
			return nil, fmt.Errorf("resolve work dir: %w", err)
		}
		if err := os.MkdirAll(absWork, 0o750); err != nil {
			return nil, fmt.Errorf("create work dir: %w", err)
		}
		workDir = absWork
	}

	cleanupOnErr := func() {
		if ownWorkDir {
			_ = os.RemoveAll(workDir)
		}
	}

	provisionMode := ProvisionModeDirect
	platformRoot := strings.TrimSpace(cfg.PlatformRoot)
	snapDir := strings.TrimSpace(cfg.SnapshotDir)
	if snapDir != "" {
		absSnap, err := filepath.Abs(snapDir)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("resolve snapshot dir: %w", err)
		}
		info, err := os.Stat(absSnap)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("stat snapshot dir: %w", err)
		}
		if !info.IsDir() {
			cleanupOnErr()
			return nil, fmt.Errorf("snapshot path %q is not a directory", absSnap)
		}
		if platformRoot == "" {
			platformRoot = filepath.Join(workDir, "platform")
		} else {
			absPlat, absErr := filepath.Abs(platformRoot)
			if absErr != nil {
				cleanupOnErr()
				return nil, fmt.Errorf("resolve platform root: %w", absErr)
			}
			platformRoot = absPlat
		}
		manifestPath := filepath.Join(workDir, "snapshot-manifest.json")
		mode, err := cloneSnapshotDir(ctx, absSnap, platformRoot, manifestPath)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("clone snapshot %q: %w", absSnap, err)
		}
		provisionMode = mode
	} else if platformRoot != "" {
		absPlat, err := filepath.Abs(platformRoot)
		if err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("resolve platform root: %w", err)
		}
		platformRoot = absPlat
	} else {
		platformRoot = filepath.Join(workDir, "platform")
		if err := os.MkdirAll(platformRoot, 0o750); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("create platform root: %w", err)
		}
	}

	installRoot, activePlatformRoot, kbHome, xdgDataHome, kbBin := resolvePlatformPaths(platformRoot)

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", ports[0])
	gatewayURL := baseURL
	if snapDir != "" {
		if err := rebindClonedGatewayURL(platformRoot, activePlatformRoot, baseURL, ports[0]); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("rebind cloned gateway URL: %w", err)
		}
		if regURL := firstNonEmpty(cfg.Env["KB_TEST_REGISTRY_URL"], os.Getenv("KB_TEST_REGISTRY_URL")); regURL != "" {
			if err := rebindClonedMarketplaceSources(platformRoot, activePlatformRoot, regURL, cfg.AllowCandidateNpmOnly); err != nil {
				cleanupOnErr()
				return nil, fmt.Errorf("rebind cloned marketplace sources: %w", err)
			}
			if err := rebindClonedNpmrc(activePlatformRoot, regURL); err != nil {
				cleanupOnErr()
				return nil, fmt.Errorf("rebind cloned .npmrc: %w", err)
			}
		}
		if err := rebindClonedInstallLayout(installRoot, activePlatformRoot); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("rebind cloned install layout: %w", err)
		}
		if err := rebindClonedKBShim(installRoot, activePlatformRoot); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("rebind cloned kb shim: %w", err)
		}
		if err := provisionClonedLauncherShim(installRoot, activePlatformRoot, cfg.Env); err != nil {
			fmt.Fprintf(os.Stderr, "[kb-journey] warn: provision cloned launcher shim failed: %v\n", err)
		}
		if err := rebindClonedWorkspaceOverrides(platformRoot, activePlatformRoot); err != nil {
			cleanupOnErr()
			return nil, fmt.Errorf("rebind cloned workspace overrides: %w", err)
		}
		if _, rStatErr := os.Stat(filepath.Join(activePlatformRoot, ".kb", "v2", "receipt.json")); rStatErr == nil {
			gwReg := creategateway.Registry{Path: filepath.Join(xdgDataHome, "kb-create", "gateway-roots.json")}
			if regErr := gwReg.Writer(creategateway.Apply).Register(activePlatformRoot, baseURL); regErr != nil {
				fmt.Fprintf(os.Stderr, "[kb-journey] warn: register cloned gateway root failed: %v\n", regErr)
			}
		}
	}
	installationID, err := readAndRebindInstallReceipt(activePlatformRoot, baseURL, snapDir != "")
	if err != nil {
		cleanupOnErr()
		return nil, fmt.Errorf("read active install receipt: %w", err)
	}
	healthURL := strings.TrimSpace(cfg.HealthURL)
	if healthURL == "" {
		healthURL = baseURL + "/health"
	}

	envMap := buildManagedEnvMap(installRoot, activePlatformRoot, kbHome, xdgDataHome, ports, baseURL, gatewayURL, cfg.ExtraPATH, cfg.Env)
	if err := applyGatewayIdentityAndSecrets(envMap, cfg.Env, installationID); err != nil {
		cleanupOnErr()
		return nil, err
	}

	return &ManagedHost{
		Ports:         ports,
		BaseURL:       baseURL,
		GatewayURL:    gatewayURL,
		HealthURL:     healthURL,
		PlatformRoot:  platformRoot,
		KBHome:        kbHome,
		XDGDataHome:   xdgDataHome,
		KBBin:         kbBin,
		WorkDir:       workDir,
		HostLogPath:   filepath.Join(workDir, "host.log"),
		ProvisionMode: provisionMode,
		cfg:           cfg,
		envMap:        envMap,
		ownWorkDir:    ownWorkDir,
	}, nil
}

// EnvMap returns a copy of the isolated environment map for this host.
func (h *ManagedHost) EnvMap() map[string]string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]string, len(h.envMap))
	for k, v := range h.envMap {
		out[k] = v
	}
	return out
}

// IsolatedEnv returns sorted KEY=VALUE entries for launching subprocesses
// against this managed host.
func (h *ManagedHost) IsolatedEnv() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	keys := make([]string, 0, len(h.envMap))
	for k := range h.envMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+h.envMap[k])
	}
	return out
}

// PID returns the host leader PID once started (0 if not started).
func (h *ManagedHost) PID() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.pid
}

// PGID returns the host process-group ID once started (0 if not started).
func (h *ManagedHost) PGID() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.pgid
}

// DossierPath returns the path written by the most recent WriteDossier call.
func (h *ManagedHost) DossierPath() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.dossierPath
}

// CanStart reports whether ManagedHost has an explicit command or an active
// kb-create/v2 receipt declaring a HostSpec.
func (h *ManagedHost) CanStart() bool {
	if strings.TrimSpace(h.cfg.Command) != "" {
		return true
	}
	layout, err := versionroot.ForPlatformPath(h.PlatformRoot)
	if err != nil {
		return false
	}
	_, err = createhost.LoadSpec(layout.PlatformRoot())
	return err == nil
}

// Start launches the host command in its own process group, streams stdout and
// stderr into HostLogPath, and polls HealthURL until HTTP 2xx or deadline.
// On boot failure or early exit, the process group is torn down and a redacted
// dossier (host.log, ports.json, env-redacted.json) is written automatically.
func (h *ManagedHost) Start(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	h.mu.Lock()
	if h.started {
		h.mu.Unlock()
		return errors.New("managed host has already been started")
	}

	command := strings.TrimSpace(h.cfg.Command)
	args := append([]string(nil), h.cfg.Args...)
	cmdDir := strings.TrimSpace(h.cfg.CmdDir)
	healthURL := h.HealthURL
	readyTimeout := h.cfg.ReadyTimeout
	viaKBCreate := false
	kbCreateBin := ""
	supervisorRoot := ""

	if command == "" {
		layout, layoutErr := versionroot.ForPlatformPath(h.PlatformRoot)
		if layoutErr != nil {
			h.failed = true
			h.mu.Unlock()
			_, _ = h.WriteDossier("")
			return fmt.Errorf("resolve platform layout for host start: %w", layoutErr)
		}
		spec, specErr := createhost.LoadSpec(layout.PlatformRoot())
		if specErr != nil {
			h.failed = true
			h.mu.Unlock()
			_, _ = h.WriteDossier("")
			return fmt.Errorf("managed host has no command and no active host receipt in %q: %w", h.PlatformRoot, specErr)
		}
		if h.cfg.HealthURL == "" && spec.HealthURL != "" {
			healthURL = rewriteHealthURL(h.BaseURL, spec.HealthURL)
			h.HealthURL = healthURL
		}
		if h.cfg.ReadyTimeout == DefaultReadyTimeout && spec.ReadyTimeout > 0 {
			readyTimeout = spec.ReadyTimeout
		}
		if _, statErr := os.Stat(layout.PlatformRoot()); statErr == nil {
			h.envMap["KB_PLATFORM_ROOT"] = layout.PlatformRoot()
		}
		for k, v := range spec.Env {
			if _, exists := h.envMap[k]; !exists {
				h.envMap[k] = v
			}
		}
		syncDerivedURLs(h.envMap, nil)

		if resolvedBin := resolveKBCreateBinary(layout.InstallRoot(), h.envMap); resolvedBin != "" {
			// Launch via `kb-create start` so the detached supervisor creates
			// supervisor.pid and control.json required by `kb-create restart`/`stop`.
			viaKBCreate = true
			kbCreateBin = resolvedBin
			supervisorRoot = layout.InstallRoot()
			command = resolvedBin
			args = []string{"start", "--json", "--platform-root", supervisorRoot}
			cmdDir = supervisorRoot
		} else {
			command = spec.Command
			args = append([]string(nil), spec.Args...)
			if cmdDir == "" {
				cmdDir = spec.WorkingDir
			}
		}
	}

	if err := os.MkdirAll(filepath.Dir(h.HostLogPath), 0o750); err != nil {
		h.failed = true
		h.mu.Unlock()
		_, _ = h.WriteDossier("")
		return fmt.Errorf("create host log directory: %w", err)
	}
	logFile, err := os.OpenFile(h.HostLogPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		h.failed = true
		h.mu.Unlock()
		_, _ = h.WriteDossier("")
		return fmt.Errorf("open host log: %w", err)
	}

	cmd := exec.Command(command, args...)
	if cmdDir != "" {
		cmd.Dir = cmdDir
	} else {
		cmd.Dir = h.PlatformRoot
	}
	cmd.Env = h.isolatedEnvLocked()
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	if err := setProcessGroup(cmd); err != nil {
		_ = logFile.Close()
		h.failed = true
		h.mu.Unlock()
		_, _ = h.WriteDossier("")
		return fmt.Errorf("configure managed host process group %q: %w", command, err)
	}

	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		h.failed = true
		h.mu.Unlock()
		_, _ = h.WriteDossier("")
		return fmt.Errorf("start managed host %q: %w", command, err)
	}

	waitDone := make(chan error, 1)
	pid := cmd.Process.Pid
	pgid := getProcessGroupID(pid)
	h.cmd = cmd
	h.pid = pid
	h.pgid = pgid
	h.viaKBCreate = viaKBCreate
	h.kbCreateBin = kbCreateBin
	h.supervisorRoot = supervisorRoot
	h.logFile = logFile
	h.waitDone = waitDone
	h.started = true
	h.stopped = false
	h.mu.Unlock()

	go func() {
		err := cmd.Wait()
		h.mu.Lock()
		h.exited = true
		h.exitErr = err
		h.mu.Unlock()
		waitDone <- err
		close(waitDone)
	}()

	if viaKBCreate {
		startCtx, cancelStart := context.WithTimeout(ctx, readyTimeout+10*time.Second)
		defer cancelStart()
		select {
		case waitErr := <-waitDone:
			if waitErr != nil {
				h.markFailed()
				stopCtx, cancelStop := context.WithTimeout(context.Background(), h.cfg.StopGrace+killWaitTimeout+time.Second)
				defer cancelStop()
				stopErr := h.Stop(stopCtx)
				dossierDir := h.DossierPath()
				if dossierDir == "" {
					dossierDir, _ = h.WriteDossier("")
				}
				tail := readLogTail(h.HostLogPath, hostLogResidueLimit)
				if tail != "" {
					tail = diag.RedactText(tail, h.EnvMap())
					return errors.Join(fmt.Errorf("kb-create start failed for %s (exit=%v, dossier=%s)\n%s", healthURL, waitErr, dossierDir, tail), stopErr)
				}
				return errors.Join(fmt.Errorf("kb-create start failed for %s (exit=%v, dossier=%s)", healthURL, waitErr, dossierDir), stopErr)
			}
		case <-startCtx.Done():
			h.markFailed()
			stopCtx, cancelStop := context.WithTimeout(context.Background(), h.cfg.StopGrace+killWaitTimeout+time.Second)
			defer cancelStop()
			stopErr := h.Stop(stopCtx)
			dossierDir := h.DossierPath()
			if dossierDir == "" {
				dossierDir, _ = h.WriteDossier("")
			}
			return errors.Join(fmt.Errorf("kb-create start timed out for %s (dossier=%s): %w", healthURL, dossierDir, startCtx.Err()), stopErr)
		}
		if err := WaitHealthy(startCtx, healthURL, readyTimeout, h.cfg.PollInterval, h.cfg.HTTPClient); err != nil {
			h.markFailed()
			stopCtx, cancelStop := context.WithTimeout(context.Background(), h.cfg.StopGrace+killWaitTimeout+time.Second)
			defer cancelStop()
			stopErr := h.Stop(stopCtx)
			dossierDir := h.DossierPath()
			if dossierDir == "" {
				dossierDir, _ = h.WriteDossier("")
			}
			tail := readLogTail(h.HostLogPath, hostLogResidueLimit)
			if tail != "" {
				tail = diag.RedactText(tail, h.EnvMap())
				return errors.Join(fmt.Errorf("supervised host failed readiness at %s (dossier=%s): %w\n%s", healthURL, dossierDir, err, tail), stopErr)
			}
			return errors.Join(fmt.Errorf("supervised host failed readiness at %s (dossier=%s): %w", healthURL, dossierDir, err), stopErr)
		}
		return nil
	}

	healthCtx, cancelHealth := context.WithTimeout(ctx, readyTimeout)
	defer cancelHealth()
	healthDone := make(chan error, 1)
	go func() {
		healthDone <- WaitHealthy(healthCtx, healthURL, readyTimeout, h.cfg.PollInterval, h.cfg.HTTPClient)
	}()

	select {
	case err := <-healthDone:
		if err == nil {
			return nil
		}
		h.markFailed()
		stopCtx, cancelStop := context.WithTimeout(context.Background(), h.cfg.StopGrace+killWaitTimeout+time.Second)
		defer cancelStop()
		stopErr := h.Stop(stopCtx)
		dossierDir := h.DossierPath()
		if dossierDir == "" {
			dossierDir, _ = h.WriteDossier("")
		}
		tail := readLogTail(h.HostLogPath, hostLogResidueLimit)
		if tail != "" {
			tail = diag.RedactText(tail, h.EnvMap())
			return errors.Join(fmt.Errorf("managed host failed readiness at %s (dossier=%s): %w\n%s", healthURL, dossierDir, err, tail), stopErr)
		}
		return errors.Join(fmt.Errorf("managed host failed readiness at %s (dossier=%s): %w", healthURL, dossierDir, err), stopErr)

	case waitErr := <-waitDone:
		cancelHealth()
		<-healthDone
		h.markFailed()
		stopCtx, cancelStop := context.WithTimeout(context.Background(), h.cfg.StopGrace+killWaitTimeout+time.Second)
		defer cancelStop()
		stopErr := h.Stop(stopCtx)
		dossierDir := h.DossierPath()
		if dossierDir == "" {
			dossierDir, _ = h.WriteDossier("")
		}
		tail := readLogTail(h.HostLogPath, hostLogResidueLimit)
		if tail != "" {
			tail = diag.RedactText(tail, h.EnvMap())
			return errors.Join(fmt.Errorf("managed host exited before becoming healthy at %s (exit=%v, dossier=%s)\n%s", healthURL, waitErr, dossierDir, tail), stopErr)
		}
		return errors.Join(fmt.Errorf("managed host exited before becoming healthy at %s (exit=%v, dossier=%s)", healthURL, waitErr, dossierDir), stopErr)
	}
}

// Stop terminates the entire host process group (SIGTERM -> StopGrace -> SIGKILL
// fallback) and verifies no processes remain in the group. Safe to call
// multiple times or when the host was never started.
func (h *ManagedHost) Stop(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	h.mu.Lock()
	if !h.started || h.stopped {
		writeDossier := h.cfg.WriteDossierOnStop || h.failed
		dossierExists := h.dossierPath != ""
		h.mu.Unlock()
		if writeDossier && !dossierExists && h.cfg.DossierDir != "" {
			_, err := h.WriteDossier("")
			return err
		}
		return nil
	}
	cmd := h.cmd
	pgid := h.pgid
	viaKBCreate := h.viaKBCreate
	kbCreateBin := h.kbCreateBin
	supervisorRoot := h.supervisorRoot
	envSnapshot := h.isolatedEnvLocked()
	logFile := h.logFile
	grace := h.cfg.StopGrace
	alreadyExited := h.exited
	h.stopped = true
	h.logFile = nil
	h.mu.Unlock()

	var errs []error
	if viaKBCreate && kbCreateBin != "" && supervisorRoot != "" {
		stopCmd := exec.CommandContext(ctx, kbCreateBin, "stop", "--json", "--platform-root", supervisorRoot)
		stopCmd.Dir = supervisorRoot
		stopCmd.Env = envSnapshot
		if out, err := stopCmd.CombinedOutput(); err != nil && !strings.Contains(string(out), "not running") {
			errs = append(errs, fmt.Errorf("kb-create stop --platform-root %s failed: %w (%s)", supervisorRoot, err, strings.TrimSpace(string(out))))
		}
	}
	if err := terminateProcessGroup(cmd, pgid); err != nil {
		errs = append(errs, fmt.Errorf("send SIGTERM to process group %d: %w", pgid, err))
	}

	deadline := time.Now().Add(grace)
	leaderGone := alreadyExited
	groupGone := !processGroupAlive(pgid)
	for !leaderGone || !groupGone {
		if !leaderGone {
			h.mu.Lock()
			leaderGone = h.exited
			h.mu.Unlock()
		}
		if !groupGone {
			groupGone = !processGroupAlive(pgid)
		}
		if leaderGone && groupGone {
			break
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	if !leaderGone || !groupGone {
		if err := killProcessGroup(cmd, pgid); err != nil {
			errs = append(errs, fmt.Errorf("send SIGKILL to process group %d: %w", pgid, err))
		}
		killDeadline := time.Now().Add(killWaitTimeout)
		for (!leaderGone || !groupGone) && time.Now().Before(killDeadline) {
			if !leaderGone {
				h.mu.Lock()
				leaderGone = h.exited
				h.mu.Unlock()
			}
			if !groupGone {
				groupGone = !processGroupAlive(pgid)
			}
			if leaderGone && groupGone {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if !groupGone {
			errs = append(errs, fmt.Errorf("process group %d still has live processes after SIGKILL", pgid))
		}
	}

	if logFile != nil {
		_ = logFile.Sync()
		_ = logFile.Close()
	}

	h.mu.Lock()
	shouldWriteDossier := h.cfg.WriteDossierOnStop || h.failed
	h.mu.Unlock()
	if shouldWriteDossier {
		if _, err := h.WriteDossier(""); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// WriteDossier writes host.log (redacted copy when destination differs),
// ports.json, and env-redacted.json into dir (defaulting to cfg.DossierDir or
// WorkDir).
func (h *ManagedHost) WriteDossier(dir string) (string, error) {
	target := strings.TrimSpace(dir)
	if target == "" {
		target = strings.TrimSpace(h.cfg.DossierDir)
	}
	if target == "" {
		target = h.WorkDir
	}
	if target == "" {
		return "", errors.New("dossier directory is empty")
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(absTarget, 0o750); err != nil {
		return "", fmt.Errorf("create dossier dir: %w", err)
	}

	envMap := h.EnvMap()
	if h.HostLogPath != "" {
		dstLog := filepath.Join(absTarget, "host.log")
		if raw, readErr := os.ReadFile(h.HostLogPath); readErr == nil {
			redacted := diag.RedactText(string(raw), envMap)
			if err := writeHostFileAtomic(dstLog, []byte(redacted), 0o600); err != nil {
				return "", fmt.Errorf("write dossier host.log: %w", err)
			}
		} else if filepath.Clean(h.HostLogPath) != filepath.Clean(dstLog) && os.IsNotExist(readErr) {
			if err := writeHostFileAtomic(dstLog, nil, 0o600); err != nil {
				return "", fmt.Errorf("write empty dossier host.log: %w", err)
			}
		}
	}

	portsRec := PortsRecord{
		Ports:      append([]int(nil), h.Ports...),
		BaseURL:    h.BaseURL,
		GatewayURL: h.GatewayURL,
		HealthURL:  h.HealthURL,
	}
	if len(h.Ports) >= 1 {
		portsRec.HostPort = h.Ports[0]
	}
	if len(h.Ports) >= 2 {
		portsRec.GatewayPort = h.Ports[1]
	}
	portsBytes, err := json.MarshalIndent(portsRec, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal ports.json: %w", err)
	}
	if err := writeHostFileAtomic(filepath.Join(absTarget, "ports.json"), append(portsBytes, '\n'), 0o600); err != nil {
		return "", fmt.Errorf("write dossier ports.json: %w", err)
	}

	redactedEnv := RedactEnv(envMap)
	envBytes, err := json.MarshalIndent(redactedEnv, "", "  ")
	if err != nil {
		return "", fmt.Errorf("marshal env-redacted.json: %w", err)
	}
	if err := writeHostFileAtomic(filepath.Join(absTarget, "env-redacted.json"), append(envBytes, '\n'), 0o600); err != nil {
		return "", fmt.Errorf("write dossier env-redacted.json: %w", err)
	}

	h.mu.Lock()
	h.dossierPath = absTarget
	h.mu.Unlock()
	return absTarget, nil
}

// Cleanup removes the auto-created temporary WorkDir (and cloned platform dir
// inside it), unless Start failed and KeepWorkDirOnFailure is enabled.
func (h *ManagedHost) Cleanup() error {
	h.mu.Lock()
	keep := h.failed && h.cfg.KeepWorkDirOnFailure
	own := h.ownWorkDir
	workDir := h.WorkDir
	h.mu.Unlock()
	if keep || !own || workDir == "" {
		return nil
	}
	return os.RemoveAll(workDir)
}

// Close stops the host process group and removes any owned temporary directory.
func (h *ManagedHost) Close(ctx context.Context) error {
	return errors.Join(h.Stop(ctx), h.Cleanup())
}

func (h *ManagedHost) markFailed() {
	h.mu.Lock()
	h.failed = true
	h.mu.Unlock()
}

func (h *ManagedHost) isolatedEnvLocked() []string {
	keys := make([]string, 0, len(h.envMap))
	for k := range h.envMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+h.envMap[k])
	}
	return out
}

// RedactEnv returns a copy of env with secret-like keys replaced by
// diag.Redacted and remaining values passed through diag.RedactText.
func RedactEnv(env map[string]string) map[string]string {
	out := make(map[string]string, len(env))
	for k, v := range env {
		if isSecretEnvKey(k) {
			out[k] = diag.Redacted
			continue
		}
		out[k] = diag.RedactText(v, env)
	}
	return out
}

func isSecretEnvKey(key string) bool {
	if diag.IsSecretKey(key) {
		return true
	}
	upper := strings.ToUpper(key)
	for _, part := range []string{"PASSWD", "APIKEY", "PRIVATEKEY", "ACCESS_KEY", "CREDENTIAL", "AUTHORIZATION", "COOKIE"} {
		if strings.Contains(upper, part) {
			return true
		}
	}
	return false
}

func resolvePlatformPaths(platformRoot string) (installRoot, activePlatformRoot, kbHome, xdgDataHome, kbBin string) {
	installRoot = platformRoot
	activePlatformRoot = platformRoot
	if layout, err := versionroot.ForPlatformPath(platformRoot); err == nil {
		installRoot = layout.InstallRoot()
		kbHome = contracts.KBHomeDirectory(installRoot)
		xdgDataHome = filepath.Join(layout.SharedStateDir(), "xdg-data")
		if _, statErr := os.Stat(layout.PlatformRoot()); statErr == nil {
			activePlatformRoot = layout.PlatformRoot()
		}
	} else {
		kbHome = filepath.Join(platformRoot, "state", "kb-home")
		xdgDataHome = filepath.Join(platformRoot, "state", "xdg-data")
	}
	primaryBin := filepath.Join(installRoot, "current", ".kb", "v2", "bin", "kb")
	altBin := filepath.Join(platformRoot, "bin", "kb")
	if _, err := os.Stat(primaryBin); err == nil {
		kbBin = primaryBin
	} else if _, err := os.Stat(altBin); err == nil {
		kbBin = altBin
	} else {
		kbBin = primaryBin
	}
	return installRoot, activePlatformRoot, kbHome, xdgDataHome, kbBin
}

// rebindClonedGatewayURL updates only gateway listener address fields inside a
// disposable snapshot clone's generated runtime config (.kb/generated/platform.json)
// and shared state config files, preserving all other config keys (including
// platform.deployment.topology, adapters, plugins, and sources).
func rebindClonedGatewayURL(platformRoot, activePlatformRoot, baseURL string, port int) error {
	sharedStateDir := filepath.Join(platformRoot, "state")
	if layout, err := versionroot.ForPlatformPath(platformRoot); err == nil {
		sharedStateDir = layout.SharedStateDir()
	}
	candidates := []string{
		filepath.Join(activePlatformRoot, contracts.GeneratedRuntimeConfigPath()),
		filepath.Join(sharedStateDir, "kb.config.jsonc"),
		filepath.Join(sharedStateDir, "kb.config.json"),
	}
	seen := make(map[string]bool, len(candidates))
	for _, cfgPath := range candidates {
		cleaned := filepath.Clean(cfgPath)
		if seen[cleaned] {
			continue
		}
		seen[cleaned] = true
		if err := rebindClonedGatewayConfigFile(cleaned, baseURL, port); err != nil {
			return err
		}
	}
	return rebindClonedReceiptHealthURL(activePlatformRoot, baseURL)
}

// rebindClonedReceiptHealthURL updates plan.host.healthUrl inside a disposable
// snapshot clone's .kb/v2/receipt.json to match the cloned host's dynamic port,
// preserving all identity and artifact fields (plan.planHash, plan.artifacts,
// installationId, id, schema). Plan artifact identity checks remain untouched.
func rebindClonedReceiptHealthURL(activePlatformRoot, baseURL string) error {
	receiptPath := filepath.Join(activePlatformRoot, ".kb", "v2", "receipt.json")
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", receiptPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("decode %s: %w", receiptPath, err)
	}
	plan, ok := doc["plan"].(map[string]any)
	if !ok {
		return nil
	}
	hostCfg, ok := plan["host"].(map[string]any)
	if !ok {
		return nil
	}
	wantHealthURL := strings.TrimRight(strings.TrimSpace(baseURL), "/") + "/health"
	wantOrigin := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	changed := false
	if cur, _ := hostCfg["healthUrl"].(string); cur != wantHealthURL {
		hostCfg["healthUrl"] = wantHealthURL
		changed = true
	}
	if reqCfg, ok := plan["request"].(map[string]any); ok {
		if curGW, _ := reqCfg["gatewayUrl"].(string); strings.TrimSpace(curGW) != "" && curGW != wantOrigin {
			reqCfg["gatewayUrl"] = wantOrigin
			changed = true
		}
	}
	if !changed {
		return nil
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", receiptPath, err)
	}
	encoded = append(encoded, '\n')
	return writeHostFileAtomic(receiptPath, encoded, 0o600)
}

func rebindClonedInstallLayout(installRoot, _ string) error {
	// 1. Rebind <installRoot>/current if it is a stale absolute symlink into /versions/.
	currentLink := filepath.Join(installRoot, "current")
	if info, err := os.Lstat(currentLink); err == nil && info.Mode()&os.ModeSymlink != 0 {
		if target, readErr := os.Readlink(currentLink); readErr == nil && filepath.IsAbs(target) {
			norm := filepath.ToSlash(target)
			if idx := strings.Index(norm, "/versions/"); idx >= 0 {
				relTarget := strings.TrimPrefix(norm[idx:], "/")
				if relTarget != "" && !strings.Contains(relTarget, "..") {
					localCandidate := filepath.Join(installRoot, filepath.FromSlash(relTarget))
					if _, statErr := os.Stat(localCandidate); statErr == nil {
						tmpLink := currentLink + ".rebind-tmp"
						_ = os.Remove(tmpLink)
						if err := os.Symlink(filepath.FromSlash(relTarget), tmpLink); err != nil {
							return fmt.Errorf("create relative current symlink: %w", err)
						}
						if err := os.Rename(tmpLink, currentLink); err != nil {
							_ = os.Remove(tmpLink)
							return fmt.Errorf("replace current symlink: %w", err)
						}
					}
				}
			}
		}
	}

	// 2. Rebind InstallerStateDir()/layout.json (initialTarget, lastHealthyRoot, recoveryRoot).
	layout, err := versionroot.ForPlatformPath(installRoot)
	if err != nil {
		return nil
	}
	metaPath := filepath.Join(layout.InstallerStateDir(), "layout.json")
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", metaPath, err)
	}
	var meta map[string]any
	if err := json.Unmarshal(raw, &meta); err != nil {
		return fmt.Errorf("decode %s: %w", metaPath, err)
	}
	changed := false
	for _, field := range []string{"lastHealthyRoot", "recoveryRoot"} {
		oldVal, _ := meta[field].(string)
		if oldVal == "" {
			continue
		}
		norm := filepath.ToSlash(oldVal)
		idx := strings.Index(norm, "/versions/")
		if idx < 0 {
			continue
		}
		rel := strings.TrimPrefix(norm[idx:], "/")
		if rel == "" || strings.Contains(rel, "..") {
			continue
		}
		candidate := filepath.Join(layout.InstallRoot(), filepath.FromSlash(rel))
		if _, statErr := os.Stat(candidate); statErr == nil && candidate != oldVal {
			meta[field] = candidate
			changed = true
		}
	}
	if oldInit, _ := meta["initialTarget"].(string); oldInit != "" && filepath.Clean(oldInit) != filepath.Clean(layout.InstallRoot()) {
		meta["initialTarget"] = layout.InstallRoot()
		changed = true
	}
	if !changed {
		return nil
	}
	encoded, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", metaPath, err)
	}
	encoded = append(encoded, '\n')
	return writeHostFileAtomic(metaPath, encoded, 0o644)
}

func rebindClonedKBShim(installRoot, activePlatformRoot string) error {
	layout, err := versionroot.ForPlatformPath(installRoot)
	if err != nil {
		return nil
	}
	versionRoot, err := filepath.EvalSymlinks(activePlatformRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("resolve active version root %s: %w", activePlatformRoot, err)
	}
	inside, err := contracts.PathWithin(layout.VersionsDir(), versionRoot)
	if err != nil || !inside {
		return nil
	}
	shimPath := filepath.Join(versionRoot, ".kb", "v2", "bin", "kb")
	if _, err := os.Stat(shimPath); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return fmt.Errorf("stat cloned kb shim %s: %w", shimPath, err)
	}
	return createshim.EnsureVersionTarget(layout.InstallRoot(), versionRoot)
}

// provisionClonedLauncherShim copies the active kb-create binary into
// <installRoot>/bin/kb-create and creates an owned sibling `kb` shim inside
// the disposable clone so `kb-create doctor` validates an owned launcher shim
// without mutating the shared CI $BIN_DIR.
func provisionClonedLauncherShim(installRoot, activePlatformRoot string, overlay map[string]string) error {
	src := firstNonEmpty(overlay["KB_CREATE_BIN"], os.Getenv("KB_CREATE_BIN"))
	if src == "" {
		found, err := exec.LookPath("kb-create")
		if err != nil {
			return nil
		}
		src = found
	}
	srcInfo, err := os.Stat(src)
	if err != nil || !srcInfo.Mode().IsRegular() {
		return nil
	}
	binDir := filepath.Join(installRoot, "bin")
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		return err
	}
	dst := filepath.Join(binDir, "kb-create")
	if err := copyFileExact(src, dst, srcInfo.Mode().Perm()); err != nil {
		return err
	}
	if _, err := createshim.Ensure(dst, activePlatformRoot); err != nil {
		return err
	}
	return nil
}

func copyFileExact(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

var sealedCacheOverrideRe = regexp.MustCompile(`^file:(?:.+/)?(\.kb/v2|state)/cache/(packages|marketplace/packages)/([a-f0-9]{64}\.tgz)$`)

var sealedCacheSpecInlineRe = regexp.MustCompile(`file:(?:[^\s'"()\[\]{},]+/)?(\.kb/v2|state)/cache/(packages|marketplace/packages)/([a-f0-9]{64}\.tgz)`)

func makeRealCacheRootResolver(platformRoot, activePlatformRoot string) func(string) (string, bool, error) {
	realCacheRoots := make(map[string]string, 2)
	return func(cacheKind string) (string, bool, error) {
		if cached, ok := realCacheRoots[cacheKind]; ok {
			return cached, true, nil
		}
		var cacheRoot string
		if cacheKind == "state" {
			cacheRoot = filepath.Join(platformRoot, "state", "cache")
		} else {
			cacheRoot = filepath.Join(activePlatformRoot, ".kb", "v2", "cache")
		}
		resolved, evalErr := filepath.EvalSymlinks(cacheRoot)
		if evalErr != nil {
			if os.IsNotExist(evalErr) {
				return "", false, nil
			}
			return "", false, fmt.Errorf("resolve cloned cache root %s: %w", cacheRoot, evalErr)
		}
		realCacheRoots[cacheKind] = resolved
		return resolved, true, nil
	}
}

func resolveSealedCacheSpec(rawSpec, keyLabel string, resolveRealCacheRoot func(string) (string, bool, error)) (string, bool, error) {
	match := sealedCacheOverrideRe.FindStringSubmatch(strings.TrimSpace(rawSpec))
	if match == nil {
		return rawSpec, false, nil
	}
	return resolveSealedCacheMatch(match[1], match[2], match[3], rawSpec, keyLabel, resolveRealCacheRoot)
}

func resolveSealedCacheMatch(cacheKind, scope, filename, rawSpec, keyLabel string, resolveRealCacheRoot func(string) (string, bool, error)) (string, bool, error) {
	realCacheRoot, exists, resolveErr := resolveRealCacheRoot(cacheKind)
	if resolveErr != nil {
		return "", false, resolveErr
	}
	if !exists {
		return "", false, fmt.Errorf("sealed override %q targets missing cache root for %s/cache/%s/%s", keyLabel, cacheKind, scope, filename)
	}
	targetArchive := filepath.Join(realCacheRoot, scope, filename)
	if info, statErr := os.Stat(targetArchive); statErr != nil || !info.Mode().IsRegular() {
		return "", false, fmt.Errorf("sealed override %q targets missing archive %s", keyLabel, targetArchive)
	}
	rebound := "file:" + filepath.ToSlash(targetArchive)
	return rebound, rawSpec != rebound, nil
}

// rebindClonedWorkspaceOverrides updates sealed platform runtime cache file:
// references inside a disposable snapshot clone's pnpm-workspace.yaml
// (overrides), package.json (dependencies and kbCreatePlatformRuntimeProviders),
// and pnpm-lock.yaml (if present) so they point to
// realpath(<cacheRoot>/<scope>/<sha256>.tgz), matching both absolute and
// relative `.kb/v2/cache/...` and external `state/cache/...` paths while
// preserving assertSealedPlatformOverrides (S-054.14) without weakening it.
// Non-sealed entries are left untouched. Missing target archives fail closed.
func rebindClonedWorkspaceOverrides(platformRoot, activePlatformRoot string) error {
	if strings.TrimSpace(platformRoot) == "" {
		platformRoot = activePlatformRoot
	}
	resolveRealCacheRoot := makeRealCacheRootResolver(platformRoot, activePlatformRoot)

	if err := rebindClonedPnpmWorkspaceYAML(activePlatformRoot, resolveRealCacheRoot); err != nil {
		return err
	}
	if err := rebindClonedPackageJSON(activePlatformRoot, resolveRealCacheRoot); err != nil {
		return err
	}
	if err := rebindClonedPnpmLock(activePlatformRoot, resolveRealCacheRoot); err != nil {
		return err
	}
	return rebindClonedNodeModulesYAML(platformRoot, activePlatformRoot, resolveRealCacheRoot)
}

var pnpmModulesStoreDirRe = regexp.MustCompile(`(?m)^([ \t]*["']?storeDir["']?[ \t]*:[ \t]*)(['"]?)([^'"\r\n]*?state/package-manager/pnpm-store)(/[^'"\r\n]*)?(['"]?[ \t]*,?[ \t]*)$`)

func rebindClonedNodeModulesYAML(platformRoot, activePlatformRoot string, resolveRealCacheRoot func(string) (string, bool, error)) error {
	modulesPath := filepath.Join(activePlatformRoot, "node_modules", ".modules.yaml")
	raw, err := os.ReadFile(modulesPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", modulesPath, err)
	}
	content := string(raw)
	changed := false

	storeCandidate := filepath.Join(platformRoot, "state", "package-manager", "pnpm-store")
	if realStore, evalErr := filepath.EvalSymlinks(storeCandidate); evalErr == nil {
		slashed := filepath.ToSlash(realStore)
		updated := pnpmModulesStoreDirRe.ReplaceAllStringFunc(content, func(line string) string {
			m := pnpmModulesStoreDirRe.FindStringSubmatch(line)
			if m == nil {
				return line
			}
			replacement := m[1] + m[2] + slashed + m[4] + m[5]
			if replacement != line {
				changed = true
			}
			return replacement
		})
		content = updated
	} else if !os.IsNotExist(evalErr) {
		return fmt.Errorf("resolve cloned pnpm store %s: %w", storeCandidate, evalErr)
	}

	matches := sealedCacheSpecInlineRe.FindAllStringSubmatchIndex(content, -1)
	if len(matches) > 0 {
		var out strings.Builder
		out.Grow(len(content))
		cursor := 0
		for _, idx := range matches {
			start, end := idx[0], idx[1]
			cacheKind := content[idx[2]:idx[3]]
			scope := content[idx[4]:idx[5]]
			filename := content[idx[6]:idx[7]]
			rawSpec := content[start:end]
			rebound, updated, resolveErr := resolveSealedCacheMatch(cacheKind, scope, filename, rawSpec, ".modules.yaml:"+filename, resolveRealCacheRoot)
			if resolveErr != nil {
				return resolveErr
			}
			out.WriteString(content[cursor:start])
			out.WriteString(rebound)
			cursor = end
			if updated {
				changed = true
			}
		}
		out.WriteString(content[cursor:])
		content = out.String()
	}

	if !changed {
		return nil
	}
	return writeHostFileAtomic(modulesPath, []byte(content), 0o644)
}

func rebindClonedPnpmWorkspaceYAML(activePlatformRoot string, resolveRealCacheRoot func(string) (string, bool, error)) error {
	workspacePath := filepath.Join(activePlatformRoot, "pnpm-workspace.yaml")
	raw, err := os.ReadFile(workspacePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", workspacePath, err)
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("decode %s: %w", workspacePath, err)
	}
	if len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return nil
	}
	rootMap := doc.Content[0]
	var overridesNode *yaml.Node
	for i := 0; i+1 < len(rootMap.Content); i += 2 {
		if rootMap.Content[i].Value == "overrides" {
			overridesNode = rootMap.Content[i+1]
			break
		}
	}
	if overridesNode == nil || overridesNode.Kind != yaml.MappingNode {
		return nil
	}

	changed := false
	for i := 0; i+1 < len(overridesNode.Content); i += 2 {
		keyNode := overridesNode.Content[i]
		valNode := overridesNode.Content[i+1]
		if valNode.Kind != yaml.ScalarNode {
			continue
		}
		rebound, updated, resolveErr := resolveSealedCacheSpec(valNode.Value, keyNode.Value, resolveRealCacheRoot)
		if resolveErr != nil {
			return resolveErr
		}
		if updated {
			valNode.Value = rebound
			changed = true
		}
	}
	if !changed {
		return nil
	}

	encoded, err := yaml.Marshal(&doc)
	if err != nil {
		return fmt.Errorf("encode %s: %w", workspacePath, err)
	}
	return writeHostFileAtomic(workspacePath, encoded, 0o644)
}

func rebindClonedPackageJSON(activePlatformRoot string, resolveRealCacheRoot func(string) (string, bool, error)) error {
	pkgPath := filepath.Join(activePlatformRoot, "package.json")
	raw, err := os.ReadFile(pkgPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", pkgPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("decode %s: %w", pkgPath, err)
	}
	changed := false
	for _, section := range []string{"dependencies", "kbCreatePlatformRuntimeProviders"} {
		entries, ok := doc[section].(map[string]any)
		if !ok {
			continue
		}
		for pkgName, rawVal := range entries {
			spec, ok := rawVal.(string)
			if !ok {
				continue
			}
			rebound, updated, resolveErr := resolveSealedCacheSpec(spec, pkgName, resolveRealCacheRoot)
			if resolveErr != nil {
				return resolveErr
			}
			if updated {
				entries[pkgName] = rebound
				changed = true
			}
		}
	}
	if !changed {
		return nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		return fmt.Errorf("encode %s: %w", pkgPath, err)
	}
	return writeHostFileAtomic(pkgPath, buf.Bytes(), 0o644)
}

func rebindClonedPnpmLock(activePlatformRoot string, resolveRealCacheRoot func(string) (string, bool, error)) error {
	lockPath := filepath.Join(activePlatformRoot, "pnpm-lock.yaml")
	raw, err := os.ReadFile(lockPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", lockPath, err)
	}
	content := string(raw)
	matches := sealedCacheSpecInlineRe.FindAllStringSubmatchIndex(content, -1)
	if len(matches) == 0 {
		return nil
	}
	var out strings.Builder
	out.Grow(len(content))
	cursor := 0
	changed := false
	for _, idx := range matches {
		start, end := idx[0], idx[1]
		cacheKind := content[idx[2]:idx[3]]
		scope := content[idx[4]:idx[5]]
		filename := content[idx[6]:idx[7]]
		rawSpec := content[start:end]
		rebound, updated, resolveErr := resolveSealedCacheMatch(cacheKind, scope, filename, rawSpec, "pnpm-lock.yaml:"+filename, resolveRealCacheRoot)
		if resolveErr != nil {
			return resolveErr
		}
		out.WriteString(content[cursor:start])
		out.WriteString(rebound)
		cursor = end
		if updated {
			changed = true
		}
	}
	if !changed {
		return nil
	}
	out.WriteString(content[cursor:])
	return writeHostFileAtomic(lockPath, []byte(out.String()), 0o644)
}

// rebindClonedNpmrc updates loopback registry= and @kb-labs:registry= lines in
// a disposable snapshot clone's .npmrc so pnpm reaches the shard-local
// candidate registry instead of a stale ephemeral port baked into the base
// snapshot. Non-loopback URLs, other scoped registries, comments, and unrelated
// options are left untouched.
func rebindClonedNpmrc(activePlatformRoot, registryURL string) error {
	parsedTarget, err := url.Parse(strings.TrimSpace(registryURL))
	if err != nil || (parsedTarget.Scheme != "http" && parsedTarget.Scheme != "https") || parsedTarget.Host == "" {
		return fmt.Errorf("invalid KB_TEST_REGISTRY_URL %q", registryURL)
	}
	targetBase := strings.TrimRight(parsedTarget.String(), "/")
	npmrcPath := filepath.Join(activePlatformRoot, ".npmrc")
	raw, err := os.ReadFile(npmrcPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", npmrcPath, err)
	}
	lines := strings.Split(string(raw), "\n")
	changed := false
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, ";") {
			continue
		}
		key, val, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		cleanKey := strings.TrimSpace(key)
		if cleanKey != "registry" && cleanKey != "@kb-labs:registry" {
			continue
		}
		if !isLoopbackHTTPURL(val) {
			continue
		}
		reboundVal := strings.TrimRight(targetBase, "/")
		if strings.TrimSpace(val) != reboundVal && strings.TrimRight(strings.TrimSpace(val), "/") != reboundVal {
			lines[i] = key + "=" + reboundVal
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return writeHostFileAtomic(npmrcPath, []byte(strings.Join(lines, "\n")), 0o600)
}

func rebindClonedGatewayConfigFile(cfgPath, baseURL string, port int) error {
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", cfgPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		if strings.HasSuffix(strings.ToLower(cfgPath), ".jsonc") {
			return nil
		}
		return fmt.Errorf("decode %s: %w", cfgPath, err)
	}
	changed := false
	if platformCfg, ok := doc["platform"].(map[string]any); ok {
		if adapterOpts, ok := platformCfg["adapterOptions"].(map[string]any); ok {
			if transport, ok := adapterOpts["serviceTransport"].(map[string]any); ok {
				if services, ok := transport["services"].(map[string]any); ok {
					if gateway, ok := services["gateway"].(map[string]any); ok {
						gateway["url"] = baseURL
						changed = true
					}
				}
			}
		}
	}
	if gatewayCfg, ok := doc["gateway"].(map[string]any); ok {
		if _, hasPort := gatewayCfg["port"]; hasPort {
			gatewayCfg["port"] = port
			changed = true
		}
		if _, hasURL := gatewayCfg["url"]; hasURL {
			gatewayCfg["url"] = baseURL
			changed = true
		}
	}
	if !changed {
		return nil
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", cfgPath, err)
	}
	encoded = append(encoded, '\n')
	if err := writeHostFileAtomic(cfgPath, encoded, 0o600); err != nil {
		return fmt.Errorf("replace %s: %w", cfgPath, err)
	}
	return nil
}

const (
	// CandidateSnapshotMarkerFile is written under the snapshot's shared state
	// directory by kb-journey-create-base-snapshot.sh for release-candidate npm
	// fixture bundles.
	CandidateSnapshotMarkerFile = "journey-candidate-snapshot.json"
	// CandidateSnapshotMarkerSchema identifies the candidate provenance marker.
	CandidateSnapshotMarkerSchema = "kb.journey-candidate-snapshot/v1"
)

type candidateSnapshotMarker struct {
	Schema           string `json:"schema"`
	NpmCandidateOnly bool   `json:"npmCandidateOnly"`
}

func hasCandidateSnapshotMarker(sharedStateDir string) bool {
	markerPath := filepath.Join(sharedStateDir, CandidateSnapshotMarkerFile)
	raw, err := os.ReadFile(markerPath)
	if err != nil {
		return false
	}
	var marker candidateSnapshotMarker
	if err := json.Unmarshal(raw, &marker); err != nil {
		return false
	}
	return marker.Schema == CandidateSnapshotMarkerSchema && marker.NpmCandidateOnly
}

// rebindClonedMarketplaceSources updates loopback npm/registry URLs in a
// disposable snapshot clone's marketplace.sources to registryURL so isolated
// shards reach the shard-local candidate registry instead of a dead ephemeral
// port baked during base snapshot creation. Only when allowCandidateNpmOnly is
// true, the snapshot carries the explicit candidate provenance marker, and both
// registryURL and an existing npm source are loopback HTTP URLs is the
// canonical production Registry (https://api.kblabs.ru/api/v1/registry) dropped.
// Non-loopback npm URLs, custom Registry endpoints, Registry-dependent journeys,
// and non-candidate snapshots are left untouched.
func rebindClonedMarketplaceSources(platformRoot, activePlatformRoot, registryURL string, allowCandidateNpmOnly bool) error {
	parsedTarget, err := url.Parse(strings.TrimSpace(registryURL))
	if err != nil || (parsedTarget.Scheme != "http" && parsedTarget.Scheme != "https") || parsedTarget.Host == "" {
		return fmt.Errorf("invalid KB_TEST_REGISTRY_URL %q", registryURL)
	}
	targetBase := strings.TrimRight(parsedTarget.String(), "/")
	sharedStateDir := filepath.Join(platformRoot, "state")
	if layout, err := versionroot.ForPlatformPath(platformRoot); err == nil {
		sharedStateDir = layout.SharedStateDir()
	}
	dropCanonicalProdRegistry := allowCandidateNpmOnly && hasCandidateSnapshotMarker(sharedStateDir)
	candidates := []string{
		filepath.Join(activePlatformRoot, contracts.GeneratedRuntimeConfigPath()),
		filepath.Join(sharedStateDir, "kb.config.jsonc"),
		filepath.Join(sharedStateDir, "kb.config.json"),
	}
	seen := make(map[string]bool, len(candidates))
	for _, cfgPath := range candidates {
		cleaned := filepath.Clean(cfgPath)
		if seen[cleaned] {
			continue
		}
		seen[cleaned] = true
		if err := rebindClonedMarketplaceConfigFile(cleaned, targetBase, dropCanonicalProdRegistry); err != nil {
			return err
		}
	}
	return nil
}

func rebindClonedMarketplaceConfigFile(cfgPath, targetBase string, allowDropCanonicalProdRegistry bool) error {
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read %s: %w", cfgPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		if strings.HasSuffix(strings.ToLower(cfgPath), ".jsonc") {
			return nil
		}
		return fmt.Errorf("decode %s: %w", cfgPath, err)
	}
	marketplaceCfg, ok := doc["marketplace"].(map[string]any)
	if !ok {
		return nil
	}
	sources, ok := marketplaceCfg["sources"].([]any)
	if !ok {
		return nil
	}
	targetIsLoopback := isLoopbackHTTPURL(targetBase)
	hasLoopbackNpm := false
	for _, item := range sources {
		src, ok := item.(map[string]any)
		if !ok {
			continue
		}
		kind, _ := src["kind"].(string)
		rawURL, _ := src["url"].(string)
		if kind == "npm" && isLoopbackHTTPURL(rawURL) {
			hasLoopbackNpm = true
			break
		}
	}
	dropDefaultProdRegistry := allowDropCanonicalProdRegistry && targetIsLoopback && hasLoopbackNpm
	updated := make([]any, 0, len(sources))
	changed := false
	for _, item := range sources {
		src, ok := item.(map[string]any)
		if !ok {
			updated = append(updated, item)
			continue
		}
		kind, _ := src["kind"].(string)
		rawURL, _ := src["url"].(string)
		if dropDefaultProdRegistry && kind == "registry" && isDefaultProductionRegistryURL(rawURL) {
			changed = true
			continue
		}
		if kind != "npm" && kind != "registry" {
			updated = append(updated, item)
			continue
		}
		if !isLoopbackHTTPURL(rawURL) {
			updated = append(updated, item)
			continue
		}
		trimmed := strings.TrimRight(strings.TrimSpace(rawURL), "/")
		if trimmed != targetBase {
			src["url"] = targetBase
			changed = true
		}
		updated = append(updated, item)
	}
	if !changed {
		return nil
	}
	marketplaceCfg["sources"] = updated
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode %s: %w", cfgPath, err)
	}
	encoded = append(encoded, '\n')
	if err := writeHostFileAtomic(cfgPath, encoded, 0o600); err != nil {
		return fmt.Errorf("replace %s: %w", cfgPath, err)
	}
	return nil
}

func isDefaultProductionRegistryURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" {
		return false
	}
	if !strings.EqualFold(u.Hostname(), "api.kblabs.ru") {
		return false
	}
	if port := u.Port(); port != "" && port != "443" {
		return false
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	return strings.TrimRight(u.Path, "/") == "/api/v1/registry"
}

func isLoopbackHTTPURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "http" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return host == "127.0.0.1" || host == "localhost"
}

func resolveKBCreateBinary(installRoot string, envMap map[string]string) string {
	candidates := []string{
		strings.TrimSpace(envMap["KB_CREATE_BIN"]),
		strings.TrimSpace(os.Getenv("KB_CREATE_BIN")),
		filepath.Join(installRoot, "bin", "kb-create"),
	}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() {
			return c
		}
	}
	if found, err := exec.LookPath("kb-create"); err == nil {
		return found
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// readAndRebindInstallReceipt reads installationId from the active receipt at
// <platformRoot>/.kb/v2/receipt.json (matching core/platform's
// readInstalledPlatformIdentity). When rebind is true (disposable snapshot
// clones only), it atomically updates verification.hostHealthUrl to baseURL +
// "/health" so child CLI processes route to the isolated port without mutating
// the source snapshot.
func readAndRebindInstallReceipt(platformRoot, baseURL string, rebind bool) (string, error) {
	receiptPath := filepath.Join(platformRoot, ".kb", "v2", "receipt.json")
	raw, err := os.ReadFile(receiptPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", fmt.Errorf("read %s: %w", receiptPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return "", fmt.Errorf("decode %s: %w", receiptPath, err)
	}
	installationID, _ := doc["installationId"].(string)
	installationID = strings.TrimSpace(installationID)

	if rebind {
		if verification, ok := doc["verification"].(map[string]any); ok {
			verification["hostHealthUrl"] = strings.TrimRight(baseURL, "/") + "/health"
			encoded, err := json.MarshalIndent(doc, "", "  ")
			if err != nil {
				return "", fmt.Errorf("encode %s: %w", receiptPath, err)
			}
			encoded = append(encoded, '\n')
			if err := writeHostFileAtomic(receiptPath, encoded, 0o644); err != nil {
				return "", fmt.Errorf("write %s: %w", receiptPath, err)
			}
		}
	}
	return installationID, nil
}

func randomHexSecret(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate random secret: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func applyGatewayIdentityAndSecrets(env, overlay map[string]string, installationID string) error {
	if _, explicitlySet := overlay["KB_INSTALLATION_ID"]; !explicitlySet && installationID != "" {
		env["KB_INSTALLATION_ID"] = installationID
	}
	for _, key := range []string{"GATEWAY_JWT_SECRET", "GATEWAY_INTERNAL_SECRET"} {
		if _, explicitlySet := overlay[key]; explicitlySet {
			continue
		}
		if strings.TrimSpace(env[key]) != "" {
			continue
		}
		secret, err := randomHexSecret(32)
		if err != nil {
			return fmt.Errorf("provision %s: %w", key, err)
		}
		env[key] = secret
	}
	return nil
}

func buildManagedEnvMap(
	installRoot, platformRoot, kbHome, xdgDataHome string,
	ports []int,
	baseURL, gatewayURL string,
	extraPATH []string,
	overlay map[string]string,
) map[string]string {
	env := make(map[string]string)
	for _, key := range []string{"HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TERM", "SYSTEMROOT"} {
		if v, ok := os.LookupEnv(key); ok {
			env[key] = v
		}
	}
	for _, key := range []string{"PLAYWRIGHT_BROWSERS_PATH", "NODE_PATH", "STUDIO_URL", "KB_STUDIO_URL", "STUDIO_PORT", "KB_STUDIO_PORT", "KB_TEST_REGISTRY_URL", "NPM_CONFIG_REGISTRY", "KB_CANDIDATE_COMMIT_VERSION", "KB_CANDIDATE_COMMIT_INTEGRITY"} {
		if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
			env[key] = v
		}
	}
	env[contracts.KBHomeEnv] = kbHome
	env["XDG_DATA_HOME"] = xdgDataHome
	env["KB_PLATFORM_ROOT"] = platformRoot
	env["KB_BASE_URL"] = baseURL
	env["KB_GATEWAY_URL"] = gatewayURL
	if strings.TrimSpace(gatewayURL) != "" {
		env["GATEWAY_URL"] = gatewayURL
	}
	if len(ports) >= 1 {
		hostPort := strconv.Itoa(ports[0])
		env["KB_HOST_PORT"] = hostPort
		env["PORT"] = hostPort
		env["GATEWAY_PORT"] = hostPort
		env["KB_GATEWAY_PORT"] = hostPort
		env["GATEWAY_HOST"] = "127.0.0.1"
	}
	if len(ports) >= 3 {
		studioPort := strconv.Itoa(ports[2])
		env["KB_STUDIO_PORT"] = studioPort
		env["STUDIO_URL"] = fmt.Sprintf("http://127.0.0.1:%d", ports[2])
	}

	pathParts := make([]string, 0, len(extraPATH)+2)
	for _, p := range extraPATH {
		if strings.TrimSpace(p) != "" {
			pathParts = append(pathParts, p)
		}
	}
	if _, statErr := os.Stat(filepath.Join(installRoot, "bin", "kb-create")); statErr == nil {
		pathParts = append(pathParts, filepath.Join(installRoot, "bin"))
	}
	pathParts = append(pathParts, filepath.Join(installRoot, "current", ".kb", "v2", "bin"))
	if sysPath := os.Getenv("PATH"); sysPath != "" {
		pathParts = append(pathParts, sysPath)
	}
	env["PATH"] = strings.Join(pathParts, string(os.PathListSeparator))

	for k, v := range overlay {
		env[k] = v
	}
	syncDerivedURLs(env, overlay)
	return env
}

func syncDerivedURLs(env, overlay map[string]string) {
	if gw := strings.TrimSpace(env["KB_GATEWAY_URL"]); gw != "" {
		_, overlaySetGatewayURL := overlay["GATEWAY_URL"]
		_, overlaySetKBGatewayURL := overlay["KB_GATEWAY_URL"]
		if strings.TrimSpace(env["GATEWAY_URL"]) == "" || (overlaySetKBGatewayURL && !overlaySetGatewayURL) {
			env["GATEWAY_URL"] = gw
		}
	}
	if strings.TrimSpace(env["STUDIO_URL"]) == "" {
		if studioURL := strings.TrimSpace(env["KB_STUDIO_URL"]); studioURL != "" {
			env["STUDIO_URL"] = studioURL
		} else if portStr := firstValidPort(env["STUDIO_PORT"], env["KB_STUDIO_PORT"]); portStr != "" {
			env["STUDIO_URL"] = "http://127.0.0.1:" + portStr
		}
	}
}

func firstValidPort(candidates ...string) string {
	for _, raw := range candidates {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if p, err := strconv.Atoi(trimmed); err == nil && p > 0 && p <= 65535 {
			return strconv.Itoa(p)
		}
	}
	return ""
}

func rewriteHealthURL(baseURL, specHealthURL string) string {
	base, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || base.Scheme == "" || base.Host == "" {
		return specHealthURL
	}
	su, err := url.Parse(strings.TrimSpace(specHealthURL))
	if err != nil {
		return base.String() + "/health"
	}
	out := &url.URL{
		Scheme:   base.Scheme,
		Host:     base.Host,
		Path:     su.Path,
		RawPath:  su.RawPath,
		RawQuery: su.RawQuery,
		Fragment: su.Fragment,
	}
	if out.Path == "" {
		out.Path = "/health"
	}
	return out.String()
}

func cloneSnapshotDir(ctx context.Context, srcDir, dstDir, manifestPath string) (string, error) {
	siblingManifest := srcDir + ".manifest.json"
	if m, err := snapshot.ReadManifest(siblingManifest); err == nil && m.Format == snapshot.FormatCoW {
		if _, err := snapshot.RestoreCoW(ctx, srcDir, siblingManifest, dstDir, snapshot.Options{}); err == nil {
			return ProvisionModeCoWRestore, nil
		} else if !errors.Is(err, snapshot.ErrCoWUnsupported) {
			return "", err
		}
	} else {
		if _, err := snapshot.CreateCoW(ctx, srcDir, dstDir, manifestPath, snapshot.Options{FallbackToTarZst: false}); err == nil {
			return ProvisionModeCoW, nil
		} else if !errors.Is(err, snapshot.ErrCoWUnsupported) {
			return "", err
		}
	}
	if err := copyDirStrippingVolatile(srcDir, dstDir); err != nil {
		return "", err
	}
	return ProvisionModeCopyFallback, nil
}

func copyDirStrippingVolatile(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o750); err != nil {
		return err
	}
	return filepath.WalkDir(srcDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcDir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if snapshot.ShouldStrip(relSlash, info.Mode()) {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dstDir, rel)
		switch {
		case info.IsDir():
			return os.MkdirAll(target, info.Mode().Perm()|0o700)
		case info.Mode()&os.ModeSymlink != 0:
			linkTarget, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return err
			}
			return os.Symlink(linkTarget, target)
		case info.Mode().IsRegular():
			if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
				return err
			}
			in, err := os.Open(path)
			if err != nil {
				return err
			}
			defer in.Close()
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, in); err != nil {
				_ = out.Close()
				return err
			}
			return out.Close()
		default:
			return nil
		}
	})
}

func readLogTail(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() == 0 {
		return ""
	}
	if info.Size() > maxBytes {
		if _, err := f.Seek(info.Size()-maxBytes, io.SeekStart); err != nil {
			return ""
		}
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func writeHostFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := errors.Join(tmp.Sync(), tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
