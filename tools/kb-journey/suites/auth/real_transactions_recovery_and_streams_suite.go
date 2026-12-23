package auth

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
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
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

var (
	issuedRecoverySecretsMu sync.Mutex
	issuedRecoverySecrets   []string
)

func trackIssuedRecoverySecret(code string) {
	if code == "" {
		return
	}
	issuedRecoverySecretsMu.Lock()
	issuedRecoverySecrets = append(issuedRecoverySecrets, code)
	issuedRecoverySecretsMu.Unlock()
}

func resetIssuedRecoverySecrets() {
	issuedRecoverySecretsMu.Lock()
	issuedRecoverySecrets = nil
	issuedRecoverySecretsMu.Unlock()
}

func snapshotIssuedRecoverySecrets() []string {
	issuedRecoverySecretsMu.Lock()
	defer issuedRecoverySecretsMu.Unlock()
	out := make([]string, len(issuedRecoverySecrets))
	copy(out, issuedRecoverySecrets)
	return out
}

func redactSensitiveOutput(s string, secrets ...string) string {
	out := s
	for _, secret := range secrets {
		if secret != "" {
			out = strings.ReplaceAll(out, secret, "[REDACTED]")
		}
	}
	return out
}

func formatRecoveryFailureDiagnostic(cmdName string, exitCode int, err error, stdout, stderr, rawCode string) string {
	if rawCode == "" {
		return fmt.Sprintf("%s failed: exit=%d err=%v [stdout/stderr suppressed: secret state unestablished]", cmdName, exitCode, err)
	}
	safeOut := trimOut(redactSensitiveOutput(stdout, rawCode))
	safeErr := trimOut(redactSensitiveOutput(stderr, rawCode))
	return fmt.Sprintf("%s failed: exit=%d err=%v out=%s stderr=%s", cmdName, exitCode, err, safeOut, safeErr)
}

var (
	builtKBCreateMu    sync.Mutex
	builtKBCreatePath  string
	builtKBCreateProv  string
	builtKBCreateErr   error
)

func buildCheckoutKBCreate(repoRoot string) (string, string, error) {
	builtKBCreateMu.Lock()
	defer builtKBCreateMu.Unlock()
	if builtKBCreatePath != "" {
		if _, err := os.Stat(builtKBCreatePath); err == nil {
			return builtKBCreatePath, builtKBCreateProv, nil
		}
	}
	tmpDir, err := os.MkdirTemp("", "kb-journey-kb-create-*")
	if err != nil {
		builtKBCreateErr = err
		return "", "", err
	}
	outBin := filepath.Join(tmpDir, "kb-create")
	kbCreateSrcDir := filepath.Join(repoRoot, "tools", "kb-create")
	buildCmd := exec.Command("go", "build", "-o", outBin, ".")
	buildCmd.Dir = kbCreateSrcDir
	var buildOut bytes.Buffer
	buildCmd.Stdout = &buildOut
	buildCmd.Stderr = &buildOut
	if err := buildCmd.Run(); err != nil {
		_ = os.RemoveAll(tmpDir)
		builtKBCreateErr = fmt.Errorf("go build tools/kb-create failed: %w (%s)", err, trimOut(buildOut.String()))
		return "", "", builtKBCreateErr
	}
	commit := "unknown"
	if revOut, revErr := exec.Command("git", "-C", repoRoot, "rev-parse", "--short", "HEAD").Output(); revErr == nil {
		commit = strings.TrimSpace(string(revOut))
	}
	dirty := "clean"
	if stOut, stErr := exec.Command("git", "-C", repoRoot, "status", "--porcelain", "--", "tools/kb-create").Output(); stErr == nil && strings.TrimSpace(string(stOut)) != "" {
		dirty = "dirty"
	}
	builtKBCreatePath = outBin
	builtKBCreateProv = fmt.Sprintf("commit=%s state=%s path=%s", commit, dirty, outBin)
	builtKBCreateErr = nil
	return builtKBCreatePath, builtKBCreateProv, nil
}

// AuthTransactionsRecoveryAndStreamsConfig configures the
// auth-transactions-recovery-and-streams Go Journey suite.
type AuthTransactionsRecoveryAndStreamsConfig struct {
	RepoRoot     string
	CLIScript    string
	KBCreateBin  string
	RecoverBinJS string
	HarnessJS    string
	CLITimeout   time.Duration
	Env          map[string]string
}

type txRecoveryHarnessInfo struct {
	Ready         bool   `json:"ready"`
	GatewayURL    string `json:"gatewayUrl"`
	GatewayPort   int    `json:"gatewayPort"`
	UpstreamPort  int    `json:"upstreamPort"`
	ControlURL    string `json:"controlUrl"`
	PlatformRoot  string `json:"platformRoot"`
	DBPath        string `json:"dbPath"`
	TenantID      string `json:"tenantId"`
	OwnerEmail    string `json:"ownerEmail"`
	OwnerPassword string `json:"ownerPassword"`
}

type txRecoverySession struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	info   txRecoveryHarnessInfo
	stderr *bytes.Buffer
	once   sync.Once
}

func (s *txRecoverySession) close() {
	s.once.Do(func() {
		if s.info.ControlURL != "" {
			req, err := http.NewRequest(http.MethodPost, s.info.ControlURL+"/shutdown", nil)
			if err == nil {
				c := &http.Client{Timeout: 3 * time.Second}
				if resp, doErr := c.Do(req); doErr == nil {
					_ = resp.Body.Close()
				}
			}
		}
		done := make(chan struct{})
		go func() {
			_ = s.cmd.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			s.cancel()
			<-done
		}
	})
}

