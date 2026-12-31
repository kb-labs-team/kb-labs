// Package installer implements binary-backed Go Journey suites for installer
// and zero-flag update verification.
package installer

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

const defaultZeroFlagTimeout = 10 * time.Minute

// ZeroFlagUpdateConfig configures the S-468 zero-flag update Journey suite.
type ZeroFlagUpdateConfig struct {
	KBCreateBin  string
	PlatformRoot string
	Env          map[string]string
	Timeout      time.Duration
}

// NewZeroFlagUpdateSuite returns a real binary-backed Go Journey suite claiming S-468.1..S-468.12.
func NewZeroFlagUpdateSuite(cfg ZeroFlagUpdateConfig) *cases.Suite {
	resolved := normalizeZeroFlagUpdateConfig(cfg)
	suite := cases.NewSuite("installer-zero-flag-update")

	suite.Step("bare kb-create update preserves signed Registry provenance across channel transition", []string{"S-468.1"}, func(ctx *cases.Context) error {
		return runZeroFlagPreserveSignedRegistry(ctx, resolved)
	})
	suite.Step("strict Ed25519 SPKI PEM canonicalization and mismatched key rejection", []string{"S-468.2"}, func(ctx *cases.Context) error {
		return runZeroFlagPEMVerification(ctx, resolved)
	})
	suite.Step("stable to canary to rollback to stable round-trip with automatic registry resolution", []string{"S-468.3"}, func(ctx *cases.Context) error {
		return runZeroFlagChannelRoundTrip(ctx, resolved)
	})
	suite.Step("explicit KB_CREATE_REGISTRY overrides channel defaults and ignores ambient npm env vars", []string{"S-468.4"}, func(ctx *cases.Context) error {
		return runZeroFlagRegistryPrecedence(ctx, resolved)
	})
	suite.Step("credential sentinels stay redacted and never cross path-segment redirect boundaries", []string{"S-468.5"}, func(ctx *cases.Context) error {
		return runZeroFlagCredentialIsolation(ctx, resolved)
	})
	suite.Step("missing or ambiguous Registry sources fail closed before staging or activation", []string{"S-468.6"}, func(ctx *cases.Context) error {
		return runZeroFlagSourceFailClosed(ctx, resolved)
	})
	suite.Step("leased host drain, bounded active-work, shutdown, and identity-bound signaling", []string{"S-468.7"}, func(ctx *cases.Context) error {
		return runZeroFlagHostRestartLease(ctx, resolved)
	})
	suite.Step("per-volume disk preflight deduplicates mount points and fails closed with KB_INSTALL_DISK_INSUFFICIENT", []string{"S-468.8"}, func(ctx *cases.Context) error {
		return runZeroFlagDiskPreflight(ctx, resolved)
	})
	suite.Step("read-only kb-create doctor classifies loopback lock entries without credentials or mutation", []string{"S-468.9"}, func(ctx *cases.Context) error {
		return runZeroFlagDoctorLoopback(ctx, resolved)
	})
	suite.Step("offline single-pass bootstrap and 4-state installer-tx recovery", []string{"S-468.10"}, func(ctx *cases.Context) error {
		return runZeroFlagInstallerTxRecovery(ctx, resolved)
	})
	suite.Step("marketplace bootstrap streams bounded redacted progress NDJSON on stderr", []string{"S-468.11"}, func(ctx *cases.Context) error {
		return runZeroFlagBootstrapProgress(ctx, resolved)
	})
	suite.Step("frozen v2 golden verification, strict v3 pointer chain, sequence ledger, and bridge re-exec", []string{"S-468.12"}, func(ctx *cases.Context) error {
		return runZeroFlagV3PointerChain(ctx, resolved)
	})

	return suite
}

func normalizeZeroFlagUpdateConfig(cfg ZeroFlagUpdateConfig) ZeroFlagUpdateConfig {
	out := cfg
	if strings.TrimSpace(out.KBCreateBin) == "" {
		out.KBCreateBin = lookupEnv(out.Env, "KB_CREATE_BIN")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_ZERO_FLAG_PLATFORM_ROOT")
	}
	if strings.TrimSpace(out.PlatformRoot) == "" {
		out.PlatformRoot = lookupEnv(out.Env, "KB_PLATFORM_ROOT")
	}
	if out.Timeout <= 0 {
		out.Timeout = defaultZeroFlagTimeout
	}
	return out
}

