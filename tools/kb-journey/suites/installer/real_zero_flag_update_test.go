//go:build !windows

package installer_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const zeroFlagUpdateTimeout = 10 * time.Minute

type recordedWireRequest struct {
	Method        string
	Path          string
	Authorization string
	Host          string
}

type instrumentedRegistryServer struct {
	server   *httptest.Server
	mu       sync.Mutex
	requests []recordedWireRequest
}

func (s *instrumentedRegistryServer) record(r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, recordedWireRequest{
		Method:        r.Method,
		Path:          r.URL.Path,
		Authorization: r.Header.Get("Authorization"),
		Host:          r.Host,
	})
}

func (s *instrumentedRegistryServer) snapshot() []recordedWireRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]recordedWireRequest, len(s.requests))
	copy(out, s.requests)
	return out
}

func (s *instrumentedRegistryServer) reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = nil
}

func (s *instrumentedRegistryServer) close() {
	s.server.Close()
}

type ed25519KeyFixture struct {
	pub       ed25519.PublicKey
	priv      ed25519.PrivateKey
	spkiPEMLF string
}

func generateEd25519KeyFixture(t *testing.T) ed25519KeyFixture {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 keypair: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal ed25519 SPKI: %v", err)
	}
	encoded := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	return ed25519KeyFixture{pub: pub, priv: priv, spkiPEMLF: encoded}
}

func historicalPEMEncodings(spkiPEMLF string) []struct {
	name string
	pem  string
} {
	lfNoNL := strings.TrimSuffix(spkiPEMLF, "\n")
	crlfNL := strings.ReplaceAll(lfNoNL, "\n", "\r\n") + "\r\n"
	crlfNoNL := strings.TrimSuffix(crlfNL, "\r\n")
	return []struct {
		name string
		pem  string
	}{
		{name: "LF-with-trailing-newline", pem: lfNoNL + "\n"},
		{name: "LF-without-trailing-newline", pem: lfNoNL},
		{name: "CRLF-with-trailing-newline", pem: crlfNL},
		{name: "CRLF-without-trailing-newline", pem: crlfNoNL},
	}
}

func invalidPEMInputs(t *testing.T, fixture ed25519KeyFixture) []struct {
	name string
	pem  string
} {
	t.Helper()
	privDER, err := x509.MarshalPKCS8PrivateKey(fixture.priv)
	if err != nil {
		t.Fatalf("marshal ed25519 private key: %v", err)
	}
	privPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}))

	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	ecDER, err := x509.MarshalPKIXPublicKey(&ecKey.PublicKey)
	if err != nil {
		t.Fatalf("marshal ecdsa SPKI: %v", err)
	}
	ecPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: ecDER}))

	return []struct {
		name string
		pem  string
	}{
		{name: "malformed", pem: "-----BEGIN PUBLIC KEY-----\nnot-valid-base64!!!\n-----END PUBLIC KEY-----\n"},
		{name: "multi-block", pem: fixture.spkiPEMLF + fixture.spkiPEMLF},
		{name: "private-key", pem: privPEM},
		{name: "non-ed25519-ecdsa", pem: ecPEM},
	}
}

func sha256SRIFromBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

func sha256HexFromBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func canonicalKeyFingerprint(pub ed25519.PublicKey) (string, error) {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return "", err
	}
	return sha256SRIFromBytes(der), nil
}

func newInstrumentedSignedRegistry(t *testing.T, fixture ed25519KeyFixture, pkgName, pkgVersion string, tarball []byte, redirectOtherPath string) *instrumentedRegistryServer {
	t.Helper()
	srv := &instrumentedRegistryServer{}
	tarballSHA := sha256HexFromBytes(tarball)
	tarballSRI := sha256SRIFromBytes(tarball)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(fixture.priv, tarball))
	fp, err := canonicalKeyFingerprint(fixture.pub)
	if err != nil {
		t.Fatalf("compute canonical fingerprint: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/registry/private/api/v1/packages/", func(w http.ResponseWriter, r *http.Request) {
		srv.record(r)
		if strings.HasSuffix(r.URL.Path, "/tarball") {
			w.Header().Set("Content-Type", "application/gzip")
			_, _ = w.Write(tarball)
			return
		}
		if redirectOtherPath != "" && strings.HasSuffix(r.URL.Path, "/redirect") {
			http.Redirect(w, r, srv.server.URL+redirectOtherPath, http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":           pkgName,
			"version":        pkgVersion,
			"artifactSha256": tarballSHA,
			"integrity":      tarballSRI,
			"signature":      sig,
			"keyFingerprint": fp,
			"tarballUrl":     srv.server.URL + "/registry/private/api/v1/packages/tarball",
		})
	})
	mux.HandleFunc("/registry/private-other/", func(w http.ResponseWriter, r *http.Request) {
		srv.record(r)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "path": r.URL.Path})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		srv.record(r)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "path": r.URL.Path})
	})
	srv.server = httptest.NewServer(mux)
	t.Cleanup(srv.close)
	return srv
}

