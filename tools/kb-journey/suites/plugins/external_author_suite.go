// Package plugins implements binary-backed Go Journey suites for plugin CLI
// contracts, including the external Hub author publish/recover loop.
package plugins

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
	"github.com/kb-labs/kb-journey/internal/fixtures/registryhub"
)

// ExternalAuthorConfig configures the two-origin external Hub author Go Journey suite.
type ExternalAuthorConfig struct {
	CLIBin     string
	ProjectDir string
	Hub        registryhub.Config
	Handle     string
	Env        map[string]string
	CLITimeout time.Duration
}

const platformAOrigin = "https://platform-a.local"

// NewExternalAuthorSuite returns a non-test Go Journey suite claiming S-026.8,
// S-026.9, and S-026.10 against an isolated disposable Hub B topology.
// Each step bootstraps shared prerequisites idempotently so individual cases
// can also be executed in isolation.
func NewExternalAuthorSuite(cfg ExternalAuthorConfig) *cases.Suite {
	resolved := normalizeExternalAuthorConfig(cfg)
	suite := cases.NewSuite("plugins-external-author-hub-loop")

	var (
		hubInst      *registryhub.Instance
		workDir      string
		codesFile    string
		rotatedCodes string
		authorPass   string
		rotatedPass  string
		pluginDir    string
		adapterDir   string
		oldPAT       string
		registered   bool
		registerOut  string
		preAuthOut   string
	)

	ensureHubStarted := func(ctx *cases.Context) error {
		if hubInst != nil {
			return nil
		}
		if len(resolved.Hub.GatewayCmd) == 0 || len(resolved.Hub.RegistryCmd) == 0 || len(resolved.Hub.StateDaemonCmd) == 0 {
			return errors.New("external author suite requires real GatewayCmd, RegistryCmd, and StateDaemonCmd binaries")
		}
		var err error
		hubInst, err = registryhub.Start(ctx.Ctx, resolved.Hub)
		if err != nil {
			return fmt.Errorf("start isolated Hub B: %w", err)
		}
		inst := hubInst
		ctx.Defer(func() {
			_ = inst.Close()
		})

		workDir, err = os.MkdirTemp("", "kb-ext-author-*")
		if err != nil {
			return fmt.Errorf("create temp workspace: %w", err)
		}
		dirToClean := workDir
		ctx.Defer(func() {
			_ = os.RemoveAll(dirToClean)
		})

		codesFile = filepath.Join(workDir, "codes-v1.txt")
		rotatedCodes = filepath.Join(workDir, "codes-v2.txt")
		authorPass, err = registryhub.GenerateSecret(12)
		if err != nil {
			return err
		}
		rotatedPass, err = registryhub.GenerateSecret(12)
		if err != nil {
			return err
		}
		authorPass = "HubA!" + authorPass
		rotatedPass = "HubB!" + rotatedPass

		// Seed an authenticated Platform A credential (unrelated origin) so S-026.8
		// verifies Platform A login never substitutes for Hub B authentication.
		platformAToken, err := registryhub.GenerateSecret(16)
		if err != nil {
			return err
		}
		if err := seedPlatformAToken(hubInst.PublisherHome, platformAOrigin, "kbl_pat_platformA_"+platformAToken); err != nil {
			return fmt.Errorf("seed Platform A token: %w", err)
		}
		return nil
	}

	ensureAuthorRegistered := func(ctx *cases.Context) error {
		if registered {
			return nil
		}
		if err := ensureHubStarted(ctx); err != nil {
			return err
		}
		env := externalAuthorEnv(resolved.Env, hubInst.PublisherHome)
		env["KB_REGISTRY_NEW_PASSWORD"] = authorPass
		regRes := runCLI(ctx, resolved, workDir, env,
			"hub", "auth", "register",
			"--registry", hubInst.GatewayURL,
			"--handle", resolved.Handle,
			"--recovery-codes-out", codesFile,
			"--json",
		)
		if regRes.ExitCode != 0 {
			return fmt.Errorf("hub auth register failed (exit=%d): %s %s", regRes.ExitCode, truncateOutput(regRes.Stdout), truncateOutput(regRes.Stderr))
		}
		registerOut = regRes.Stdout
		if _, err := os.Stat(codesFile); err != nil {
			return fmt.Errorf("recovery codes file missing: %w", err)
		}
		if err := ValidateRegisterJSON([]byte(regRes.Stdout)); err != nil {
			return fmt.Errorf("register JSON validation failed: %w", err)
		}
		var err error
		oldPAT, err = readSavedToken(hubInst.PublisherHome, hubInst.GatewayURL)
		if err != nil {
			return fmt.Errorf("read saved PAT after register: %w", err)
		}
		registered = true
		return nil
	}

	suite.Step("start isolated Hub B and register standalone author", []string{"S-026.8"}, func(ctx *cases.Context) error {
		if err := ensureHubStarted(ctx); err != nil {
			return err
		}
		env := externalAuthorEnv(resolved.Env, hubInst.PublisherHome)

		// Negative checks before Hub signup (while Platform A IS signed in):
		beforeRes := runCLI(ctx, resolved, workDir, env, "hub", "auth", "status", "--registry", hubInst.GatewayURL, "--json")
		if beforeRes.ExitCode != 0 {
			return fmt.Errorf("hub auth status failed (exit=%d): %s", beforeRes.ExitCode, truncateOutput(beforeRes.Stdout+beforeRes.Stderr))
		}
		if err := ValidateUnauthenticatedStatusJSON([]byte(beforeRes.Stdout)); err != nil {
			return fmt.Errorf("expected unauthenticated Hub status before signup: %w", err)
		}

		preAuthPlugin := filepath.Join(workDir, "preauth-plugin")
		if err := writeMinimalPluginPackage(preAuthPlugin, "preauth-plugin", "0.1.0", "@"+resolved.Handle+"/preauth-plugin"); err != nil {
			return err
		}
		prePubRes := runCLI(ctx, resolved, preAuthPlugin, env, "hub", "publish", "--registry", hubInst.GatewayURL, "--handle", resolved.Handle, "--json")
		preAuthOut = prePubRes.Stdout + prePubRes.Stderr
		if prePubRes.ExitCode == 0 ||
			!strings.Contains(preAuthOut, "KB_AUTH_REQUIRED") ||
			!strings.Contains(preAuthOut, hubInst.GatewayURL) ||
			!strings.Contains(preAuthOut, "hub auth register") ||
			!strings.Contains(preAuthOut, "hub auth login") {
			return fmt.Errorf("expected pre-auth publish to fail with KB_AUTH_REQUIRED naming %s and register/login guidance, got exit=%d out=%s", hubInst.GatewayURL, prePubRes.ExitCode, truncateOutput(preAuthOut))
		}

		if err := ensureAuthorRegistered(ctx); err != nil {
			return err
		}
		_ = registerOut
		return nil
	})

	suite.Step("scaffold, install, build, and publish plugin and adapter while rejecting invalid archives", []string{"S-026.10"}, func(ctx *cases.Context) error {
		if err := ensureAuthorRegistered(ctx); err != nil {
			return err
		}
		env := externalAuthorEnv(resolved.Env, hubInst.PublisherHome)
		pluginDir = filepath.Join(workDir, "demo-plugin")
		adapterDir = filepath.Join(workDir, "demo-adapter")

		if res := runCLI(ctx, resolved, workDir, env, "scaffold", "run", "plugin", "demo-plugin", "--mode", "standalone", "--author", resolved.Handle, "--out", pluginDir, "--yes"); res.ExitCode != 0 {
			return fmt.Errorf("scaffold plugin failed (exit=%d): %s", res.ExitCode, truncateOutput(res.Stdout+res.Stderr))
		}
		if res := runCLI(ctx, resolved, workDir, env, "scaffold", "run", "adapter", "demo-adapter", "--mode", "standalone", "--author", resolved.Handle, "--out", adapterDir, "--yes"); res.ExitCode != 0 {
			return fmt.Errorf("scaffold adapter failed (exit=%d): %s", res.ExitCode, truncateOutput(res.Stdout+res.Stderr))
		}

		// Server-side S-026.10 negative checks against live Hub B with the real PAT:
		// 1. Archive containing unresolved workspace:* dependency -> 422 ARCHIVE_INVALID
		wsTar, err := buildSimpleTarGz(map[string]string{
			"package/package.json":     `{"name":"ws-bad","version":"1.0.0","kb":{"manifest":"./dist/manifest.js"},"dependencies":{"@kb-labs/sdk":"workspace:*"}}`,
			"package/dist/manifest.js": `export const manifest = { id: "@` + resolved.Handle + `/ws-bad", version: "1.0.0" };`,
		})
		if err != nil {
			return err
		}
		status, body, err := postPublishMultipart(ctx.Ctx, hubInst.GatewayURL, oldPAT, resolved.Handle, wsTar, map[string]any{
			"meta":        map[string]any{"name": "ws-bad", "version": "1.0.0", "identity": "@" + resolved.Handle + "/ws-bad"},
			"visibility":  "public",
			"primaryKind": "plugin",
		})
		if err != nil {
			return fmt.Errorf("workspace:* publish request failed: %w", err)
		}
		if status != http.StatusUnprocessableEntity || !strings.Contains(body, "ARCHIVE_INVALID") {
			return fmt.Errorf("expected 422 ARCHIVE_INVALID for workspace:* archive, got HTTP %d: %s", status, truncateOutput(body))
		}

		// 2. Unauthorized official namespace publish -> 403 OFFICIAL_NAMESPACE_FORBIDDEN
		spoofTar, err := buildSimpleTarGz(map[string]string{
			"package/package.json":     `{"name":"@kb-labs/spoof","version":"1.0.0","kb":{"manifest":"./dist/manifest.js"}}`,
			"package/dist/manifest.js": `export const manifest = { id: "@kb-labs/spoof", version: "1.0.0" };`,
		})
		if err != nil {
			return err
		}
		status, body, err = postPublishMultipart(ctx.Ctx, hubInst.GatewayURL, oldPAT, "kb-labs", spoofTar, map[string]any{
			"meta":        map[string]any{"name": "@kb-labs/spoof", "version": "1.0.0", "identity": "@kb-labs/spoof"},
			"visibility":  "public",
			"primaryKind": "plugin",
		})
		if err != nil {
			return fmt.Errorf("official spoof publish request failed: %w", err)
		}
		if status != http.StatusForbidden || !strings.Contains(body, "OFFICIAL_NAMESPACE_FORBIDDEN") {
			return fmt.Errorf("expected 403 OFFICIAL_NAMESPACE_FORBIDDEN, got HTTP %d: %s", status, truncateOutput(body))
		}

		if err := installAndBuildNodePackage(ctx, pluginDir, env); err != nil {
			return fmt.Errorf("install+build plugin: %w", err)
		}
		if err := installAndBuildNodePackage(ctx, adapterDir, env); err != nil {
			return fmt.Errorf("install+build adapter: %w", err)
		}

		if res := runCLI(ctx, resolved, pluginDir, env, "hub", "publish", "--registry", hubInst.GatewayURL, "--handle", resolved.Handle, "--notes", "v1 plugin", "--json"); res.ExitCode != 0 {
			return fmt.Errorf("publish plugin failed (exit=%d): %s", res.ExitCode, truncateOutput(res.Stdout+res.Stderr))
		}
		if res := runCLI(ctx, resolved, adapterDir, env, "hub", "publish", "--registry", hubInst.GatewayURL, "--handle", resolved.Handle, "--notes", "v1 adapter", "--json"); res.ExitCode != 0 {
			return fmt.Errorf("publish adapter failed (exit=%d): %s", res.ExitCode, truncateOutput(res.Stdout+res.Stderr))
		}
		return nil
	})

	suite.Step("recover author account and verify old PAT/code rejection and fresh PAT/code persistence", []string{"S-026.9"}, func(ctx *cases.Context) error {
		if err := ensureAuthorRegistered(ctx); err != nil {
			return err
		}
		rawCodes, err := os.ReadFile(codesFile)
		if err != nil {
			return fmt.Errorf("read v1 recovery codes: %w", err)
		}
		v1Lines := parseRecoveryCodeLines(string(rawCodes))
		if len(v1Lines) != 8 {
			return fmt.Errorf("expected 8 v1 recovery codes, got %d", len(v1Lines))
		}

		env := externalAuthorEnv(resolved.Env, hubInst.PublisherHome)
		env["KB_REGISTRY_RECOVERY_CODE"] = v1Lines[0]
		env["KB_REGISTRY_NEW_PASSWORD"] = rotatedPass

		recRes := runCLI(ctx, resolved, workDir, env,
			"hub", "auth", "recover",
			"--registry", hubInst.GatewayURL,
			"--handle", resolved.Handle,
			"--recovery-codes-out", rotatedCodes,
			"--json",
		)
		if recRes.ExitCode != 0 {
			return fmt.Errorf("hub auth recover failed (exit=%d): %s", recRes.ExitCode, truncateOutput(recRes.Stdout+recRes.Stderr))
		}
		if err := ValidateRegisterJSON([]byte(recRes.Stdout)); err != nil {
			return fmt.Errorf("recover JSON validation failed: %w", err)
		}

		// Verify 8 fresh, distinct recovery codes disjoint from v1 codes were saved
		rawRotated, err := os.ReadFile(rotatedCodes)
		if err != nil {
			return fmt.Errorf("read rotated recovery codes: %w", err)
		}
		v2Lines := parseRecoveryCodeLines(string(rawRotated))
		if len(v2Lines) != 8 {
			return fmt.Errorf("expected 8 rotated recovery codes, got %d", len(v2Lines))
		}
		v1Set := make(map[string]bool, len(v1Lines))
		for _, c := range v1Lines {
			v1Set[c] = true
		}
		v2Set := make(map[string]bool, len(v2Lines))
		for _, c := range v2Lines {
			if v2Set[c] {
				return errors.New("duplicate recovery code detected in rotated set")
			}
			if v1Set[c] {
				return errors.New("rotated recovery code reused a previous recovery code")
			}
			v2Set[c] = true
		}

		// Verify a fresh PAT was persisted and works against Hub B
		newPAT, err := readSavedToken(hubInst.PublisherHome, hubInst.GatewayURL)
		if err != nil {
			return fmt.Errorf("read rotated PAT after recover: %w", err)
		}
		if newPAT == oldPAT {
			return errors.New("expected recover to persist a fresh PAT distinct from pre-recovery PAT")
		}
		okStatus, okBody, err := getMyPackages(ctx.Ctx, hubInst.GatewayURL, newPAT)
		if err != nil {
			return fmt.Errorf("verify fresh PAT request failed: %w", err)
		}
		if okStatus != http.StatusOK {
			return fmt.Errorf("expected HTTP 200 with fresh PAT on /my/packages, got HTTP %d: %s", okStatus, truncateOutput(okBody))
		}

		// Reusing the consumed recovery code must fail with KB_AUTH_REQUIRED
		reuseRes := runCLI(ctx, resolved, workDir, env,
			"hub", "auth", "recover",
			"--registry", hubInst.GatewayURL,
			"--handle", resolved.Handle,
			"--recovery-codes-out", filepath.Join(workDir, "codes-unused.txt"),
			"--json",
		)
		if reuseRes.ExitCode == 0 || !strings.Contains(reuseRes.Stdout+reuseRes.Stderr, "KB_AUTH_REQUIRED") {
			return fmt.Errorf("expected reused recovery code to fail with KB_AUTH_REQUIRED, got exit=%d out=%s", reuseRes.ExitCode, truncateOutput(reuseRes.Stdout+reuseRes.Stderr))
		}

		// Reusing the revoked pre-recovery PAT against Hub B must fail with HTTP 401 / KB_AUTH_REQUIRED
		revokedStatus, revokedBody, err := postPublishMultipart(ctx.Ctx, hubInst.GatewayURL, oldPAT, resolved.Handle, []byte("unused"), map[string]any{
			"meta":        map[string]any{"name": "revoked-check", "version": "1.0.0", "identity": "@" + resolved.Handle + "/revoked-check"},
			"visibility":  "public",
			"primaryKind": "plugin",
		})
		if err != nil {
			return fmt.Errorf("revoked PAT check request failed: %w", err)
		}
		if revokedStatus != http.StatusUnauthorized || !strings.Contains(revokedBody, "KB_AUTH_REQUIRED") {
			return fmt.Errorf("expected revoked PAT to fail with HTTP 401 KB_AUTH_REQUIRED, got HTTP %d: %s", revokedStatus, truncateOutput(revokedBody))
		}
		return nil
	})

	return suite
}

type cliResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

type tokenStoreEntry struct {
	GatewayURL string   `json:"gatewayUrl"`
	Token      string   `json:"token"`
	Handle     string   `json:"handle,omitempty"`
	Scopes     []string `json:"scopes,omitempty"`
	CreatedAt  int64    `json:"createdAt,omitempty"`
}

type tokenStoreFile struct {
	Version int                        `json:"version"`
	Tokens  map[string]tokenStoreEntry `json:"tokens"`
}

func normalizeExternalAuthorConfig(cfg ExternalAuthorConfig) ExternalAuthorConfig {
	out := cfg
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = lookupEnv(out.Env, "KB_JOURNEY_CLI_PATH")
	}
	if strings.TrimSpace(out.CLIBin) == "" {
		out.CLIBin = "kb"
	}
	if strings.TrimSpace(out.Handle) == "" {
		out.Handle = "journey-author"
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultCLITimeout
	}
	out.Hub.AllowPublicSignup = true
	return out
}

func externalAuthorEnv(base map[string]string, publisherHome string) map[string]string {
	out := make(map[string]string, len(base)+1)
	for k, v := range base {
		out[k] = v
	}
	out["KB_HOME"] = publisherHome
	return out
}

func runCLI(ctx *cases.Context, cfg ExternalAuthorConfig, cwd string, env map[string]string, args ...string) cliResult {
	return runExternalCmd(ctx, cfg.CLITimeout, cwd, env, cfg.CLIBin, args...)
}

