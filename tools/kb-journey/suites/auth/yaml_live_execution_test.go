package auth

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
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/spec"
)

type yamlLiveHarnessInfo struct {
	Ready         bool              `json:"ready"`
	BaseURL       string            `json:"baseUrl"`
	ControlURL    string            `json:"controlUrl"`
	BinDir        string            `json:"binDir"`
	AliceCLIToken string            `json:"aliceCliToken"`
	Env           map[string]string `json:"env"`
}

func validateLiveYAMLCaseRun(reportDir string, expectedCases []string) error {
	crPath := filepath.Join(reportDir, "case-run.json")
	raw, err := os.ReadFile(crPath)
	if err != nil {
		return fmt.Errorf("missing case-run.json at %s: %w", crPath, err)
	}
	cr, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		return fmt.Errorf("invalid kb.qa-case-run/v3 case-run.json: %w", err)
	}
	expected := make(map[string]struct{}, len(expectedCases))
	for _, id := range expectedCases {
		if _, dup := expected[id]; dup {
			return fmt.Errorf("duplicate expected case ID %q in spec", id)
		}
		expected[id] = struct{}{}
	}
	seen := make(map[string]int, len(cr.Claims))
	var failures []string
	for _, cl := range cr.Claims {
		seen[cl.ClaimID]++
		if seen[cl.ClaimID] > 1 {
			failures = append(failures, fmt.Sprintf("duplicate claim for %s (count=%d)", cl.ClaimID, seen[cl.ClaimID]))
		}
		if _, ok := expected[cl.ClaimID]; !ok {
			failures = append(failures, fmt.Sprintf("unexpected claim for %s", cl.ClaimID))
		}
		if cl.Status != "PASS" {
			failures = append(failures, fmt.Sprintf("claim %s status=%s (expected PASS)", cl.ClaimID, cl.Status))
		}
	}
	for _, id := range expectedCases {
		if seen[id] == 0 {
			failures = append(failures, fmt.Sprintf("missing claim for expected case %s", id))
		}
	}
	if len(failures) > 0 {
		sort.Strings(failures)
		return fmt.Errorf("case-run validation failed (%d issue(s)): %s", len(failures), strings.Join(failures, "; "))
	}
	return nil
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func requirePrebuiltAuthArtifact(t *testing.T, path, label string) {
	t.Helper()
	if _, err := os.Stat(path); err == nil {
		return
	} else if os.Getenv("REQUIRE_AUTH_DIST") == "1" {
		t.Fatalf("required prebuilt artifact %s missing at %s: %v", label, path, err)
	} else {
		t.Skipf("prebuilt workspace artifact %s missing at %s (build workspace or set REQUIRE_AUTH_DIST=1)", label, path)
	}
}