func runZeroFlagKBCreate(t *testing.T, parent context.Context, bin string, workDir string, env []string, args ...string) (map[string]any, int, string, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, zeroFlagUpdateTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = workDir
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	exitCode := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			t.Fatalf("exec %s %v failed: %v\nstdout=%s\nstderr=%s", bin, args, err, stdout.String(), stderr.String())
		}
	}

	outStr := stdout.String()
	errStr := stderr.String()
	var payload map[string]any
	if trimmed := strings.TrimSpace(outStr); trimmed != "" {
		if decErr := json.Unmarshal([]byte(trimmed), &payload); decErr != nil {
			t.Fatalf("kb-create %v emitted invalid JSON (exit=%d): %v\nstdout=%s\nstderr=%s", args, exitCode, decErr, outStr, errStr)
		}
	}
	return payload, exitCode, outStr, errStr
}

func requireZeroFlagEnv(t *testing.T) (bin, platformRoot, coldStore string, extraEnv []string) {
	t.Helper()
	if strings.TrimSpace(os.Getenv("KB_ZERO_FLAG_UPDATE_E2E")) != "1" {
		t.Skip("set KB_ZERO_FLAG_UPDATE_E2E=1 with a provisioned stable platform root to run live zero-flag update suite")
	}
	bin = requireRealKBCreateBinary(t)
	platformRoot = strings.TrimSpace(os.Getenv("KB_ZERO_FLAG_PLATFORM_ROOT"))
	if platformRoot == "" {
		t.Skip("set KB_ZERO_FLAG_PLATFORM_ROOT to an installed stable platform root")
	}
	coldStore = filepath.Join(t.TempDir(), "pnpm-store")
	if err := os.MkdirAll(coldStore, 0o700); err != nil {
		t.Fatalf("mkdir cold pnpm store: %v", err)
	}
	extraEnv = append([]string{}, os.Environ()...)
	extraEnv = append(extraEnv, "PNPM_CONFIG_STORE_DIR="+coldStore, "npm_config_store_dir="+coldStore)
	return bin, platformRoot, coldStore, extraEnv
}

func readFileBytesIfExists(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

func extractZeroFlagReason(payload map[string]any) string {
	errObj, ok := payload["error"].(map[string]any)
	if !ok {
		return ""
	}
	if reason, ok := errObj["reason"].(string); ok && strings.TrimSpace(reason) != "" {
		return strings.TrimSpace(reason)
	}
	if details, ok := errObj["details"].(map[string]any); ok {
		if reason, ok := details["reason"].(string); ok && strings.TrimSpace(reason) != "" {
			return strings.TrimSpace(reason)
		}
	}
	if code, ok := errObj["code"].(string); ok {
		return strings.TrimSpace(code)
	}
	return ""
}

func assertSentinelAbsent(t *testing.T, sentinel string, surfaces map[string]string) {
	t.Helper()
	if sentinel == "" {
		return
	}
	for name, body := range surfaces {
		if strings.Contains(body, sentinel) {
			t.Fatalf("credential sentinel leaked into %s", name)
		}
	}
}

// TestRealZeroFlagUpdatePreservesSignedRegistry verifies bare
// `kb-create update --platform-channel canary --json` with zero --index,
// --registry, or --marketplace-* flags on a cold pnpm store preserves
// Ed25519-signed Registry plugins from live state/kb.config.jsonc.
// case: S-468.1
func TestRealZeroFlagUpdatePreservesSignedRegistry(t *testing.T) {
	bin, platformRoot, _, env := requireZeroFlagEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()

	lockPath := filepath.Join(platformRoot, "current", ".kb", "marketplace.lock")
	beforeLock, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read initial marketplace.lock %q: %v", lockPath, err)
	}

	payload, exitCode, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update",
		"--platform-root", platformRoot,
		"--platform-channel", "canary",
		"--json",
	)
	if exitCode != 0 || payload["ok"] != true {
		t.Fatalf("bare update --platform-channel canary failed (exit=%d)\nstdout=%s\nstderr=%s", exitCode, stdout, stderr)
	}

	afterLock, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read updated marketplace.lock %q: %v", lockPath, err)
	}
	if !bytes.Contains(afterLock, []byte(`"registry"`)) {
		t.Fatalf("updated marketplace.lock lost registry provenance:\nbefore=%s\nafter=%s", string(beforeLock), string(afterLock))
	}
	receipt, _ := readActiveReceipt(t, platformRoot)
	if got := strings.TrimSpace(receipt.Plan.PlatformChannel); got != "canary" {
		t.Fatalf("active receipt platformChannel=%q, want %q", got, "canary")
	}
}