// NewAuthTransactionsRecoveryAndStreamsSuite returns the real binary-backed Go
// Journey suite `"auth-transactions-recovery-and-streams"` claiming 21 steps:
// S-399.4, S-399.10, S-399.11, S-399.6, S-399.14, S-399.15,
// S-400.5, S-400.7, S-400.13, S-400.14, S-400.15, S-400.17,
// S-400.12, S-400.16,
// S-401.8, S-402.3, S-402.6, S-402.8, S-403.6,
// S-402.7, S-403.7.
func NewAuthTransactionsRecoveryAndStreamsSuite(cfg AuthTransactionsRecoveryAndStreamsConfig) *cases.Suite {
	resolved := normalizeTxRecoveryConfig(cfg)
	suite := cases.NewSuite("auth-transactions-recovery-and-streams")

	suite.Step("concurrent JIT provisioning creates single User and identity", []string{"S-399.4"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/tx-jit", nil)
		})
	})
	suite.Step("concurrent invite activation and revoke serialization", []string{"S-399.10"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/invite-race", nil)
		})
	})
	suite.Step("atomic rollback on mid-transaction onboarding failure", []string{"S-399.11"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/tx-rollback", nil)
		})
	})
	suite.Step("disable user bumps policyRevision and terminates live streams <= 1s", []string{"S-399.6"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/disable-user-revocation", map[string]any{})
		})
	})
	suite.Step("controlled clock boundary for maxGroupClaimAgeMs and requireFreshClaims", []string{"S-399.14"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/fresh-claims-clock-boundary", nil)
		})
	})
	suite.Step("authoritative policyRevision enforced with disconnected eventBus and KV", []string{"S-399.15"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/split-brain", nil)
		})
	})
	suite.Step("offline kb-create doctor --recover issues 0600 single-use code", []string{"S-400.5"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return runOfflineRecoverIssue(ctx, resolved, h)
		})
	})
	suite.Step("recovery code replay, expiry, concurrency, and rate limiting", []string{"S-400.7"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return runRecoveryExchangeNegatives(ctx, h)
		})
	})
	suite.Step("offline kb-create doctor --recover refuses while service is listening", []string{"S-400.13"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return runRecoverRefusesActiveService(ctx, resolved, h)
		})
	})
	suite.Step("multi-tenant --tenant and passwordless SSO Owner recovery", []string{"S-400.14"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return runRecoverMultiTenantAndPasswordless(ctx, resolved, h)
		})
	})
	suite.Step("recovery 0700/0600 symlink and mode rollback with INV-08 zero leak", []string{"S-400.15"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/recovery-symlink-rollback", nil)
		})
	})
	suite.Step("CLI kb auth recover --code-stdin exchanges and invalidates code", []string{"S-400.17"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return runCLIRecoverCodeStdin(ctx, resolved, h)
		})
	})
	suite.Step("concurrent role demotion invalidates stale expectedPolicyRevision grant", []string{"S-400.12"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/demotion-race", nil)
		})
	})
	suite.Step("non-guessing multi-admin RBAC startup migration", []string{"S-400.16"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/rbac-migration", nil)
		})
	})
	suite.Step("scoped PAT alternation across HTTP, MCP, and real WebSocket upgrades", []string{"S-401.8"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/pat-alternation-http-mcp-ws", map[string]any{})
		})
	})
	suite.Step("plugin access enforcement and live revocation on SSE and WS streams", []string{"S-402.3"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/plugin-stream-tier1-revocation", map[string]any{})
		})
	})
	suite.Step("project-bound /api/v1/execute routing with NDJSON parsing and 503 fail-closed", []string{"S-402.6"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/execute-project-bound-hosts", map[string]any{})
		})
	})
	suite.Step("global /clients/connect denies cross-project execution subscribe/cancel", []string{"S-402.8"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertCrossProjectClientsConnectDenied(h)
		})
	})
	suite.Step("capability-gated plugin stream revocation and IPC caller parity", []string{"S-403.6"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/capability-stream-revocation-and-caller", map[string]any{})
		})
	})
	suite.Step("workflow interactive step and AutomationGrant deny ungranted plugin", []string{"S-402.7"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/workflow-ungranted-denial", nil)
		})
	})
	suite.Step("workflow InitiatingPrincipalRef constrained PAT and AutomationGrant continuity", []string{"S-403.7"}, func(ctx *cases.Context) error {
		return withTxRecoveryHarness(ctx, resolved, func(h *txRecoverySession) error {
			return assertControlOK(h.info.ControlURL, "/run/workflow-principal-continuity", nil)
		})
	})

	return suite
}

func normalizeTxRecoveryConfig(cfg AuthTransactionsRecoveryAndStreamsConfig) AuthTransactionsRecoveryAndStreamsConfig {
	out := cfg
	if strings.TrimSpace(out.RepoRoot) == "" {
		if root, err := detectAuthRepoRoot(); err == nil {
			out.RepoRoot = root
		}
	}
	if strings.TrimSpace(out.CLIScript) == "" && out.RepoRoot != "" {
		out.CLIScript = filepath.Join(out.RepoRoot, "cli", "bin", "dist", "bin.js")
	}
	if strings.TrimSpace(out.RecoverBinJS) == "" && out.RepoRoot != "" {
		// R3-T9: invoke the real built production recover-bin.js from @kb-labs/gateway-app.
		out.RecoverBinJS = filepath.Join(out.RepoRoot, "services", "gateway", "app", "dist", "recover-bin.js")
	}
	if strings.TrimSpace(out.KBCreateBin) == "" {
		if envBin := strings.TrimSpace(os.Getenv("KB_CREATE_BIN")); envBin != "" {
			out.KBCreateBin = envBin
		}
	}
	if strings.TrimSpace(out.HarnessJS) == "" && out.RepoRoot != "" {
		out.HarnessJS = filepath.Join(out.RepoRoot, "tools", "kb-journey", "suites", "auth", "testdata", "tx_recovery_streams_harness.mjs")
	}
	if out.CLITimeout <= 0 {
		out.CLITimeout = defaultAuthCLITimeout
	}
	return out
}

func withTxRecoveryHarness(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, fn func(*txRecoverySession) error) error {
	if _, err := os.Stat(cfg.HarnessJS); err != nil {
		return fmt.Errorf("missing auth tx/recovery/streams harness %q: %w", cfg.HarnessJS, err)
	}
	hCtx, cancel := context.WithCancel(safeBaseContext(ctx.Ctx))
	cmd := exec.CommandContext(hCtx, "node", cfg.HarnessJS)
	cmd.Env = mergeEnvSlice(os.Environ(), cfg.Env)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		cancel()
		return fmt.Errorf("start tx/recovery/streams harness: %w", err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("read tx/recovery harness readiness: %w (stderr=%s)", err, trimOut(stderr.String()))
	}
	var info txRecoveryHarnessInfo
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &info); err != nil || !info.Ready {
		cancel()
		_ = cmd.Wait()
		return fmt.Errorf("invalid tx/recovery harness payload %q (stderr=%s)", line, trimOut(stderr.String()))
	}
	sess := &txRecoverySession{cmd: cmd, cancel: cancel, info: info, stderr: &stderr}
	defer sess.close()
	return fn(sess)
}

func assertControlOK(controlURL, path string, payload any) error {
	method := http.MethodGet
	if payload != nil {
		method = http.MethodPost
	}
	st, body, err := doHTTPJSON(method, controlURL+path, nil, payload)
	if err != nil {
		return fmt.Errorf("control call %s failed: %w", path, err)
	}
	if st != http.StatusOK {
		return fmt.Errorf("control call %s returned HTTP %d: %v", path, st, body)
	}
	if okVal, _ := body["ok"].(bool); !okVal {
		return fmt.Errorf("control call %s did not report ok=true: %v", path, body)
	}
	return nil
}

