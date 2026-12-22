package clitest

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// Fault configures an isolated environment or fault injection on a Sandbox.
type Fault func(*sandboxConfig) error

type sandboxConfig struct {
	missingTools    []string
	fakeNodeVersion string
	readOnlyHome    bool
	occupiedPort    bool
	httpProxy       bool
	proxyHandler    http.Handler
	faultyRegistry  bool
	registryHandler http.Handler
}

// MissingTool hides name from the sandbox PATH so looking it up fails.
func MissingTool(name string) Fault {
	return func(cfg *sandboxConfig) error {
		if strings.TrimSpace(name) == "" {
			return errors.New("clitest MissingTool: tool name must not be empty")
		}
		cfg.missingTools = append(cfg.missingTools, name)
		return nil
	}
}

// FakeNodeVersion places a node shim in the sandbox bin directory reporting
// version for -v, --version, and -p process.version.
func FakeNodeVersion(version string) Fault {
	return func(cfg *sandboxConfig) error {
		if strings.TrimSpace(version) == "" {
			return errors.New("clitest FakeNodeVersion: version must not be empty")
		}
		cfg.fakeNodeVersion = version
		return nil
	}
}

// ReadOnlyHome makes the sandbox HOME directory read-only and verifies that
// writes fail under the executing UID.
func ReadOnlyHome() Fault {
	return func(cfg *sandboxConfig) error {
		cfg.readOnlyHome = true
		return nil
	}
}

// OccupiedPort holds a real TCP listener open on 127.0.0.1 until Close and
// exposes its port via Sandbox.OccupiedPort and KB_TEST_OCCUPIED_PORT.
func OccupiedPort() Fault {
	return func(cfg *sandboxConfig) error {
		cfg.occupiedPort = true
		return nil
	}
}

// HTTPProxy starts a real HTTP server configured as HTTP_PROXY / HTTPS_PROXY.
// If handler is nil, all requests receive 502 Bad Gateway.
func HTTPProxy(handler http.Handler) Fault {
	return func(cfg *sandboxConfig) error {
		cfg.httpProxy = true
		cfg.proxyHandler = handler
		return nil
	}
}

// FaultyRegistry starts a real HTTP server exposed via npm_config_registry and
// KB_TEST_REGISTRY_URL. If handler is nil, all requests receive 503 Service Unavailable.
func FaultyRegistry(handler http.Handler) Fault {
	return func(cfg *sandboxConfig) error {
		cfg.faultyRegistry = true
		cfg.registryHandler = handler
		return nil
	}
}

// Sandbox provides an isolated filesystem root, clean environment variables,
// controlled PATH, and optional real fault injectors for CLI tests.
type Sandbox struct {
	root         string
	ownsRoot     bool
	home         string
	binDir       string
	env          map[string]string
	readOnlyHome bool
	listener     net.Listener
	occupiedPort int
	proxy        *httptest.Server
	registry     *httptest.Server
	closeOnce    sync.Once
}