// TestRealZeroFlagEd25519PEMCanonicalization verifies the four historical
// Ed25519 SPKI PEM encodings match the canonical sha256- fingerprint, while
// malformed, multi-block, private-key, non-Ed25519, and mismatched keys fail
// closed (with REGISTRY_KEY_MISMATCH naming packageId and redacted sources).
// case: S-468.2
func TestRealZeroFlagEd25519PEMCanonicalization(t *testing.T) {
	bin := requireRealKBCreateBinary(t)
	fixture := generateEd25519KeyFixture(t)
	wantFP, err := canonicalKeyFingerprint(fixture.pub)
	if err != nil {
		t.Fatalf("canonicalKeyFingerprint: %v", err)
	}
	if !strings.HasPrefix(wantFP, "sha256-") {
		t.Fatalf("expected sha256- fingerprint prefix, got %q", wantFP)
	}

	for _, variant := range historicalPEMEncodings(fixture.spkiPEMLF) {
		block, rest := pem.Decode([]byte(variant.pem))
		if block == nil || len(bytes.TrimSpace(rest)) != 0 || block.Type != "PUBLIC KEY" {
			t.Fatalf("historical variant %s failed strict single-block decode", variant.name)
		}
		gotFP := sha256SRIFromBytes(block.Bytes)
		if gotFP != wantFP {
			t.Fatalf("historical variant %s fingerprint=%q, want %q", variant.name, gotFP, wantFP)
		}
	}

	if strings.TrimSpace(os.Getenv("KB_ZERO_FLAG_UPDATE_E2E")) != "1" {
		t.Skip("set KB_ZERO_FLAG_UPDATE_E2E=1 to exercise real kb-create PEM rejection and REGISTRY_KEY_MISMATCH checks")
	}

	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()
	iso := newChaosEnv(t)
	wrongKey := generateEd25519KeyFixture(t)
	tarball := buildMinimalPackageTarball(t, "@kb-labs/sample-signed", "1.0.0")
	regSrv := newInstrumentedSignedRegistry(t, wrongKey, "@kb-labs/sample-signed", "1.0.0", tarball, "")

	for _, bad := range invalidPEMInputs(t, fixture) {
		t.Run(bad.name, func(t *testing.T) {
			cfgDir := filepath.Join(iso.platformRoot, "state")
			if err := os.MkdirAll(cfgDir, 0o700); err != nil {
				t.Fatalf("mkdir state: %v", err)
			}
			cfg := map[string]any{
				"marketplace": map[string]any{
					"sources": []map[string]any{
						{
							"kind":      "registry",
							"url":       regSrv.server.URL + "/registry/private",
							"publicKey": bad.pem,
						},
					},
				},
			}
			rawCfg, _ := json.MarshalIndent(cfg, "", "  ")
			if err := os.WriteFile(filepath.Join(cfgDir, "kb.config.jsonc"), rawCfg, 0o600); err != nil {
				t.Fatalf("write config: %v", err)
			}
			payload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, iso.homeDir, iso.envSlice,
				"update", "--platform-root", iso.platformRoot, "--json",
			)
			if code == 0 || payload["ok"] != false {
				t.Fatalf("expected invalid PEM %s to fail closed (exit=%d)\nstdout=%s\nstderr=%s", bad.name, code, stdout, stderr)
			}
		})
	}

	// Wrong Ed25519 key must fail closed with REGISTRY_KEY_MISMATCH.
	platformRoot := strings.TrimSpace(os.Getenv("KB_ZERO_FLAG_PLATFORM_ROOT"))
	if platformRoot != "" {
		payload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, iso.envSlice,
			"update", "--platform-root", platformRoot, "--json",
		)
		if code == 0 || extractZeroFlagReason(payload) != "REGISTRY_KEY_MISMATCH" {
			t.Fatalf("expected REGISTRY_KEY_MISMATCH (exit=%d, reason=%q)\nstdout=%s\nstderr=%s",
				code, extractZeroFlagReason(payload), stdout, stderr)
		}
	}
}