func runExternalCmd(ctx *cases.Context, timeout time.Duration, cwd string, env map[string]string, bin string, args ...string) cliResult {
	parent := context.Background()
	if ctx != nil && ctx.Ctx != nil {
		parent = ctx.Ctx
	}
	cmdCtx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	var cmd *exec.Cmd
	if strings.HasSuffix(bin, ".js") || strings.HasSuffix(bin, ".mjs") || strings.HasSuffix(bin, ".cjs") {
		cmd = exec.CommandContext(cmdCtx, "node", append([]string{bin}, args...)...)
	} else {
		cmd = exec.CommandContext(cmdCtx, bin, args...)
	}
	cmd.Dir = cwd
	cmd.Env = mergeEnv(os.Environ(), env)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	started := time.Now().UTC()
	err := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
			stderr.WriteString(err.Error())
		}
	}
	if ctx != nil {
		ctx.RecordInvocation(diag.InvocationRecord{
			Command:    bin,
			Argv:       args,
			Cwd:        cwd,
			StartedAt:  started,
			FinishedAt: finished,
			ExitCode:   exitCode,
			Stdout:     truncateOutput(stdout.String()),
			Stderr:     truncateOutput(stderr.String()),
		})
	}
	return cliResult{
		ExitCode: exitCode,
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
	}
}