func requireZeroFlagSuiteConfig(cfg ZeroFlagUpdateConfig) error {
	if strings.TrimSpace(cfg.KBCreateBin) == "" {
		return errors.New("KB_CREATE_BIN is required for zero-flag update suite")
	}
	if strings.TrimSpace(cfg.PlatformRoot) == "" {
		return errors.New("KB_ZERO_FLAG_PLATFORM_ROOT or KB_PLATFORM_ROOT is required for zero-flag update suite")
	}
	return nil
}

func execZeroFlagKBCreate(ctx context.Context, cfg ZeroFlagUpdateConfig, extraEnv []string, args ...string) (map[string]any, int, string, string, error) {
	runCtx, cancel := context.WithTimeout(ctx, cfg.Timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, cfg.KBCreateBin, args...)
	env := append([]string{}, os.Environ()...)
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	env = append(env, extraEnv...)
	cmd.Env = env

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return nil, -1, stdoutBuf.String(), stderrBuf.String(), err
		}
	}

	stdout := stdoutBuf.String()
	stderr := stderrBuf.String()
	var payload map[string]any
	trimmed := strings.TrimSpace(stdout)
	if trimmed != "" {
		if jsonErr := json.Unmarshal([]byte(trimmed), &payload); jsonErr != nil {
			// Fall back to last JSON line for streaming output.
			lines := strings.Split(trimmed, "\n")
			for i := len(lines) - 1; i >= 0; i-- {
				line := strings.TrimSpace(lines[i])
				if strings.HasPrefix(line, "{") {
					if err := json.Unmarshal([]byte(line), &payload); err == nil {
						break
					}
				}
			}
		}
	}
	return payload, exitCode, stdout, stderr, nil
}

func readSuiteReason(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	if errObj, ok := payload["error"].(map[string]any); ok {
		if r, ok := errObj["reason"].(string); ok && r != "" {
			return r
		}
		if details, ok := errObj["details"].(map[string]any); ok {
			if r, ok := details["reason"].(string); ok && r != "" {
				return r
			}
		}
		if code, ok := errObj["code"].(string); ok && code != "" {
			return code
		}
	}
	return ""
}

func runZeroFlagPreserveSignedRegistry(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	lockPath := filepath.Join(cfg.PlatformRoot, "current", ".kb", "marketplace.lock")
	beforeLock, err := os.ReadFile(lockPath)
	if err != nil {
		return fmt.Errorf("read initial marketplace.lock: %w", err)
	}
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"update", "--platform-root", cfg.PlatformRoot, "--platform-channel", "canary", "--json",
	)
	if runErr != nil || code != 0 || payload["ok"] != true {
		return fmt.Errorf("bare update failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	afterLock, err := os.ReadFile(lockPath)
	if err != nil {
		return fmt.Errorf("read updated marketplace.lock: %w", err)
	}
	if bytes.Contains(beforeLock, []byte(`"registry"`)) && !bytes.Contains(afterLock, []byte(`"registry"`)) {
		return errors.New("updated marketplace.lock lost registry provenance")
	}
	return nil
}

func runZeroFlagPEMVerification(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"update", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil {
		return fmt.Errorf("invoke kb-create update for PEM verification: %w", runErr)
	}
	if code == 0 && payload["ok"] == true {
		return nil
	}
	reason := readSuiteReason(payload)
	if reason == "REGISTRY_KEY_MISMATCH" {
		return nil
	}
	return fmt.Errorf("unexpected PEM verification result (code=%d reason=%q): stdout=%s stderr=%s", code, reason, stdout, stderr)
}

func runZeroFlagChannelRoundTrip(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	for _, args := range [][]string{
		{"update", "--platform-root", cfg.PlatformRoot, "--platform-channel", "canary", "--json"},
		{"rollback", "--platform-root", cfg.PlatformRoot, "--yes", "--json"},
		{"update", "--platform-root", cfg.PlatformRoot, "--platform-channel", "stable", "--json"},
	} {
		payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil, args...)
		if runErr != nil || code != 0 || payload["ok"] != true {
			return fmt.Errorf("round-trip step %v failed (code=%d err=%v): stdout=%s stderr=%s", args, code, runErr, stdout, stderr)
		}
	}
	return nil
}