func assertCrossProjectClientsConnectDenied(h *txRecoverySession) error {
	st, body, err := doHTTPJSON(http.MethodPost, h.info.ControlURL+"/run/clients-connect-cross-project", nil, map[string]any{})
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("cross-project WS check failed: %d err=%v body=%v", st, err, body)
	}
	if okVal, _ := body["ok"].(bool); !okVal {
		return fmt.Errorf("cross-project WS check did not report ok=true: %v", body)
	}
	execID, _ := body["executionId"].(string)
	if execID == "" {
		return errors.New("cross-project WS check did not start a real execution")
	}
	if posOk, _ := body["positiveControlOk"].(bool); !posOk {
		return fmt.Errorf("authorized subscriber positive control failed: %v", body)
	}
	subReply, _ := body["subReply"].(map[string]any)
	if subReply["type"] != "client:error" || subReply["code"] != "FORBIDDEN" || subReply["executionId"] != execID {
		return fmt.Errorf("expected client:error FORBIDDEN on unauthorized subscribe, got %v", subReply)
	}
	cancelReply, _ := body["cancelReply"].(map[string]any)
	if cancelReply["type"] != "client:error" || cancelReply["code"] != "FORBIDDEN" || cancelReply["executionId"] != execID {
		return fmt.Errorf("expected client:error FORBIDDEN on unauthorized cancel, got %v", cancelReply)
	}
	if stillActive, _ := body["executionStillActive"].(bool); !stillActive {
		return fmt.Errorf("expected execution to remain active after unauthorized cancel: %v", body)
	}
	if exitCode, _ := body["finalExitCode"].(float64); exitCode != 0 {
		return fmt.Errorf("expected clean exitCode 0 after authorized completion, got %v", body["finalExitCode"])
	}
	return nil
}

func prepareKBCreateRecoverRoot(repoRoot, tRoot, dbPath, recoverBinJS string, port int, tenantID string) (string, string, error) {
	installRoot := filepath.Join(tRoot, "platform")
	versionKey := "1.0.0"
	versionDir := filepath.Join(installRoot, "versions", versionKey)
	currentLink := filepath.Join(installRoot, "current")
	receiptPath := filepath.Join(versionDir, ".kb", "v2", "receipt.json")
	layoutContractDst := filepath.Join(versionDir, ".kb", "v2", "platform-layout.json")
	genCfgPath := filepath.Join(versionDir, ".kb", "generated", "platform.json")
	const installationID = "0123456789abcdef0123456789abcdef"

	for _, d := range []string{
		filepath.Dir(receiptPath),
		filepath.Dir(genCfgPath),
		filepath.Join(versionDir, ".kb", "data"),
		filepath.Join(installRoot, "state"),
		filepath.Join(installRoot, "installer"),
	} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return "", "", err
		}
	}
	layoutContractSrc := filepath.Join(repoRoot, "tools", "kb-create", "v2", "contracts", "platform-layout.json")
	layoutContractBytes, err := os.ReadFile(layoutContractSrc)
	if err != nil {
		return "", "", fmt.Errorf("read platform-layout.json contract: %w", err)
	}
	if err := os.WriteFile(layoutContractDst, layoutContractBytes, 0o600); err != nil {
		return "", "", err
	}
	if err := os.Symlink(filepath.Join("versions", versionKey), currentLink); err != nil && !os.IsExist(err) {
		return "", "", err
	}
	// Match a real installed platform layout without escaping symlinks (kb-create rejects
	// symlinks leaving installRoot with KB_INSTALL_LAYOUT_UNSUPPORTED): materialize a minimal
	// real package entry that re-exports the built checkout @kb-labs/adapters-sqlite module.
	sqlitePkgDir := filepath.Join(versionDir, "node_modules", "@kb-labs", "adapters-sqlite")
	if err := os.MkdirAll(sqlitePkgDir, 0o700); err != nil {
		return "", "", err
	}
	realSqlitePath := filepath.Join(repoRoot, "adapters", "sqlite", "dist", "index.js")
	sqlitePkgJSON, _ := json.Marshal(map[string]any{
		"name":    "@kb-labs/adapters-sqlite",
		"version": "1.0.0",
		"type":    "module",
		"exports": map[string]string{".": "./index.js"},
	})
	if err := os.WriteFile(filepath.Join(sqlitePkgDir, "package.json"), append(sqlitePkgJSON, '\n'), 0o600); err != nil {
		return "", "", err
	}
	reexportSrc := fmt.Sprintf("export * from %q;\nexport { default } from %q;\n", realSqlitePath, realSqlitePath)
	if err := os.WriteFile(filepath.Join(sqlitePkgDir, "index.js"), []byte(reexportSrc), 0o600); err != nil {
		return "", "", err
	}
	ownerRaw, _ := json.Marshal(map[string]any{
		"schema":              "kb.create.installation-owner/v1",
		"installationId":      installationID,
		"initialInstallState": "in-progress",
	})
	if err := os.WriteFile(filepath.Join(installRoot, "ownership.json"), append(ownerRaw, '\n'), 0o600); err != nil {
		return "", "", err
	}
	layoutRaw, _ := json.Marshal(map[string]any{
		"schema":         "kb.create.installation-layout/v2",
		"installationId": installationID,
		"initialTarget":  versionKey,
	})
	if err := os.WriteFile(filepath.Join(installRoot, "installer", "layout.json"), append(layoutRaw, '\n'), 0o600); err != nil {
		return "", "", err
	}
	rec := map[string]any{
		"schema":         "kb.create.receipt/v3",
		"id":             "journey-recover-receipt",
		"installationId": installationID,
		"plan": map[string]any{
			"request": map[string]any{
				"platformRoot": currentLink,
				"values": map[string]string{
					"gateway.access.mode": `"secured"`,
				},
			},
			"host": map[string]any{
				"command":   "true",
				"healthUrl": fmt.Sprintf("http://127.0.0.1:%d/health", port),
				"recover": map[string]any{
					"command": "node",
					"args": []string{
						recoverBinJS,
						"--owner-code",
						"--platform-root", versionDir,
						"--db", dbPath,
						"--host", "127.0.0.1",
						"--port", fmt.Sprint(port),
					},
				},
			},
			"serviceGraph": map[string]any{
				"platformVersion": "1.0.0",
				"services":        []map[string]any{{"id": "gateway", "port": port}},
			},
		},
	}
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return "", "", err
	}
	if err := os.WriteFile(receiptPath, raw, 0o600); err != nil {
		return "", "", err
	}
	if err := os.WriteFile(genCfgPath, []byte("{}\n"), 0o600); err != nil {
		return "", "", err
	}
	kbCfg := map[string]any{
		"platform": map[string]any{
			"deployment": map[string]any{"topology": "cloud"},
			"adapters": map[string]any{
				"documentDatabase": "@kb-labs/adapters-sqlite",
			},
			"adapterOptions": map[string]any{
				"documentDatabase": map[string]any{"filename": dbPath},
			},
		},
		"gateway": map[string]any{
			"host": "127.0.0.1",
			"port": port,
			"auth": map[string]any{
				"bootstrap": map[string]any{"tenantId": tenantID},
			},
		},
	}
	cfgRaw, _ := json.MarshalIndent(kbCfg, "", "  ")
	if err := os.WriteFile(filepath.Join(versionDir, ".kb", "kb.config.json"), cfgRaw, 0o600); err != nil {
		return "", "", err
	}
	return installRoot, filepath.Join(versionDir, ".kb", "recovery", "owner-recovery.code"), nil
}