func installAndBuildNodePackage(ctx *cases.Context, dir string, env map[string]string) error {
	installRes := runExternalCmd(ctx, 180*time.Second, dir, env, "pnpm", "install")
	if installRes.ExitCode != 0 {
		return fmt.Errorf("pnpm install in %s failed (exit=%d): %s", dir, installRes.ExitCode, truncateOutput(installRes.Stdout+installRes.Stderr))
	}
	buildRes := runExternalCmd(ctx, 120*time.Second, dir, env, "pnpm", "build")
	if buildRes.ExitCode != 0 {
		return fmt.Errorf("pnpm build in %s failed (exit=%d): %s", dir, buildRes.ExitCode, truncateOutput(buildRes.Stdout+buildRes.Stderr))
	}
	return nil
}

func writeMinimalPluginPackage(dir, name, version, identity string) error {
	if err := os.MkdirAll(filepath.Join(dir, "dist"), 0o755); err != nil {
		return err
	}
	pkg := map[string]any{
		"name":    name,
		"version": version,
		"type":    "module",
		"kb":      map[string]any{"manifest": "./dist/manifest.js"},
	}
	rawPkg, err := json.MarshalIndent(pkg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "package.json"), rawPkg, 0o644); err != nil {
		return err
	}
	manifest := fmt.Sprintf("export const manifest = { id: %q, version: %q };\n", identity, version)
	return os.WriteFile(filepath.Join(dir, "dist", "manifest.js"), []byte(manifest), 0o644)
}