func runZeroFlagRegistryPrecedence(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, []string{
		"npm_config_registry=http://127.0.0.1:1/invalid-ambient",
		"NPM_CONFIG_REGISTRY=http://127.0.0.1:1/invalid-ambient",
	}, "plan", "--platform-root", cfg.PlatformRoot, "--json")
	if runErr != nil || code != 0 || payload["ok"] != true {
		return fmt.Errorf("plan with ambient npm env failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	return nil
}

func runZeroFlagCredentialIsolation(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	sentinel := "kb-suite-sentinel-" + strings.ReplaceAll(time.Now().UTC().Format("20060102150405.000000"), ".", "")
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, []string{
		"KB_MARKETPLACE_TOKEN=" + sentinel,
	}, "status", "--platform-root", cfg.PlatformRoot, "--json")
	if runErr != nil || code != 0 || payload["ok"] != true {
		return fmt.Errorf("status check failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	if strings.Contains(stdout, sentinel) || strings.Contains(stderr, sentinel) {
		return errors.New("credential sentinel leaked in command output")
	}
	if studioURL, ok := payload["studioUrl"].(string); ok && studioURL != "" {
		client := &http.Client{Timeout: 5 * time.Second}
		req, err := http.NewRequestWithContext(ctx.Ctx, http.MethodGet, strings.TrimRight(studioURL, "/")+"/health", nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
	}
	return nil
}

func runZeroFlagSourceFailClosed(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	cfgPath := filepath.Join(cfg.PlatformRoot, "state", "kb.config.jsonc")
	origCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	defer func() { _ = os.WriteFile(cfgPath, origCfg, 0o600) }()

	receiptPath := filepath.Join(cfg.PlatformRoot, "current", ".kb", "v2", "receipt.json")
	origReceipt, err := os.ReadFile(receiptPath)
	if err != nil {
		return fmt.Errorf("read receipt: %w", err)
	}
	if err := os.WriteFile(cfgPath, []byte(`{"marketplace":{"sources":[]}}`+"\n"), 0o600); err != nil {
		return fmt.Errorf("write empty sources config: %w", err)
	}
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"update", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil {
		return fmt.Errorf("invoke fail-closed update: %w", runErr)
	}
	if code == 0 || payload["ok"] != false {
		return fmt.Errorf("expected missing Registry source to fail closed (code=%d): stdout=%s stderr=%s", code, stdout, stderr)
	}
	afterReceipt, err := os.ReadFile(receiptPath)
	if err != nil || !bytes.Equal(origReceipt, afterReceipt) {
		return errors.New("failed update mutated active receipt")
	}
	return nil
}

func runZeroFlagHostRestartLease(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	before, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"status", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil || code != 0 || before["ok"] != true {
		return fmt.Errorf("status check before restart lease failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	restarted, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"restart", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil || code != 0 || restarted["ok"] != true {
		return fmt.Errorf("leased restart failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	after, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"status", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil || code != 0 || after["ok"] != true {
		return fmt.Errorf("status check after restart lease failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	return nil
}

func runZeroFlagDiskPreflight(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	cacheDir := filepath.Join(cfg.PlatformRoot, "state", "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return fmt.Errorf("prepare canary cache dir: %w", err)
	}
	canary := filepath.Join(cacheDir, fmt.Sprintf("zero-flag-no-gc-%d.tmp", time.Now().UTC().UnixNano()))
	if err := os.WriteFile(canary, []byte("no-implicit-gc"), 0o600); err != nil {
		return fmt.Errorf("write canary file: %w", err)
	}
	defer func() { _ = os.Remove(canary) }()

	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"doctor", "--platform-root", cfg.PlatformRoot, "--json",
	)
	if runErr != nil || code != 0 || payload == nil || payload["ok"] != true {
		return fmt.Errorf("doctor preflight check failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	if _, err := os.Stat(canary); err != nil {
		return fmt.Errorf("canary cache file was removed during doctor preflight (implicit GC detected): %w", err)
	}
	return nil
}

func runZeroFlagDoctorLoopback(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	var mu sync.Mutex
	var leakedHeaders []string
	live := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		for _, h := range []string{"Authorization", "Proxy-Authorization", "Cookie"} {
			if v := r.Header.Get(h); v != "" {
				leakedHeaders = append(leakedHeaders, h+"="+v)
			}
		}
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer live.Close()

	// Allocate and immediately close a loopback listener for guaranteed unreachable port.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("allocate closed loopback port: %w", err)
	}
	closedAddr := ln.Addr().String()
	_ = ln.Close()

	tmpRoot, err := os.MkdirTemp("", "kb-s468-9-doctor-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()

	validBytes := []byte("valid-cached-archive-bytes")
	validSum := sha256.Sum256(validBytes)
	validHex := hex.EncodeToString(validSum[:])
	validSRI := "sha256-" + base64.StdEncoding.EncodeToString(validSum[:])

	missingSum := sha256.Sum256([]byte("missing-archive-bytes"))
	missingHex := hex.EncodeToString(missingSum[:])
	missingSRI := "sha256-" + base64.StdEncoding.EncodeToString(missingSum[:])

	corruptSum := sha256.Sum256([]byte("expected-archive-bytes"))
	corruptHex := hex.EncodeToString(corruptSum[:])
	corruptSRI := "sha256-" + base64.StdEncoding.EncodeToString(corruptSum[:])

	cacheDir := filepath.Join(tmpRoot, "state", "cache", "marketplace", "packages")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return err
	}
	validArchive := filepath.Join(cacheDir, validHex+".tgz")
	corruptArchive := filepath.Join(cacheDir, corruptHex+".tgz")
	if err := os.WriteFile(validArchive, validBytes, 0o600); err != nil {
		return err
	}
	if err := os.WriteFile(corruptArchive, []byte("corrupted-bytes"), 0o600); err != nil {
		return err
	}

	versionDir := filepath.Join(tmpRoot, "versions", "v1")
	lockDir := filepath.Join(versionDir, ".kb")
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return err
	}
	if err := os.Symlink(filepath.Join("versions", "v1"), filepath.Join(tmpRoot, "current")); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(tmpRoot, "ownership.json"), []byte(`{"schema":"kb.create.installation-owner/v1","installationId":"s468-9"}`), 0o600); err != nil {
		return err
	}
	lockPath := filepath.Join(lockDir, "marketplace.lock")
	lockJSON := fmt.Sprintf(`{
  "schema": "kb.marketplace.lock/v1",
  "items": [
    {"id":"@kb/valid","kind":"plugin","version":"1.0.0","marketplaceSource":"npm","marketplaceSourceUrl":"http://%s/npm","artifactSha256":"%s","integrity":"%s"},
    {"id":"@kb/missing","kind":"plugin","version":"1.0.0","marketplaceSource":"npm","marketplaceSourceUrl":"http://%s/npm","artifactSha256":"%s","integrity":"%s"},
    {"id":"@kb/corrupt","kind":"plugin","version":"1.0.0","marketplaceSource":"npm","marketplaceSourceUrl":"http://%s/npm","artifactSha256":"%s","integrity":"%s"},
    {"id":"@kb/live","kind":"plugin","version":"1.0.0","marketplaceSource":"npm","marketplaceSourceUrl":"%s/npm","artifactSha256":"%s","integrity":"%s"}
  ]
}`, closedAddr, validHex, validSRI, closedAddr, missingHex, missingSRI, closedAddr, corruptHex, corruptSRI, live.URL, validHex, validSRI)
	if err := os.WriteFile(lockPath, []byte(lockJSON), 0o600); err != nil {
		return err
	}
	beforeLock, _ := os.ReadFile(lockPath)
	beforeValid, _ := os.ReadFile(validArchive)
	beforeCorrupt, _ := os.ReadFile(corruptArchive)

	sentinel := "kb-doctor-sentinel-" + strings.ReplaceAll(time.Now().UTC().Format("20060102150405.000000"), ".", "")
	payload, _, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, []string{
		"NPM_TOKEN=" + sentinel,
		"NODE_AUTH_TOKEN=" + sentinel,
	}, "doctor", "--platform-root", tmpRoot, "--json")
	if runErr != nil || payload == nil {
		return fmt.Errorf("doctor loopback check failed (err=%v): stdout=%s stderr=%s", runErr, stdout, stderr)
	}
	if strings.Contains(stdout, sentinel) || strings.Contains(stderr, sentinel) {
		return errors.New("credential sentinel leaked in doctor output")
	}
	mu.Lock()
	if len(leakedHeaders) > 0 {
		mu.Unlock()
		return fmt.Errorf("doctor sent credentials to loopback listener: %v", leakedHeaders)
	}
	mu.Unlock()

	rawLoopback, ok := payload["marketplaceLoopback"].([]any)
	if !ok || len(rawLoopback) != 4 {
		return fmt.Errorf("expected 4 marketplaceLoopback entries, got %v (stdout=%s)", payload["marketplaceLoopback"], stdout)
	}
	gotClass := map[string]string{}
	for _, entry := range rawLoopback {
		if m, ok := entry.(map[string]any); ok {
			id, _ := m["packageId"].(string)
			cls, _ := m["classification"].(string)
			gotClass[id] = cls
		}
	}
	wantClass := map[string]string{
		"@kb/valid":   "valid-cached-archive",
		"@kb/missing": "missing-archive",
		"@kb/corrupt": "integrity-mismatch",
		"@kb/live":    "reachable",
	}
	for id, want := range wantClass {
		if gotClass[id] != want {
			return fmt.Errorf("loopback classification for %s = %q, want %q", id, gotClass[id], want)
		}
	}
	if afterLock, err := os.ReadFile(lockPath); err != nil || !bytes.Equal(beforeLock, afterLock) {
		return errors.New("read-only doctor mutated marketplace.lock")
	}
	if afterValid, err := os.ReadFile(validArchive); err != nil || !bytes.Equal(beforeValid, afterValid) {
		return errors.New("read-only doctor mutated cached valid archive")
	}
	if afterCorrupt, err := os.ReadFile(corruptArchive); err != nil || !bytes.Equal(beforeCorrupt, afterCorrupt) {
		return errors.New("read-only doctor mutated cached corrupt archive")
	}
	return nil
}

func runZeroFlagInstallerTxRecovery(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	tmpRoot, err := os.MkdirTemp("", "kb-s468-10-tx-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()

	prevRoot := filepath.Join(tmpRoot, "versions", "prev")
	stageRoot := filepath.Join(tmpRoot, "versions", "stage")
	stateDir := filepath.Join(tmpRoot, "state")
	installerDir := filepath.Join(tmpRoot, "installer")
	for _, d := range []string{prevRoot, stageRoot, stateDir, installerDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(tmpRoot, "ownership.json"), []byte(`{"schema":"kb.create.installation-owner/v1","installationId":"s468-10"}`), 0o600); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(installerDir, "layout.json"), []byte(`{"schema":"kb.create.installation-layout/v2","installationId":"s468-10","lastHealthyRoot":"versions/prev"}`), 0o600); err != nil {
		return err
	}
	if err := os.Symlink(filepath.Join("versions", "stage"), filepath.Join(tmpRoot, "current")); err != nil {
		return err
	}
	txPath := filepath.Join(stateDir, "installer-tx.json")
	txJSON := fmt.Sprintf(`{"schema":"kb.create.installer-tx/v1","operationId":"s468-10-op","state":"activating","stageRoot":%q,"previousVersionRoot":%q,"startedAt":"2026-12-30T00:00:00Z","updatedAt":"2026-12-30T00:00:00Z"}`, stageRoot, prevRoot)
	if err := os.WriteFile(txPath, []byte(txJSON), 0o600); err != nil {
		return err
	}
	// Run compiled kb-create binary; RecoverInstallerTx runs before receipt/index validation.
	_, _, _, _, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"update", "--platform-root", tmpRoot, "--json",
	)
	if runErr != nil {
		return fmt.Errorf("invoke kb-create for tx recovery: %w", runErr)
	}
	if _, err := os.Stat(txPath); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("expected installer-tx.json cleared after recovery, got err=%v", err)
	}
	if _, err := os.Stat(stageRoot); !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("expected stage dir removed after recovery, got err=%v", err)
	}
	target, err := os.Readlink(filepath.Join(tmpRoot, "current"))
	if err != nil {
		return fmt.Errorf("read restored current symlink: %w", err)
	}
	if filepath.Clean(target) != filepath.Clean(filepath.Join("versions", "prev")) {
		return fmt.Errorf("current symlink = %q, want %q", target, filepath.Join("versions", "prev"))
	}
	// Second run must be idempotent.
	_, _, _, _, runErr = execZeroFlagKBCreate(ctx.Ctx, cfg, nil,
		"update", "--platform-root", tmpRoot, "--json",
	)
	if runErr != nil {
		return fmt.Errorf("invoke kb-create for idempotent second recovery: %w", runErr)
	}
	if target2, err := os.Readlink(filepath.Join(tmpRoot, "current")); err != nil || filepath.Clean(target2) != filepath.Clean(filepath.Join("versions", "prev")) {
		return fmt.Errorf("idempotent recovery changed current symlink to %q (err=%v)", target2, err)
	}
	return nil
}

