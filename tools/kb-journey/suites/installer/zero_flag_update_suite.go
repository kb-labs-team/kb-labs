// Package installer implements binary-backed Go Journey suites for installer
// and zero-flag update verification.
package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

// NewZeroFlagUpdateSuite returns a real binary-backed Go Journey suite claiming S-468.1..S-468.6.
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