func TestLiveAuthYAMLSpecsExecuteAllScenarios(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	repoRoot, err := detectAuthRepoRoot()
	if err != nil {
		t.Fatalf("detectAuthRepoRoot: %v", err)
	}
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "services", "gateway", "app", "dist", "index.js"), "services/gateway/app/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "adapters", "sqlite", "dist", "index.js"), "adapters/sqlite/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "cli", "bin", "dist", "bin.js"), "cli/bin/dist/bin.js")
	journeyDir := filepath.Join(repoRoot, "tools", "kb-journey")
	harnessJS := filepath.Join(journeyDir, "suites", "auth", "testdata", "yaml_live_harness.mjs")
	if _, err := os.Stat(harnessJS); err != nil {
		t.Fatalf("missing yaml_live_harness.mjs: %v", err)
	}

	// Build the real kb-journey CLI binary once into a test-owned temp directory.
	binPath := filepath.Join(t.TempDir(), "kb-journey")
	buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/kb-journey")
	buildCmd.Dir = journeyDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build kb-journey failed: %v\n%s", err, string(out))
	}

	type specExpect struct {
		relPath       string
		expectedCount int
	}
	specs := []specExpect{
		{relPath: "suites/auth/adapter-and-identity.journey.yaml", expectedCount: 10},
		{relPath: "suites/auth/delegated-iam-and-project-rbac.journey.yaml", expectedCount: 16},
		{relPath: "suites/auth/plugin-perimeter-and-capabilities.journey.yaml", expectedCount: 8},
	}

	for _, entry := range specs {
		entry := entry
		relSpec := entry.relPath
		t.Run(filepath.Base(relSpec), func(t *testing.T) {
			specPath := filepath.Join(journeyDir, relSpec)
			stepsDir := filepath.Join(journeyDir, "steps")
			parsed, _, parseErr := spec.LoadAndValidateSpec(specPath, stepsDir)
			if parseErr != nil {
				t.Fatalf("LoadAndValidateSpec(%s): %v", relSpec, parseErr)
			}
			if len(parsed.Cases) != entry.expectedCount {
				t.Fatalf("spec %s declares %d cases, expected %d: %v", relSpec, len(parsed.Cases), entry.expectedCount, parsed.Cases)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()

			hCmd := exec.CommandContext(ctx, "node", harnessJS)
			stdout, err := hCmd.StdoutPipe()
			if err != nil {
				t.Fatalf("StdoutPipe: %v", err)
			}
			var hStderr syncBuffer
			hCmd.Stderr = &hStderr
			if err := hCmd.Start(); err != nil {
				t.Fatalf("start yaml_live_harness: %v", err)
			}
			defer func() {
				cancel()
				_ = hCmd.Wait()
			}()

			line, err := bufio.NewReader(stdout).ReadString('\n')
			if err != nil {
				t.Fatalf("read harness readiness: %v (stderr=%s)", err, trimOut(hStderr.String()))
			}
			var info yamlLiveHarnessInfo
			if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &info); err != nil || !info.Ready {
				t.Fatalf("invalid harness payload %q (stderr=%s)", line, trimOut(hStderr.String()))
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
			workspaceRoot := filepath.Dir(info.Env["KB_JOURNEY_UNCLASSIFIED_ROUTE_FIXTURE"])
			cmd := exec.CommandContext(
				ctx,
				binPath,
				"run",
				"--spec", specPath,
				"--steps-dir", filepath.Join(journeyDir, "steps"),
				"--install-root", installRoot,
				"--workspace-root", workspaceRoot,
				"--base-url", info.BaseURL,
				"--mode", "secured",
				"--var", "baseUrl="+info.BaseURL,
				"--report-dir", reportDir,
				"--json",
			)
			cmd.Dir = repoRoot
			envOverrides := make(map[string]string, len(info.Env)+2)
			for k, v := range info.Env {
				envOverrides[k] = v
			}
			envOverrides["PATH"] = info.BinDir + string(os.PathListSeparator) + os.Getenv("PATH")
			cmd.Env = mergeEnvSlice(os.Environ(), envOverrides)

			var outBuf, errBuf bytes.Buffer
			cmd.Stdout = &outBuf
			cmd.Stderr = &errBuf
			runErr := cmd.Run()

			// R3-T11: ALWAYS validate emitted kb.qa-case-run/v3 case-run.json on BOTH exit 0 and nonzero exit!
			validateErr := validateLiveYAMLCaseRun(reportDir, parsed.Cases)
			if runErr != nil || validateErr != nil {
				var summary strings.Builder
				if validateErr != nil {
					summary.WriteString("  validateErr: " + validateErr.Error() + "\n")
				}
				// Also inspect diag bundles for exact failing step
				_ = filepath.WalkDir(filepath.Join(reportDir, "diag"), func(p string, d os.DirEntry, wErr error) error {
					if wErr == nil && !d.IsDir() && strings.HasSuffix(p, "summary.json") {
						if b, rErr := os.ReadFile(p); rErr == nil {
							summary.WriteString("  diag " + filepath.Base(filepath.Dir(p)) + ": " + string(b) + "\n")
						}
					}
					return nil
				})
				t.Fatalf("kb-journey run %s failed: runErr=%v validateErr=%v\nfailures:\n%s\nstdout:\n%s\nstderr:\n%s\nharnessStderr:\n%s",
					relSpec, runErr, validateErr, summary.String(), outBuf.String(), errBuf.String(), trimOut(hStderr.String()))
			}
			if filepath.Base(relSpec) == "plugin-perimeter-and-capabilities.journey.yaml" {
				resp, gErr := (&http.Client{Timeout: 3 * time.Second}).Get(info.ControlURL + "/verify/handler-counts")
				if gErr != nil {
					t.Fatalf("GET /verify/handler-counts failed: %v", gErr)
				}
				var countsResp struct {
					OK     bool           `json:"ok"`
					Counts map[string]int `json:"counts"`
				}
				decErr := json.NewDecoder(resp.Body).Decode(&countsResp)
				_ = resp.Body.Close()
				if decErr != nil || !countsResp.OK {
					t.Fatalf("invalid /verify/handler-counts response: err=%v resp=%+v", decErr, countsResp)
				}
				helloCount := countsResp.Counts["@kb-labs/demo-plain:dist/hello.js"]
				planCount := countsResp.Counts["@acme/release-pro:dist/plan.js"]
				approveCount := countsResp.Counts["@acme/release-pro:dist/approve.js"]
				publishCount := countsResp.Counts["@acme/release-pro:dist/publish.js"]
				if helloCount < 2 {
					t.Fatalf("expected @kb-labs/demo-plain hello count>=2 (CLI + MCP tools/call on alpha, denied on beta), got counts=%v", countsResp.Counts)
				}
				if planCount != 1 {
					t.Fatalf("expected @acme/release-pro plan count=1, got counts=%v", countsResp.Counts)
				}
				if approveCount != 0 {
					t.Fatalf("expected @acme/release-pro approve count=0 (denied before dispatch), got counts=%v", countsResp.Counts)
				}
				if publishCount != 8 {
					t.Fatalf("expected @acme/release-pro publish count=8 (4 CLI + 4 REST calls executing real dist/publish.js), got counts=%v", countsResp.Counts)
				}
				t.Logf("Verified real plugin handler counts: %v", countsResp.Counts)
			}
			t.Logf("PASS %s (%d/%d verified claims)", relSpec, len(parsed.Cases), entry.expectedCount)
		})
	}
}