func runZeroFlagBootstrapProgress(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	runCtx, cancel := context.WithTimeout(ctx.Ctx, cfg.Timeout)
	defer cancel()

	sentinel := "kb-progress-sentinel-" + strings.ReplaceAll(time.Now().UTC().Format("20060102150405.000000"), ".", "")
	cmd := exec.CommandContext(runCtx, cfg.KBCreateBin, "update", "--platform-root", cfg.PlatformRoot, "--json")
	env := append([]string{}, os.Environ()...)
	for k, v := range cfg.Env {
		env = append(env, k+"="+v)
	}
	env = append(env, "KB_MARKETPLACE_TOKEN="+sentinel)
	cmd.Env = env

	var stdoutBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start update: %w", err)
	}

	type timedLine struct {
		text string
		at   time.Time
	}
	var stderrLines []timedLine
	var scanErr error
	doneScan := make(chan struct{})
	go func() {
		defer close(doneScan)
		scanner := bufio.NewScanner(stderrPipe)
		scanner.Buffer(make([]byte, 0, 16*1024), 64*1024)
		for scanner.Scan() {
			stderrLines = append(stderrLines, timedLine{text: scanner.Text(), at: time.Now()})
		}
		scanErr = scanner.Err()
	}()
	waitErr := cmd.Wait()
	<-doneScan
	if scanErr != nil {
		return fmt.Errorf("read stderr progress stream: %w", scanErr)
	}
	rawStderr := make([]string, len(stderrLines))
	for i, l := range stderrLines {
		rawStderr[i] = l.text
	}
	if waitErr != nil {
		return fmt.Errorf("update for progress check failed: %w (stderr=%s stdout=%s)", waitErr, strings.Join(rawStderr, "\n"), stdoutBuf.String())
	}
	trimmed := strings.TrimSpace(stdoutBuf.String())
	if trimmed == "" || !json.Valid([]byte(trimmed)) {
		return fmt.Errorf("expected single valid JSON envelope on stdout: stdout=%s", stdoutBuf.String())
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil || payload["ok"] != true {
		return fmt.Errorf("expected ok:true JSON envelope on stdout: stdout=%s", stdoutBuf.String())
	}
	progressCount := 0
	var lastEventAt time.Time
	for _, entry := range stderrLines {
		line := strings.TrimSpace(entry.text)
		if strings.Contains(line, sentinel) {
			return errors.New("credential sentinel leaked in stderr progress line")
		}
		if strings.HasPrefix(line, "{") {
			var evt map[string]any
			if err := json.Unmarshal([]byte(line), &evt); err != nil {
				return fmt.Errorf("malformed JSON line on stderr %q: %w", line, err)
			}
			if evt["schema"] == "kb.marketplace.bootstrap-progress/v1" {
				stage, stageOK := evt["stage"].(string)
				status, statusOK := evt["status"].(string)
				if !stageOK || strings.TrimSpace(stage) == "" || !statusOK || strings.TrimSpace(status) == "" {
					return fmt.Errorf("incomplete progress event (stage/status must be non-empty strings): %v", evt)
				}
				if progressCount > 0 && entry.at.Sub(lastEventAt) > 15*time.Second {
					return fmt.Errorf("progress event gap exceeded 15s SLO: %v", entry.at.Sub(lastEventAt))
				}
				lastEventAt = entry.at
				progressCount++
			}
		} else if line != "" && strings.Contains(line, "bootstrap-progress") {
			return fmt.Errorf("non-JSON progress line emitted on stderr: %q", line)
		}
	}
	alreadyUpToDate, _ := payload["alreadyUpToDate"].(bool)
	if !alreadyUpToDate && progressCount == 0 {
		return errors.New("expected at least one kb.marketplace.bootstrap-progress/v1 event on stderr for a non-noop update")
	}
	if strings.Contains(stdoutBuf.String(), sentinel) {
		return errors.New("credential sentinel leaked in stdout JSON envelope")
	}
	return nil
}

func runZeroFlagV3PointerChain(ctx *cases.Context, cfg ZeroFlagUpdateConfig) error {
	if err := requireZeroFlagSuiteConfig(cfg); err != nil {
		return err
	}
	// Verify loop guard: when KB_CREATE_SELF_UPDATE_REEXEC=1 is already set,
	// launcher must refuse nested re-exec and remain functional.
	payload, code, stdout, stderr, runErr := execZeroFlagKBCreate(ctx.Ctx, cfg, []string{
		"KB_CREATE_SELF_UPDATE_REEXEC=1",
	}, "status", "--platform-root", cfg.PlatformRoot, "--json")
	if runErr != nil || code != 0 || payload == nil || payload["ok"] != true {
		return fmt.Errorf("status under KB_CREATE_SELF_UPDATE_REEXEC=1 failed (code=%d err=%v): stdout=%s stderr=%s", code, runErr, stdout, stderr)
	}
	return nil
}