// NewSandbox creates an isolated sandbox under parent (or a short temp dir if
// parent is empty). The root path is canonicalized with EvalSymlinks.
func NewSandbox(parent string, faults ...Fault) (*Sandbox, error) {
	var cfg sandboxConfig
	for _, fault := range faults {
		if fault == nil {
			continue
		}
		if err := fault(&cfg); err != nil {
			return nil, err
		}
	}

	rawRoot, err := os.MkdirTemp(parent, "kbt-*")
	if err != nil {
		return nil, fmt.Errorf("clitest NewSandbox temp dir: %w", err)
	}
	root, err := filepath.EvalSymlinks(rawRoot)
	if err != nil {
		_ = os.RemoveAll(rawRoot)
		return nil, fmt.Errorf("clitest NewSandbox EvalSymlinks: %w", err)
	}

	s := &Sandbox{
		root:     root,
		ownsRoot: true,
		home:     filepath.Join(root, "home"),
		binDir:   filepath.Join(root, "bin"),
	}
	cleanupOnErr := func(cause error) (*Sandbox, error) {
		_ = s.Close()
		return nil, cause
	}

	xdgBase := filepath.Join(root, "xdg")
	dirs := []string{
		s.home,
		s.binDir,
		filepath.Join(xdgBase, "config"),
		filepath.Join(xdgBase, "data"),
		filepath.Join(xdgBase, "state"),
		filepath.Join(xdgBase, "cache"),
		filepath.Join(root, "kb-home"),
		filepath.Join(root, "tmp"),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return cleanupOnErr(fmt.Errorf("clitest NewSandbox mkdir %s: %w", dir, err))
		}
	}

	basePath := os.Getenv("PATH")
	controlledPath, err := buildControlledPATH(root, s.binDir, basePath, cfg.missingTools)
	if err != nil {
		return cleanupOnErr(err)
	}

	s.env = map[string]string{
		"HOME":            s.home,
		"XDG_CONFIG_HOME": filepath.Join(xdgBase, "config"),
		"XDG_DATA_HOME":   filepath.Join(xdgBase, "data"),
		"XDG_STATE_HOME":  filepath.Join(xdgBase, "state"),
		"XDG_CACHE_HOME":  filepath.Join(xdgBase, "cache"),
		"KB_HOME":         filepath.Join(root, "kb-home"),
		"TMPDIR":          filepath.Join(root, "tmp"),
		"PATH":            controlledPath,
		"TERM":            "xterm-256color",
		"LANG":            "C.UTF-8",
	}

	if cfg.fakeNodeVersion != "" {
		if err := installFakeNode(s.binDir, cfg.fakeNodeVersion); err != nil {
			return cleanupOnErr(err)
		}
	}

	if cfg.occupiedPort {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return cleanupOnErr(fmt.Errorf("clitest OccupiedPort listen: %w", err))
		}
		s.listener = ln
		s.occupiedPort = ln.Addr().(*net.TCPAddr).Port
		s.env["KB_TEST_OCCUPIED_PORT"] = strconv.Itoa(s.occupiedPort)
	}

	if cfg.httpProxy {
		handler := cfg.proxyHandler
		if handler == nil {
			handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				http.Error(w, "proxy fault", http.StatusBadGateway)
			})
		}
		s.proxy = httptest.NewServer(handler)
		s.env["HTTP_PROXY"] = s.proxy.URL
		s.env["HTTPS_PROXY"] = s.proxy.URL
		s.env["http_proxy"] = s.proxy.URL
		s.env["https_proxy"] = s.proxy.URL
		s.env["NO_PROXY"] = ""
	}

	if cfg.faultyRegistry {
		handler := cfg.registryHandler
		if handler == nil {
			handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				http.Error(w, "registry unavailable", http.StatusServiceUnavailable)
			})
		}
		s.registry = httptest.NewServer(handler)
		s.env["KB_TEST_REGISTRY_URL"] = s.registry.URL
		s.env["npm_config_registry"] = s.registry.URL
	}

	if cfg.readOnlyHome {
		if err := enforceReadOnlyDir(s.home); err != nil {
			return cleanupOnErr(err)
		}
		s.readOnlyHome = true
	}

	for _, tool := range cfg.missingTools {
		if found, err := lookPathIn(tool, s.env["PATH"]); err == nil {
			return cleanupOnErr(fmt.Errorf("clitest MissingTool(%q): still resolved to %s", tool, found))
		}
	}

	return s, nil
}

// Command builds a Command configured with the sandbox directory and complete
// isolated environment map.
func (s *Sandbox) Command(path string, args ...string) Command {
	envCopy := make(map[string]string, len(s.env))
	for k, v := range s.env {
		envCopy[k] = v
	}
	return Command{
		Path: path,
		Args: append([]string(nil), args...),
		Dir:  s.root,
		Env:  envCopy,
	}
}

// Root returns the canonicalized sandbox root directory.
func (s *Sandbox) Root() string { return s.root }

// Home returns the isolated HOME directory inside the sandbox.
func (s *Sandbox) Home() string { return s.home }

// Env returns a copy of the sandbox's complete environment map.
func (s *Sandbox) Env() map[string]string {
	out := make(map[string]string, len(s.env))
	for k, v := range s.env {
		out[k] = v
	}
	return out
}

// OccupiedPort returns the bound localhost port when OccupiedPort() was enabled.
func (s *Sandbox) OccupiedPort() int { return s.occupiedPort }