func seedPlatformAToken(publisherHome, origin, token string) error {
	if err := os.MkdirAll(publisherHome, 0o700); err != nil {
		return err
	}
	normalized := strings.TrimRight(origin, "/")
	store := tokenStoreFile{
		Version: 1,
		Tokens: map[string]tokenStoreEntry{
			normalized: {
				GatewayURL: normalized,
				Token:      token,
				Scopes:     []string{"plugins:write"},
				CreatedAt:  time.Now().UnixMilli(),
			},
		},
	}
	raw, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(publisherHome, "tokens.json"), raw, 0o600)
}

// readSavedToken reads the exact origin-keyed SDK token store schema:
// { "version": 1, "tokens": { "<origin>": { "gatewayUrl": "...", "token": "..." } } }.
func readSavedToken(publisherHome, gatewayURL string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(publisherHome, "tokens.json"))
	if err != nil {
		return "", err
	}
	var store tokenStoreFile
	if err := json.Unmarshal(raw, &store); err != nil {
		return "", fmt.Errorf("decode tokens.json: %w", err)
	}
	if store.Version != 1 || store.Tokens == nil {
		return "", fmt.Errorf("unexpected tokens.json schema (version=%d)", store.Version)
	}
	target := strings.TrimRight(gatewayURL, "/")
	entry, ok := store.Tokens[target]
	if !ok {
		return "", fmt.Errorf("no saved token found for %s", gatewayURL)
	}
	if strings.TrimRight(entry.GatewayURL, "/") != target {
		return "", fmt.Errorf("token store key %s does not match entry gatewayUrl %s", target, entry.GatewayURL)
	}
	if entry.Token == "" {
		return "", fmt.Errorf("empty saved token for %s", gatewayURL)
	}
	if entry.CreatedAt <= 0 {
		return "", fmt.Errorf("missing or invalid createdAt for %s", gatewayURL)
	}
	return entry.Token, nil
}