func writeRecoveryProvenanceSidecar(ctx *cases.Context, prov, recoverBinJS string) {
	if ctx == nil || strings.TrimSpace(prov) == "" {
		return
	}
	evDir := ctx.EvidenceDir()
	if evDir == "" {
		return
	}
	if err := os.MkdirAll(evDir, 0o700); err != nil {
		return
	}
	payload := map[string]any{
		"kbCreateProvenance": prov,
		"recoverEntrypoint":  recoverBinJS,
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return
	}
	data := append(raw, '\n')
	sum := sha256.Sum256(data)
	p := filepath.Join(evDir, fmt.Sprintf("recovery-build-provenance-%x.json", sum[:6]))
	if _, statErr := os.Stat(p); os.IsNotExist(statErr) {
		tmp, err := os.CreateTemp(evDir, "recovery-build-provenance-*.tmp")
		if err != nil {
			return
		}
		tmpPath := tmp.Name()
		if _, wErr := tmp.Write(data); wErr != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpPath)
			return
		}
		_ = tmp.Chmod(0o600)
		if cErr := tmp.Close(); cErr != nil {
			_ = os.Remove(tmpPath)
			return
		}
		if rErr := os.Rename(tmpPath, p); rErr != nil {
			_ = os.Remove(tmpPath)
			return
		}
	}
	_ = ctx.RecordSidecarFile("build-provenance", p)
}

func runKBCreateRecover(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, homeDir string, args ...string) (authCLIResult, error) {
	kbCreateBin := cfg.KBCreateBin
	prov := ""
	if strings.TrimSpace(kbCreateBin) == "" {
		built, builtProv, err := buildCheckoutKBCreate(cfg.RepoRoot)
		if err != nil {
			return authCLIResult{}, fmt.Errorf("build checkout kb-create: %w", err)
		}
		kbCreateBin = built
		prov = builtProv
	} else {
		builtKBCreateMu.Lock()
		if builtKBCreatePath == kbCreateBin && builtKBCreateProv != "" {
			prov = builtKBCreateProv
		}
		builtKBCreateMu.Unlock()
		if prov == "" {
			commit := "unknown"
			if revOut, revErr := exec.Command("git", "-C", cfg.RepoRoot, "rev-parse", "--short", "HEAD").Output(); revErr == nil {
				commit = strings.TrimSpace(string(revOut))
			}
			dirty := "clean"
			if stOut, stErr := exec.Command("git", "-C", cfg.RepoRoot, "status", "--porcelain", "--", "tools/kb-create").Output(); stErr == nil && strings.TrimSpace(string(stOut)) != "" {
				dirty = "dirty"
			}
			prov = fmt.Sprintf("commit=%s state=%s path=%s", commit, dirty, kbCreateBin)
		}
	}
	writeRecoveryProvenanceSidecar(ctx, prov, cfg.RecoverBinJS)
	if _, err := os.Stat(kbCreateBin); err != nil {
		return authCLIResult{}, fmt.Errorf("missing kb-create binary %q: %w", kbCreateBin, err)
	}
	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, kbCreateBin, args...)
	cmd.Env = mergeEnvSlice(os.Environ(), map[string]string{
		"HOME":              homeDir,
		"XDG_CONFIG_HOME":   filepath.Join(homeDir, ".config"),
		"XDG_DATA_HOME":     filepath.Join(homeDir, ".local", "share"),
		"XDG_STATE_HOME":    filepath.Join(homeDir, ".local", "state"),
		"KB_INSTALL_HOME":   homeDir,
		"NO_COLOR":          "1",
	})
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
			return authCLIResult{}, fmt.Errorf("run kb-create %v: %w", args, err)
		}
	}
	// T13: suppress raw stdout/stderr BEFORE RecordInvocation so a regressed process
	// that prints a recovery secret can NEVER persist that secret into evidence!
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    kbCreateBin,
		Argv:       args,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     "[suppressed-sensitive-recovery-output]",
		Stderr:     "[suppressed-sensitive-recovery-output]",
	})
	return authCLIResult{exitCode: exitCode, stdout: stdout.String(), stderr: stderr.String()}, nil
}

func pickUnusedLocalPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = l.Close() }()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func runOfflineRecoverIssue(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, h *txRecoverySession) error {
	workDir, err := os.MkdirTemp("", "kb-rec-offline-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(workDir) }()
	homeDir := filepath.Join(workDir, "home")
	_ = os.MkdirAll(homeDir, 0o700)
	dbPath := filepath.Join(workDir, "offline.sqlite")
	unusedPort, err := pickUnusedLocalPort()
	if err != nil {
		return err
	}
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":   dbPath,
		"tenantId": "default",
		"email":    "offline-owner@corp.test",
	}); err != nil {
		return err
	}
	platformRoot, codePath, err := prepareKBCreateRecoverRoot(cfg.RepoRoot, workDir, dbPath, cfg.RecoverBinJS, unusedPort, "default")
	if err != nil {
		return err
	}
	res, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", platformRoot, "--recover", "--tenant", "default", "--yes", "--json")
	rawCodeBytes, readErr := os.ReadFile(codePath)
	rawCode := ""
	if readErr == nil {
		rawCode = strings.TrimSpace(string(rawCodeBytes))
		trackIssuedRecoverySecret(rawCode)
	}
	if err != nil || res.exitCode != 0 {
		// R2-M8: completely suppress raw stdout/stderr when secret state is unestablished!
		return errors.New(formatRecoveryFailureDiagnostic("kb-create doctor --recover", res.exitCode, err, res.stdout, res.stderr, rawCode))
	}
	if readErr != nil {
		return fmt.Errorf("expected 0600 recovery code file at %s: %w", codePath, readErr)
	}
	// INV-08: zero recovery secret bytes in stdout/stderr/JSON!
	if strings.Contains(res.stdout, rawCode) || strings.Contains(res.stderr, rawCode) {
		return errors.New("INV-08 violation: raw recovery code leaked in kb-create stdout/stderr")
	}
	// L1: decode base64url encoding and assert exact 32 raw bytes (256 bits) of entropy!
	decoded, decErr := base64.RawURLEncoding.DecodeString(rawCode)
	if decErr != nil {
		return fmt.Errorf("recovery code is not valid base64url: %w", decErr)
	}
	if len(decoded) != 32 {
		return fmt.Errorf("expected 32 raw bytes (256-bit) recovery code, got %d bytes", len(decoded))
	}
	// L2: check os.Stat error BEFORE calling Mode() so failed stat never panics!
	dirInfo, err := os.Stat(filepath.Dir(codePath))
	if err != nil {
		return fmt.Errorf("stat recovery dir failed: %w", err)
	}
	if dirInfo.Mode().Perm() != 0o700 {
		return fmt.Errorf("expected 0700 recovery dir mode, got %v", dirInfo.Mode().Perm())
	}
	fileInfo, err := os.Stat(codePath)
	if err != nil {
		return fmt.Errorf("stat recovery file failed: %w", err)
	}
	if fileInfo.Mode().Perm() != 0o600 {
		return fmt.Errorf("expected 0600 recovery file mode, got %v", fileInfo.Mode().Perm())
	}
	return nil
}