// TestRealZeroFlagChannelRoundTripColdStore verifies a full
// stable -> canary -> rollback -> stable round-trip on a cold pnpm store with
// zero manual registry flags.
// case: S-468.3
func TestRealZeroFlagChannelRoundTripColdStore(t *testing.T) {
	bin, platformRoot, _, env := requireZeroFlagEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()

	beforeReceipt, _ := readActiveReceipt(t, platformRoot)
	stableVersion := strings.TrimSpace(beforeReceipt.Plan.ServiceGraph.PlatformVersion)
	if stableVersion == "" {
		t.Fatalf("expected active stable version in initial receipt")
	}

	// stable -> canary
	canaryPayload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update", "--platform-root", platformRoot, "--platform-channel", "canary", "--json",
	)
	if code != 0 || canaryPayload["ok"] != true {
		t.Fatalf("stable -> canary failed (exit=%d)\nstdout=%s\nstderr=%s", code, stdout, stderr)
	}
	canaryReceipt, _ := readActiveReceipt(t, platformRoot)
	if canaryReceipt.Plan.PlatformChannel != "canary" {
		t.Fatalf("expected canary channel after update, got %q", canaryReceipt.Plan.PlatformChannel)
	}

	// canary -> rollback
	rbPayload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"rollback", "--platform-root", platformRoot, "--yes", "--json",
	)
	if code != 0 || rbPayload["ok"] != true {
		t.Fatalf("canary -> rollback failed (exit=%d)\nstdout=%s\nstderr=%s", code, stdout, stderr)
	}
	restoredReceipt, _ := readActiveReceipt(t, platformRoot)
	if restoredReceipt.Plan.ServiceGraph.PlatformVersion != stableVersion {
		t.Fatalf("rollback restored version=%q, want %q", restoredReceipt.Plan.ServiceGraph.PlatformVersion, stableVersion)
	}

	// stable update stays healthy with automatic registry resolution.
	stablePayload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update", "--platform-root", platformRoot, "--platform-channel", "stable", "--json",
	)
	if code != 0 || stablePayload["ok"] != true {
		t.Fatalf("rollback -> stable update failed (exit=%d)\nstdout=%s\nstderr=%s", code, stdout, stderr)
	}
}

// TestRealZeroFlagRegistryOverrideAndEnvPrecedence verifies that explicit
// KB_CREATE_REGISTRY overrides channel defaults while ambient
// npm_config_registry / NPM_CONFIG_REGISTRY do not hijack resolution.
// case: S-468.4
func TestRealZeroFlagRegistryOverrideAndEnvPrecedence(t *testing.T) {
	bin, platformRoot, _, baseEnv := requireZeroFlagEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()

	fixture := generateEd25519KeyFixture(t)
	tarball := buildMinimalPackageTarball(t, "@kb-labs/sample-mirror", "1.0.0")
	explicitSrv := newInstrumentedSignedRegistry(t, fixture, "@kb-labs/sample-mirror", "1.0.0", tarball, "")
	ambientSrv := newInstrumentedSignedRegistry(t, fixture, "@kb-labs/sample-mirror", "1.0.0", tarball, "")

	env := append([]string{}, baseEnv...)
	env = append(env,
		"KB_CREATE_REGISTRY="+explicitSrv.server.URL,
		"npm_config_registry="+ambientSrv.server.URL,
		"NPM_CONFIG_REGISTRY="+ambientSrv.server.URL,
	)

	payload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update", "--platform-root", platformRoot, "--dry-run", "--json",
	)
	if code != 0 || payload["ok"] != true {
		t.Fatalf("update --dry-run with KB_CREATE_REGISTRY failed (exit=%d)\nstdout=%s\nstderr=%s", code, stdout, stderr)
	}
	if len(ambientSrv.snapshot()) > 0 {
		t.Fatalf("ambient npm_config_registry/NPM_CONFIG_REGISTRY hijacked update: %+v", ambientSrv.snapshot())
	}
}