func parseRecoveryCodeLines(raw string) []string {
	lines := strings.Split(raw, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func buildSimpleTarGz(files map[string]string) ([]byte, error) {
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for name, content := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(content)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return nil, err
		}
		if _, err := tw.Write([]byte(content)); err != nil {
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gzw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func getMyPackages(parent context.Context, gatewayURL, bearerToken string) (int, string, error) {
	url := strings.TrimRight(gatewayURL, "/") + "/api/v1/registry/my/packages"
	req, err := http.NewRequestWithContext(parent, http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, "", err
	}
	return resp.StatusCode, string(raw), nil
}

func postPublishMultipart(
	parent context.Context,
	gatewayURL string,
	bearerToken string,
	handle string,
	tarball []byte,
	meta map[string]any,
) (int, string, error) {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("tarball", "package.tgz")
	if err != nil {
		return 0, "", err
	}
	if _, err := fw.Write(tarball); err != nil {
		return 0, "", err
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return 0, "", err
	}
	if err := mw.WriteField("meta", string(metaBytes)); err != nil {
		return 0, "", err
	}
	if err := mw.Close(); err != nil {
		return 0, "", err
	}

	url := strings.TrimRight(gatewayURL, "/") + "/api/v1/registry/packages/publish"
	req, err := http.NewRequestWithContext(parent, http.MethodPost, url, &body)
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	req.Header.Set("X-Author-Handle", handle)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, "", err
	}
	return resp.StatusCode, string(raw), nil
}

func unwrapJSONPayload(raw []byte) (map[string]any, error) {
	var parsed map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(raw), &parsed); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	if nested, ok := parsed["data"].(map[string]any); ok {
		return nested, nil
	}
	return parsed, nil
}

// ValidateUnauthenticatedStatusJSON decodes hub auth status --json and requires
// an explicit `authenticated: false` boolean (handles both compact and pretty JSON).
func ValidateUnauthenticatedStatusJSON(raw []byte) error {
	payload, err := unwrapJSONPayload(raw)
	if err != nil {
		return fmt.Errorf("invalid status JSON: %w", err)
	}
	authVal, exists := payload["authenticated"]
	if !exists {
		return errors.New("status JSON missing authenticated property")
	}
	authenticated, ok := authVal.(bool)
	if !ok {
		return errors.New("status JSON authenticated property must be boolean")
	}
	if authenticated {
		return errors.New("expected authenticated=false before signup")
	}
	return nil
}

// ValidateRegisterJSON ensures register/recover JSON stdout never leaks raw secrets
// while permitting legitimate metadata keys such as recoveryCodesPath.
func ValidateRegisterJSON(raw []byte) error {
	parsed, err := unwrapJSONPayload(raw)
	if err != nil {
		return fmt.Errorf("invalid register JSON: %w", err)
	}
	if _, hasCodes := parsed["recoveryCodes"]; hasCodes {
		return errors.New("register JSON leaked recoveryCodes")
	}
	if _, hasToken := parsed["token"]; hasToken {
		return errors.New("register JSON leaked raw token")
	}
	return nil
}

const (
	defaultCLITimeout = 60 * time.Second
	maxOutputPreview  = 4096
)

func lookupEnv(overrides map[string]string, key string) string {
	if v, ok := overrides[key]; ok {
		return v
	}
	return os.Getenv(key)
}

func mergeEnv(base []string, overrides map[string]string) []string {
	merged := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		if k, v, ok := strings.Cut(entry, "="); ok {
			merged[k] = v
		}
	}
	for k, v := range overrides {
		merged[k] = v
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

func truncateOutput(raw string) string {
	if len(raw) <= maxOutputPreview {
		return raw
	}
	return raw[:maxOutputPreview] + "...[truncated]"
}