func fetchRecoveryDBSnapshot(controlURL, dbPath string) (string, map[string]any, error) {
	st, body, err := doHTTPJSON(http.MethodPost, controlURL+"/run/recovery-db-snapshot", nil, map[string]any{
		"dbPath": dbPath,
	})
	if err != nil || st != http.StatusOK {
		return "", nil, fmt.Errorf("recovery-db-snapshot failed: status=%d err=%v body=%v", st, err, body)
	}
	snap, _ := body["snapshot"].(map[string]any)
	raw, err := json.Marshal(snap)
	if err != nil {
		return "", nil, err
	}
	counts, _ := snap["counts"].(map[string]any)
	return string(raw), counts, nil
}

func runRecoverRefusesActiveService(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, h *txRecoverySession) error {
	workDir, err := os.MkdirTemp("", "kb-rec-active-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(workDir) }()
	homeDir := filepath.Join(workDir, "home")
	_ = os.MkdirAll(homeDir, 0o700)

	// (a) Active listening Host: launch a real HTTP health-responding host managed by kb-create start
	//     on an isolated port & seeded SQLite DB, and assert exact refusal code KB_INSTALL_RECOVERY_HOST_RUNNING
	//     with unchanged DB state!
	hostWork := filepath.Join(workDir, "host-active")
	_ = os.MkdirAll(hostWork, 0o700)
	hostDB := filepath.Join(hostWork, "host.sqlite")
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":      hostDB,
		"tenantId":    "default",
		"email":       "host-owner@corp.test",
		"seedSession": true,
	}); err != nil {
		return err
	}
	hostBeforeSnap, hostBeforeCounts, err := fetchRecoveryDBSnapshot(h.info.ControlURL, hostDB)
	if err != nil {
		return err
	}
	hostPort, err := pickUnusedLocalPort()
	if err != nil {
		return err
	}
	hostRoot, hostCodePath, err := prepareKBCreateRecoverRoot(cfg.RepoRoot, hostWork, hostDB, cfg.RecoverBinJS, hostPort, "default")
	if err != nil {
		return err
	}
	hostReceiptPath := filepath.Join(hostRoot, "versions", "1.0.0", ".kb", "v2", "receipt.json")
	hostRecRaw, err := os.ReadFile(hostReceiptPath)
	if err != nil {
		return err
	}
	var hostRec map[string]any
	if err := json.Unmarshal(hostRecRaw, &hostRec); err != nil {
		return err
	}
	fakeHostScript := filepath.Join(hostWork, "fake-host.mjs")
	hostScriptSrc := fmt.Sprintf(
		"import http from 'node:http';\nconst s = http.createServer((_req, res) => {\n  res.writeHead(200, {\n    'content-type': 'application/json',\n    'x-kb-host-active-work-address': 'http://127.0.0.1:%d',\n  });\n  res.end('{\"ok\":true}');\n});\ns.listen(%d, '127.0.0.1');\nprocess.on('SIGTERM', () => s.close(() => process.exit(0)));\n",
		hostPort,
		hostPort,
	)
	if err := os.WriteFile(fakeHostScript, []byte(hostScriptSrc), 0o700); err != nil {
		return err
	}
	planMap := hostRec["plan"].(map[string]any)
	hostMap := planMap["host"].(map[string]any)
	hostMap["command"] = "node"
	hostMap["args"] = []string{fakeHostScript}
	updatedHostRec, _ := json.MarshalIndent(hostRec, "", "  ")
	if err := os.WriteFile(hostReceiptPath, updatedHostRec, 0o600); err != nil {
		return err
	}
	startRes, err := runKBCreateRecover(ctx, cfg, homeDir, "start", "--platform-root", hostRoot, "--json")
	if err != nil || startRes.exitCode != 0 {
		return errors.New(formatRecoveryFailureDiagnostic("kb-create start (active host fixture)", startRes.exitCode, err, startRes.stdout, startRes.stderr, ""))
	}
	defer func() {
		_, _ = runKBCreateRecover(ctx, cfg, homeDir, "stop", "--platform-root", hostRoot, "--json")
	}()
	hostRes, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", hostRoot, "--recover", "--tenant", "default", "--yes", "--json")
	if err != nil {
		return err
	}
	if hostRes.exitCode == 0 {
		return errors.New("sub-check (a) active Host: expected kb-create doctor --recover to refuse while Host is running")
	}
	hostCombined := hostRes.stdout + "\n" + hostRes.stderr
	if !strings.Contains(hostCombined, "KB_INSTALL_RECOVERY_HOST_RUNNING") {
		return errors.New(formatRecoveryFailureDiagnostic("sub-check (a) expected exact KB_INSTALL_RECOVERY_HOST_RUNNING", hostRes.exitCode, nil, hostRes.stdout, hostRes.stderr, ""))
	}
	if _, statErr := os.Stat(hostCodePath); !os.IsNotExist(statErr) {
		return errors.New("sub-check (a) active Host: recovery code file must not be created")
	}
	hostAfterSnap, _, err := fetchRecoveryDBSnapshot(h.info.ControlURL, hostDB)
	if err != nil {
		return err
	}
	if hostBeforeSnap != hostAfterSnap {
		return fmt.Errorf("sub-check (a) active Host: SQLite DB state mutated! countsBefore=%v", hostBeforeCounts)
	}
	_, _ = runKBCreateRecover(ctx, cfg, homeDir, "stop", "--platform-root", hostRoot, "--json")

	// (b) Active listening Gateway: NO Host started, point port & healthUrl at live Gateway port!
	//     Assert exact refusal code KB_GATEWAY_RECOVERY_FAILED with "Something is listening on"
	//     (no overly broad generic recovery error matching) and unchanged SQLite DB state!
	gwWork := filepath.Join(workDir, "gw-active")
	_ = os.MkdirAll(gwWork, 0o700)
	gwDB := filepath.Join(gwWork, "gw.sqlite")
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":      gwDB,
		"tenantId":    "default",
		"email":       "gw-owner@corp.test",
		"seedSession": true,
	}); err != nil {
		return err
	}
	gwBeforeSnap, gwBeforeCounts, err := fetchRecoveryDBSnapshot(h.info.ControlURL, gwDB)
	if err != nil {
		return err
	}
	gwRoot, gwCodePath, err := prepareKBCreateRecoverRoot(cfg.RepoRoot, gwWork, gwDB, cfg.RecoverBinJS, h.info.GatewayPort, "default")
	if err != nil {
		return err
	}
	gwRes, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", gwRoot, "--recover", "--tenant", "default", "--yes", "--json")
	if err != nil {
		return err
	}
	if gwRes.exitCode == 0 {
		return errors.New("sub-check (b) active Gateway: expected kb-create doctor --recover to refuse while Gateway is listening")
	}
	if !strings.Contains(gwRes.stdout, "KB_INSTALL_RECOVERY_FAILED") || strings.Contains(gwRes.stdout, "KB_INSTALL_RECOVERY_HOST_RUNNING") {
		return errors.New(formatRecoveryFailureDiagnostic("sub-check (b) expected KB_INSTALL_RECOVERY_FAILED from kb-create", gwRes.exitCode, nil, gwRes.stdout, gwRes.stderr, ""))
	}
	// Also invoke recover-bin.js directly with --json because kb-create doctor_recovery_command.go:179
	// discards non-zero tool stdout JSON and wraps it into KB_INSTALL_RECOVERY_FAILED.
	gwVersionDir := filepath.Join(gwRoot, "versions", "1.0.0")
	gwDirectCmd := exec.CommandContext(ctx.Ctx, "node", cfg.RecoverBinJS, "--owner-code", "--platform-root", gwVersionDir, "--db", gwDB, "--host", "127.0.0.1", "--port", fmt.Sprint(h.info.GatewayPort), "--tenant", "default", "--yes", "--json")
	var gwDirectOut, gwDirectErr bytes.Buffer
	gwDirectCmd.Stdout = &gwDirectOut
	gwDirectCmd.Stderr = &gwDirectErr
	gwDirectRunErr := gwDirectCmd.Run()
	if gwDirectRunErr == nil {
		return errors.New("sub-check (b) active Gateway: expected recover-bin.js to refuse while Gateway is listening")
	}
	var gwDirectJSON struct {
		OK    bool `json:"ok"`
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if uErr := json.Unmarshal([]byte(strings.TrimSpace(gwDirectOut.String())), &gwDirectJSON); uErr != nil ||
		gwDirectJSON.Error.Code != "KB_GATEWAY_RECOVERY_FAILED" ||
		!strings.Contains(gwDirectJSON.Error.Message, "Something is listening on") {
		return errors.New(formatRecoveryFailureDiagnostic("sub-check (b) recover-bin.js lacked exact listening refusal", 1, uErr, gwDirectOut.String(), gwDirectErr.String(), ""))
	}
	if _, statErr := os.Stat(gwCodePath); !os.IsNotExist(statErr) {
		return errors.New("sub-check (b) active Gateway: recovery code file must not be created")
	}
	gwAfterSnap, _, err := fetchRecoveryDBSnapshot(h.info.ControlURL, gwDB)
	if err != nil {
		return err
	}
	if gwBeforeSnap != gwAfterSnap {
		return fmt.Errorf("sub-check (b) active Gateway: SQLite DB state mutated! countsBefore=%v", gwBeforeCounts)
	}

	// (c) Active SQLite BEGIN IMMEDIATE DB-writer lock held by another independent connection!
	lockWork := filepath.Join(workDir, "db-lock")
	_ = os.MkdirAll(lockWork, 0o700)
	lockDB := filepath.Join(lockWork, "lock.sqlite")
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":      lockDB,
		"tenantId":    "default",
		"email":       "lock-owner@corp.test",
		"seedSession": true,
	}); err != nil {
		return err
	}
	lockPlatformRoot := filepath.Join(lockWork, "platform")
	_ = os.MkdirAll(lockPlatformRoot, 0o700)
	if err := assertControlOK(h.info.ControlURL, "/run/recovery-db-lock-test", map[string]any{
		"dbPath":       lockDB,
		"platformRoot": lockPlatformRoot,
		"tenantId":     "default",
	}); err != nil {
		return fmt.Errorf("sub-check (c) SQLite BEGIN IMMEDIATE lock failed: %w", err)
	}

	// (d) Two competing recovery processes:
	//     (d1) Deterministic held .owner-recovery.lock proves recoverOwner refuses with exact maintenance lock error & unchanged DB.
	compWork := filepath.Join(workDir, "competing")
	_ = os.MkdirAll(compWork, 0o700)
	compDB := filepath.Join(compWork, "comp.sqlite")
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":      compDB,
		"tenantId":    "default",
		"email":       "comp-owner@corp.test",
		"seedSession": true,
	}); err != nil {
		return err
	}
	compBeforeSnap, compBeforeCounts, err := fetchRecoveryDBSnapshot(h.info.ControlURL, compDB)
	if err != nil {
		return err
	}
	compUnusedPort, err := pickUnusedLocalPort()
	if err != nil {
		return err
	}
	compRoot, compCodePath, err := prepareKBCreateRecoverRoot(cfg.RepoRoot, compWork, compDB, cfg.RecoverBinJS, compUnusedPort, "default")
	if err != nil {
		return err
	}
	compRecDir := filepath.Dir(compCodePath)
	if err := os.MkdirAll(compRecDir, 0o700); err != nil {
		return err
	}
	lockFilePath := filepath.Join(compRecDir, ".owner-recovery.lock")
	if err := os.WriteFile(lockFilePath, []byte("99999\n"), 0o600); err != nil {
		return err
	}
	heldRes, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", compRoot, "--recover", "--tenant", "default", "--yes", "--json")
	if err != nil {
		return err
	}
	if heldRes.exitCode == 0 {
		return errors.New("sub-check (d1) held .owner-recovery.lock: expected kb-create doctor --recover to refuse")
	}
	if !strings.Contains(heldRes.stdout, "KB_INSTALL_RECOVERY_FAILED") {
		return errors.New(formatRecoveryFailureDiagnostic("sub-check (d1) expected KB_INSTALL_RECOVERY_FAILED from kb-create", heldRes.exitCode, nil, heldRes.stdout, heldRes.stderr, ""))
	}
	compVersionDir := filepath.Join(compRoot, "versions", "1.0.0")
	heldDirectCmd := exec.CommandContext(ctx.Ctx, "node", cfg.RecoverBinJS, "--owner-code", "--platform-root", compVersionDir, "--db", compDB, "--host", "127.0.0.1", "--port", fmt.Sprint(compUnusedPort), "--tenant", "default", "--yes", "--json")
	var heldDirectOut, heldDirectErr bytes.Buffer
	heldDirectCmd.Stdout = &heldDirectOut
	heldDirectCmd.Stderr = &heldDirectErr
	if heldDirectCmd.Run() == nil {
		return errors.New("sub-check (d1) held .owner-recovery.lock: expected recover-bin.js to refuse")
	}
	var heldDirectJSON struct {
		OK    bool `json:"ok"`
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if uErr := json.Unmarshal([]byte(strings.TrimSpace(heldDirectOut.String())), &heldDirectJSON); uErr != nil ||
		heldDirectJSON.Error.Code != "KB_GATEWAY_RECOVERY_FAILED" ||
		!strings.Contains(heldDirectJSON.Error.Message, "holding the maintenance lock") {
		return errors.New(formatRecoveryFailureDiagnostic("sub-check (d1) recover-bin.js lacked exact maintenance lock refusal", 1, uErr, heldDirectOut.String(), heldDirectErr.String(), ""))
	}
	compAfterHeldSnap, _, err := fetchRecoveryDBSnapshot(h.info.ControlURL, compDB)
	if err != nil {
		return err
	}
	if compBeforeSnap != compAfterHeldSnap {
		return fmt.Errorf("sub-check (d1) held maintenance lock: SQLite DB state mutated! countsBefore=%v", compBeforeCounts)
	}
	_ = os.Remove(lockFilePath)

	//     (d2) Race TWO real kb-create doctor --recover OS processes simultaneously against the same platformRoot!
	type raceProcOut struct {
		res authCLIResult
		err error
	}
	raceCh := make(chan raceProcOut, 2)
	startGate := make(chan struct{})
	for i := 0; i < 2; i++ {
		go func() {
			<-startGate
			r, e := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", compRoot, "--recover", "--tenant", "default", "--yes", "--json")
			raceCh <- raceProcOut{res: r, err: e}
		}()
	}
	close(startGate)
	o1, o2 := <-raceCh, <-raceCh
	// Track issued secret (if one won) so no secret leaks on error diagnostics.
	raceCode := ""
	if rawBytes, rErr := os.ReadFile(compCodePath); rErr == nil {
		raceCode = strings.TrimSpace(string(rawBytes))
		trackIssuedRecoverySecret(raceCode)
	}
	winners := 0
	for _, o := range []raceProcOut{o1, o2} {
		if o.err != nil {
			return fmt.Errorf("sub-check (d2) competing recovery process error: %w", o.err)
		}
		if o.res.exitCode == 0 {
			winners++
		} else {
			combined := o.res.stdout + "\n" + o.res.stderr
			if !strings.Contains(combined, "KB_INSTALL_OPERATION_IN_PROGRESS") && !strings.Contains(combined, "holding the maintenance lock") {
				return errors.New(formatRecoveryFailureDiagnostic("sub-check (d2) losing process lacked exact contention code", o.res.exitCode, nil, o.res.stdout, o.res.stderr, raceCode))
			}
		}
	}
	if winners != 1 {
		return fmt.Errorf("sub-check (d2) competing recovery processes: expected exactly 1 winner, got winners=%d (p1=%d p2=%d)", winners, o1.res.exitCode, o2.res.exitCode)
	}
	_, compFinalCounts, err := fetchRecoveryDBSnapshot(h.info.ControlURL, compDB)
	if err != nil {
		return err
	}
	if tokCount, _ := compFinalCounts["recoveryTokens"].(float64); tokCount != 1 {
		return fmt.Errorf("sub-check (d2) expected exactly 1 recovery token after competing race, got counts=%v", compFinalCounts)
	}
	return nil
}