// ProxyURL returns the fault proxy URL when HTTPProxy(...) was enabled.
func (s *Sandbox) ProxyURL() string {
	if s.proxy == nil {
		return ""
	}
	return s.proxy.URL
}

// RegistryURL returns the faulty registry URL when FaultyRegistry(...) was enabled.
func (s *Sandbox) RegistryURL() string {
	if s.registry == nil {
		return ""
	}
	return s.registry.URL
}

// Close shuts down fault listeners/servers, restores HOME permissions, and
// removes the temporary sandbox root. It is idempotent.
func (s *Sandbox) Close() error {
	var closeErr error
	s.closeOnce.Do(func() {
		if s.listener != nil {
			if err := s.listener.Close(); err != nil && closeErr == nil {
				closeErr = err
			}
		}
		if s.proxy != nil {
			s.proxy.Close()
		}
		if s.registry != nil {
			s.registry.Close()
		}
		if s.readOnlyHome && s.home != "" {
			_ = os.Chmod(s.home, 0o755)
		}
		if s.ownsRoot && s.root != "" {
			if err := os.RemoveAll(s.root); err != nil && closeErr == nil {
				closeErr = err
			}
		}
	})
	return closeErr
}

func buildControlledPATH(root, binDir, basePath string, missingTools []string) (string, error) {
	missing := make(map[string]struct{}, len(missingTools))
	for _, tool := range missingTools {
		missing[tool] = struct{}{}
	}
	parts := []string{binDir}
	seenDirs := map[string]struct{}{binDir: {}}
	shadowIdx := 0

	for _, dir := range filepath.SplitList(basePath) {
		if dir == "" {
			continue
		}
		if _, dup := seenDirs[dir]; dup {
			continue
		}
		seenDirs[dir] = struct{}{}

		if len(missing) == 0 || !dirContainsAny(dir, missing) {
			parts = append(parts, dir)
			continue
		}

		// Mirror the directory with symlinks excluding hidden tools so sibling
		// executables (e.g. node alongside pnpm in Homebrew) remain usable.
		shadowDir := filepath.Join(root, "shadow", strconv.Itoa(shadowIdx))
		shadowIdx++
		if err := os.MkdirAll(shadowDir, 0o755); err != nil {
			return "", fmt.Errorf("clitest MissingTool shadow dir: %w", err)
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if _, hide := missing[entry.Name()]; hide {
				continue
			}
			src := filepath.Join(dir, entry.Name())
			dst := filepath.Join(shadowDir, entry.Name())
			_ = os.Symlink(src, dst)
		}
		parts = append(parts, shadowDir)
	}
	return strings.Join(parts, string(filepath.ListSeparator)), nil
}

func dirContainsAny(dir string, names map[string]struct{}) bool {
	for name := range names {
		if _, err := os.Lstat(filepath.Join(dir, name)); err == nil {
			return true
		}
	}
	return false
}

func installFakeNode(binDir, version string) error {
	normalized := strings.TrimSpace(version)
	if !strings.HasPrefix(normalized, "v") {
		normalized = "v" + normalized
	}
	quoted := "'" + strings.ReplaceAll(normalized, "'", "'\"'\"'") + "'"
	script := fmt.Sprintf("#!/bin/sh\ncase \"$1\" in\n  -v|--version|-p) printf '%%s\\n' %s ;;\n  *) printf 'fake-node %%s\\n' %s ;;\nesac\n", quoted, quoted)
	nodePath := filepath.Join(binDir, "node")
	if err := os.WriteFile(nodePath, []byte(script), 0o755); err != nil {
		return fmt.Errorf("clitest FakeNodeVersion write shim: %w", err)
	}
	return nil
}

func enforceReadOnlyDir(dir string) error {
	if err := os.Chmod(dir, 0o555); err != nil {
		return fmt.Errorf("clitest ReadOnlyHome chmod: %w", err)
	}
	probe := filepath.Join(dir, ".ro-probe")
	f, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err == nil {
		_ = f.Close()
		_ = os.Remove(probe)
		_ = os.Chmod(dir, 0o755)
		return errors.New("clitest ReadOnlyHome: directory remained writable under executing UID")
	}
	return nil
}
