package execution

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/spec"
)

type yamlLiveExecutionInfo struct {
	Ready            bool              `json:"ready"`
	BaseURL          string            `json:"baseUrl"`
	StudioURL        string            `json:"studioUrl"`
	ControlURL       string            `json:"controlUrl"`
	KBBin            string            `json:"kbBin"`
	PreviewPort      string            `json:"previewPort"`
	PreviewDomain    string            `json:"previewDomain"`
	ProjectID        string            `json:"projectId"`
	OfflineProjectID string            `json:"offlineProjectId"`
	Env              map[string]string `json:"env"`
}

type syncBuf struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuf) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuf) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func detectExecutionRepoRoot(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
}

func requirePrebuilt(t *testing.T, path, label string) {
	t.Helper()
	if _, err := os.Stat(path); err == nil {
		return
	}
	t.Skipf("prebuilt artifact %s missing at %s", label, path)
}

func validateCaseRunStrict(reportDir string, expectedCases []string) ([]byte, error) {
	crPath := filepath.Join(reportDir, "case-run.json")
	raw, err := os.ReadFile(crPath)
	if err != nil {
		return nil, fmt.Errorf("missing case-run.json at %s: %w", crPath, err)
	}
	cr, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		return nil, fmt.Errorf("invalid kb.qa-case-run/v3 case-run.json: %w", err)
	}
	expected := make(map[string]struct{}, len(expectedCases))
	for _, id := range expectedCases {
		expected[id] = struct{}{}
	}
	seen := make(map[string]int, len(cr.Claims))
	var errs []string
	for _, cl := range cr.Claims {
		seen[cl.ClaimID]++
		if seen[cl.ClaimID] > 1 {
			errs = append(errs, fmt.Sprintf("duplicate claim %s", cl.ClaimID))
		}
		if _, ok := expected[cl.ClaimID]; !ok {
			errs = append(errs, fmt.Sprintf("unexpected claim %s", cl.ClaimID))
		}
		if cl.Status != "PASS" {
			errs = append(errs, fmt.Sprintf("claim %s status=%s", cl.ClaimID, cl.Status))
		}
	}
	for _, id := range expectedCases {
		if seen[id] == 0 {
			errs = append(errs, fmt.Sprintf("missing claim %s", id))
		}
	}
	if len(errs) > 0 {
		sort.Strings(errs)
		return raw, fmt.Errorf("%s", strings.Join(errs, "; "))
	}
	return raw, nil
}