func runRecoverMultiTenantAndPasswordless(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, h *txRecoverySession) error {
	workDir, err := os.MkdirTemp("", "kb-rec-mt-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(workDir) }()
	homeDir := filepath.Join(workDir, "home")
	_ = os.MkdirAll(homeDir, 0o700)
	dbPath := filepath.Join(workDir, "mt.sqlite")
	unusedPort, err := pickUnusedLocalPort()
	if err != nil {
		return err
	}
	if err := assertControlOK(h.info.ControlURL, "/run/owner-recovery-seed", map[string]any{
		"dbPath":       dbPath,
		"tenantId":     "acme-corp",
		"passwordless": true,
	}); err != nil {
		return err
	}
	platformRoot, codePath, err := prepareKBCreateRecoverRoot(cfg.RepoRoot, workDir, dbPath, cfg.RecoverBinJS, unusedPort, "acme-corp")
	if err != nil {
		return err
	}

	// Unknown tenant MUST fail closed
	badRes, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", platformRoot, "--recover", "--tenant", "does-not-exist", "--yes", "--json")
	if err != nil {
		return err
	}
	if badRes.exitCode == 0 {
		return errors.New("expected kb-create doctor --recover --tenant does-not-exist to fail")
	}

	// Explicit --tenant recovers passwordless SSO Owner deterministically
	okRes, err := runKBCreateRecover(ctx, cfg, homeDir, "doctor", "--platform-root", platformRoot, "--recover", "--tenant", "acme-corp", "--yes", "--json")
	rawCode := ""
	if rawBytes, readErr := os.ReadFile(codePath); readErr == nil {
		rawCode = strings.TrimSpace(string(rawBytes))
		trackIssuedRecoverySecret(rawCode)
	}
	if err != nil || okRes.exitCode != 0 {
		return errors.New(formatRecoveryFailureDiagnostic("passwordless multi-tenant recover", okRes.exitCode, err, okRes.stdout, okRes.stderr, rawCode))
	}
	if _, err := os.Stat(codePath); err != nil {
		return fmt.Errorf("expected recovery code file for passwordless tenant owner: %w", err)
	}
	return nil
}

func runRecoveryExchangeNegatives(_ *cases.Context, h *txRecoverySession) error {
	// 1. Issue a valid recovery code in the live Gateway DB
	st, body, err := doHTTPJSON(http.MethodPost, h.info.ControlURL+"/run/owner-recovery-issue", nil, map[string]any{
		"platformRoot": h.info.PlatformRoot,
		"tenantId":     h.info.TenantID,
	})
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("owner-recovery-issue failed: %d %v", st, err)
	}
	codeFile, _ := body["recoveryFilePath"].(string)
	rawBytes, err := os.ReadFile(codeFile)
	if err != nil {
		return err
	}
	rawCode := strings.TrimSpace(string(rawBytes))
	trackIssuedRecoverySecret(rawCode)

	// 2. Concurrent exchange: AT MOST ONE request succeeds with 200!
	type exOut struct {
		status int
		code   string
	}
	ch := make(chan exOut, 2)
	for i := 0; i < 2; i++ {
		go func() {
			s, b, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/recover", nil, map[string]any{
				"code":     rawCode,
				"tenantId": h.info.TenantID,
			})
			ch <- exOut{status: s, code: extractErrCode(b)}
		}()
	}
	r1, r2 := <-ch, <-ch
	wins := 0
	for _, r := range []exOut{r1, r2} {
		if r.status == http.StatusOK {
			wins++
		}
	}
	if wins != 1 {
		return fmt.Errorf("expected exactly 1 winning concurrent recovery exchange, got r1=%+v r2=%+v", r1, r2)
	}
	// Single-use unlink
	if _, err := os.Stat(codeFile); !os.IsNotExist(err) {
		return errors.New("expected owner-recovery.code to be unlinked after consumption")
	}

	// 3. Replay consumed code -> 401 KB_AUTH_RECOVERY_INVALID
	repSt, repBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/recover", nil, map[string]any{
		"code":     rawCode,
		"tenantId": h.info.TenantID,
	})
	if repSt != http.StatusUnauthorized || extractErrCode(repBody) != "KB_AUTH_RECOVERY_INVALID" {
		return fmt.Errorf("expected 401 KB_AUTH_RECOVERY_INVALID on replay, got %d code=%q", repSt, extractErrCode(repBody))
	}

	// 4. Rate-limit burst guesses -> HTTP 429
	got429 := false
	var statuses []int
	for i := 0; i < 10; i++ {
		rst, _, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/recover", nil, map[string]any{
			"code":     fmt.Sprintf("invalid-recovery-guess-%d-padding-0000000000", i),
			"tenantId": h.info.TenantID,
		})
		statuses = append(statuses, rst)
		if rst == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		return fmt.Errorf("expected HTTP 429 rate limiting on burst /auth/recover attempts, got statuses=%v", statuses)
	}
	return nil
}