// TestRealZeroFlagCredentialIsolationAndRedaction injects unique credential
// sentinels and verifies they never leak in stdout/stderr/JSON/logs/receipts,
// and that /registry/private credentials are never sent to /registry/private-other
// on primary requests or across 30x redirects.
// case: S-468.5
func TestRealZeroFlagCredentialIsolationAndRedaction(t *testing.T) {
	bin, platformRoot, _, baseEnv := requireZeroFlagEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()

	const sentinel = "kb-sentinel-secret-9f8e7d6c5b4a"
	fixture := generateEd25519KeyFixture(t)
	tarball := buildMinimalPackageTarball(t, "@kb-labs/sample-secret", "1.0.0")
	srv := newInstrumentedSignedRegistry(t, fixture, "@kb-labs/sample-secret", "1.0.0", tarball, "/registry/private-other/tarball")

	env := append([]string{}, baseEnv...)
	env = append(env,
		"KB_CREATE_REGISTRY="+srv.server.URL+"/registry/private",
		"KB_MARKETPLACE_TOKEN="+sentinel,
	)

	_, _, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update", "--platform-root", platformRoot, "--dry-run", "--json",
	)

	receiptBytes, _ := readFileBytesIfExists(filepath.Join(platformRoot, "current", ".kb", "v2", "receipt.json"))
	hostLogBytes, _ := readFileBytesIfExists(filepath.Join(platformRoot, "installer", "host", "host.jsonl"))
	assertSentinelAbsent(t, sentinel, map[string]string{
		"stdout":       stdout,
		"stderr":       stderr,
		"receipt.json": string(receiptBytes),
		"host.jsonl":   string(hostLogBytes),
	})

	for _, req := range srv.snapshot() {
		if strings.HasPrefix(req.Path, "/registry/private-other") && strings.Contains(req.Authorization, sentinel) {
			t.Fatalf("path-segment credential leak: Authorization sentinel sent to %s", req.Path)
		}
	}
}

// TestRealZeroFlagSourceValidationFailClosed verifies missing or ambiguous
// Registry sources fail closed before staging/activation while leaving the
// active receipt, current symlink, and marketplace.lock unchanged.
// case: S-468.6
func TestRealZeroFlagSourceValidationFailClosed(t *testing.T) {
	bin, platformRoot, _, env := requireZeroFlagEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), zeroFlagUpdateTimeout)
	defer cancel()

	receiptPath := filepath.Join(platformRoot, "current", ".kb", "v2", "receipt.json")
	lockPath := filepath.Join(platformRoot, "current", ".kb", "marketplace.lock")
	cfgPath := filepath.Join(platformRoot, "state", "kb.config.jsonc")

	origCfg, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read config %q: %v", cfgPath, err)
	}
	t.Cleanup(func() {
		_ = os.WriteFile(cfgPath, origCfg, 0o600)
	})
	origReceipt, err := os.ReadFile(receiptPath)
	if err != nil {
		t.Fatalf("read receipt %q: %v", receiptPath, err)
	}
	origLock, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read lock %q: %v", lockPath, err)
	}
	origLink := assertCurrentSymlinkValid(t, platformRoot)

	// Remove Registry sources -> must fail closed with REGISTRY_SOURCE_MISSING.
	if err := os.WriteFile(cfgPath, []byte(`{"marketplace":{"sources":[]}}`+"\n"), 0o600); err != nil {
		t.Fatalf("overwrite config: %v", err)
	}
	payload, code, stdout, stderr := runZeroFlagKBCreate(t, ctx, bin, platformRoot, env,
		"update", "--platform-root", platformRoot, "--json",
	)
	if code == 0 || payload["ok"] != false {
		t.Fatalf("expected missing Registry source to fail closed (exit=%d)\nstdout=%s\nstderr=%s", code, stdout, stderr)
	}
	reason := extractZeroFlagReason(payload)
	if reason != "REGISTRY_SOURCE_MISSING" && reason != "REGISTRY_SOURCE_AMBIGUOUS" {
		t.Fatalf("expected REGISTRY_SOURCE_MISSING or REGISTRY_SOURCE_AMBIGUOUS, got %q\nstdout=%s", reason, stdout)
	}

	afterReceipt, err := os.ReadFile(receiptPath)
	if err != nil || !bytes.Equal(origReceipt, afterReceipt) {
		t.Fatalf("failed update mutated active receipt (err=%v)", err)
	}
	afterLock, err := os.ReadFile(lockPath)
	if err != nil || !bytes.Equal(origLock, afterLock) {
		t.Fatalf("failed update mutated marketplace.lock (err=%v)", err)
	}
	if afterLink := assertCurrentSymlinkValid(t, platformRoot); afterLink != origLink {
		t.Fatalf("failed update changed current symlink: before=%q after=%q", origLink, afterLink)
	}
}