func TestLiveExecutionYAMLSpecExecutesAllScenarios(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	repoRoot := detectExecutionRepoRoot(t)
	requirePrebuilt(t, filepath.Join(repoRoot, "services", "gateway", "app", "dist", "index.js"), "gateway-app")
	requirePrebuilt(t, filepath.Join(repoRoot, "services", "host-agent", "app", "dist", "index.js"), "host-agent-app")
	requirePrebuilt(t, filepath.Join(repoRoot, "adapters", "sqlite", "dist", "index.js"), "adapters-sqlite")
	requirePrebuilt(t, filepath.Join(repoRoot, "adapters", "log-document", "dist", "index.js"), "adapters-log-document")
	requirePrebuilt(t, filepath.Join(repoRoot, "services", "rest-api", "app", "dist", "index.js"), "rest-api-app")
	requirePrebuilt(t, filepath.Join(repoRoot, "studio", "app", "dist", "index.html"), "studio-app")

	journeyDir := filepath.Join(repoRoot, "tools", "kb-journey")
	harnessJS := filepath.Join(journeyDir, "suites", "execution", "testdata", "yaml_live_execution_harness.mjs")
	specPath := filepath.Join(journeyDir, "suites", "execution", "distributed-nodes-and-logs.journey.yaml")
	stepsDir := filepath.Join(journeyDir, "steps")

	parsed, _, err := spec.LoadAndValidateSpec(specPath, stepsDir)
	if err != nil {
		t.Fatalf("LoadAndValidateSpec: %v", err)
	}
	if len(parsed.Cases) != 8 {
		t.Fatalf("expected 8 cases in distributed-nodes-and-logs.journey.yaml, got %d: %v", len(parsed.Cases), parsed.Cases)
	}

	binPath := filepath.Join(t.TempDir(), "kb-journey")
	buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/kb-journey")
	buildCmd.Dir = journeyDir
	if out, bErr := buildCmd.CombinedOutput(); bErr != nil {
		t.Fatalf("build kb-journey: %v\n%s", bErr, string(out))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	hCmd := exec.CommandContext(ctx, "node", harnessJS)
	stdout, err := hCmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	var hStderr syncBuf
	hCmd.Stderr = &hStderr
	if err := hCmd.Start(); err != nil {
		t.Fatalf("start yaml_live_execution_harness: %v", err)
	}
	defer func() {
		cancel()
		_ = hCmd.Wait()
	}()

	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatalf("read harness readiness: %v (stderr=%s)", err, hStderr.String())
	}
	var info yamlLiveExecutionInfo
	if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &info); err != nil || !info.Ready {
		t.Fatalf("invalid readiness payload %q (stderr=%s)", line, hStderr.String())
	}
	defer func() {
		req, _ := http.NewRequest(http.MethodPost, info.ControlURL+"/shutdown", nil)
		if req != nil {
			if resp, doErr := (&http.Client{Timeout: 3 * time.Second}).Do(req); doErr == nil {
				_ = resp.Body.Close()
			}
		}
	}()

	reportDir := t.TempDir()
	installRoot := t.TempDir()
	workspaceRoot := t.TempDir()
	runCmd := exec.CommandContext(
		ctx,
		binPath,
		"run",
		"--spec", specPath,
		"--steps-dir", stepsDir,
		"--install-root", installRoot,
		"--workspace-root", workspaceRoot,
		"--base-url", info.BaseURL,
		"--mode", "secured",
		"--var", "baseUrl="+info.BaseURL,
		"--report-dir", reportDir,
		"--json",
	)
	runCmd.Dir = repoRoot
	env := append([]string{}, os.Environ()...)
	for k, v := range info.Env {
		env = append(env, k+"="+v)
	}
	runCmd.Env = env

	var outBuf, errBuf bytes.Buffer
	runCmd.Stdout = &outBuf
	runCmd.Stderr = &errBuf
	runErr := runCmd.Run()

	raw, valErr := validateCaseRunStrict(reportDir, parsed.Cases)
	if runErr != nil || valErr != nil {
		var diagOut strings.Builder
		_ = filepath.WalkDir(filepath.Join(reportDir, "diag"), func(p string, d os.DirEntry, wErr error) error {
			if wErr == nil && !d.IsDir() && strings.HasSuffix(p, "summary.json") {
				if b, rErr := os.ReadFile(p); rErr == nil {
					diagOut.WriteString("  diag " + filepath.Base(filepath.Dir(p)) + ": " + string(b) + "\n")
				}
			}
			return nil
		})
		t.Fatalf("kb-journey run failed: runErr=%v valErr=%v\ndiag:\n%s\nstdout:\n%s\nstderr:\n%s\nharnessStderr:\n%s",
			runErr, valErr, diagOut.String(), outBuf.String(), errBuf.String(), hStderr.String())
	}

	// Verify zero raw enrollment/host/preview tokens leaked into case-run.json.
	if resp, sErr := (&http.Client{Timeout: 3 * time.Second}).Get(info.ControlURL + "/verify/secrets"); sErr == nil {
		var secResp struct {
			Secrets []string `json:"secrets"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&secResp)
		_ = resp.Body.Close()
		for _, sec := range secResp.Secrets {
			if sec != "" && bytes.Contains(raw, []byte(sec)) {
				t.Fatalf("secret token leaked into case-run.json")
			}
		}
	}
	t.Logf("PASS distributed-nodes-and-logs.journey.yaml (%d/8 verified claims)", len(parsed.Cases))
}