func runCLIRecoverCodeStdin(ctx *cases.Context, cfg AuthTransactionsRecoveryAndStreamsConfig, h *txRecoverySession) error {
	st, body, err := doHTTPJSON(http.MethodPost, h.info.ControlURL+"/run/owner-recovery-issue", nil, map[string]any{
		"platformRoot": h.info.PlatformRoot,
		"tenantId":     h.info.TenantID,
	})
	if err != nil || st != http.StatusOK {
		return fmt.Errorf("owner-recovery-issue failed: %d %v", st, err)
	}
	codeFile, _ := body["recoveryFilePath"].(string)
	rawBytes, err := os.ReadFile(codeFile)
	if err != nil {
		return err
	}
	rawCode := strings.TrimSpace(string(rawBytes))
	trackIssuedRecoverySecret(rawCode)

	homeDir, projDir, cleanup, err := makeIsolatedCLIHome("cli-recover")
	if err != nil {
		return err
	}
	defer cleanup()

	// T13: run recovery CLI WITHOUT recording raw stdout/stderr into invocation evidence!
	cmdCtx, cancel := context.WithTimeout(safeBaseContext(ctx.Ctx), cfg.CLITimeout)
	defer cancel()
	argv := []string{cfg.CLIScript, "auth", "recover", "--gateway-url", h.info.GatewayURL, "--code-stdin", "--json"}
	cmd := exec.CommandContext(cmdCtx, "node", argv...)
	cmd.Dir = projDir
	envOverrides := map[string]string{
		"HOME":               homeDir,
		"KB_PLATFORM_ROOT":   projDir,
		"KB_PROJECT_ROOT":    projDir,
		"KB_AUTH_NO_BROWSER": "1",
		"KB_HEADLESS":        "1",
		"NO_COLOR":           "1",
	}
	for k, v := range cfg.Env {
		envOverrides[k] = v
	}
	cmd.Env = mergeEnvSlice(os.Environ(), envOverrides)
	cmd.Stdin = strings.NewReader(rawCode + "\n")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	started := time.Now().UTC()
	runErr := cmd.Run()
	finished := time.Now().UTC()
	exitCode := 0
	if runErr != nil {
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			return fmt.Errorf("run kb auth recover --code-stdin: %w", runErr)
		}
	}
	resOut := stdout.String()
	resErr := stderr.String()
	ctx.RecordInvocation(diag.InvocationRecord{
		Command:    "node",
		Argv:       argv,
		Cwd:        projDir,
		StartedAt:  started,
		FinishedAt: finished,
		ExitCode:   exitCode,
		Stdout:     "[suppressed-sensitive-recovery-output]",
		Stderr:     "[suppressed-sensitive-recovery-output]",
	})
	if exitCode != 0 {
		return errors.New(formatRecoveryFailureDiagnostic("kb auth recover --code-stdin", exitCode, runErr, resOut, resErr, rawCode))
	}
	// INV-08: zero recovery secret bytes in stdout/stderr/JSON!
	if strings.Contains(resOut, rawCode) || strings.Contains(resErr, rawCode) {
		return errors.New("INV-08 violation: raw recovery code leaked in kb auth recover stdout/stderr")
	}
	// Code file must be unlinked and replay rejected!
	if _, err := os.Stat(codeFile); !os.IsNotExist(err) {
		return errors.New("expected owner-recovery.code unlinked after kb auth recover")
	}
	repSt, repBody, _ := doHTTPJSON(http.MethodPost, h.info.GatewayURL+"/auth/recover", nil, map[string]any{
		"code":     rawCode,
		"tenantId": h.info.TenantID,
	})
	if repSt != http.StatusUnauthorized || extractErrCode(repBody) != "KB_AUTH_RECOVERY_INVALID" {
		return fmt.Errorf("expected 401 KB_AUTH_RECOVERY_INVALID after CLI consume, got %d code=%q", repSt, extractErrCode(repBody))
	}
	return nil
}
