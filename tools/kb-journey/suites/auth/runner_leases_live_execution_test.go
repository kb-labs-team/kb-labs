package auth

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/spec"
)

func TestLiveRunnerLeasesYAMLSpec(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	repoRoot, err := detectAuthRepoRoot()
	if err != nil {
		t.Fatalf("detectAuthRepoRoot: %v", err)
	}
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "services", "gateway", "auth", "dist", "index.js"), "services/gateway/auth/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "services", "gateway", "app", "dist", "index.js"), "services/gateway/app/dist/index.js")
	requirePrebuiltAuthArtifact(t, filepath.Join(repoRoot, "services", "host", "app", "dist", "index.js"), "services/host/app/dist/index.js")

	journeyDir := filepath.Join(repoRoot, "tools", "kb-journey")
	harnessJS := filepath.Join(journeyDir, "suites", "auth", "testdata", "runner_leases_live_harness.mjs")
	specPath := filepath.Join(journeyDir, "suites", "auth", "runner-leases.journey.yaml")
	stepsDir := filepath.Join(journeyDir, "steps")

	parsed, _, parseErr := spec.LoadAndValidateSpec(specPath, stepsDir)
	if parseErr != nil {
		t.Fatalf("LoadAndValidateSpec(runner-leases.journey.yaml): %v", parseErr)
	}

	binPath := filepath.Join(t.TempDir(), "kb-journey")
	buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/kb-journey")
	buildCmd.Dir = journeyDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build kb-journey failed: %v\n%s", err, string(out))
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
		t.Fatalf("start runner_leases_live_harness: %v", err)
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
	workspaceRoot := t.TempDir()
	cmd := exec.CommandContext(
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
	cmd.Dir = repoRoot
	cmd.Env = mergeEnvSlice(os.Environ(), info.Env)

	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	runErr := cmd.Run()

	validateErr := validateLiveYAMLCaseRun(reportDir, parsed.Cases)
	if runErr != nil || validateErr != nil {
		var summary strings.Builder
		if validateErr != nil {
			summary.WriteString("  validateErr: " + validateErr.Error() + "\n")
		}
		_ = filepath.WalkDir(filepath.Join(reportDir, "diag"), func(p string, d os.DirEntry, wErr error) error {
			if wErr == nil && !d.IsDir() && strings.HasSuffix(p, "summary.json") {
				if b, rErr := os.ReadFile(p); rErr == nil {
					summary.WriteString("  diag " + filepath.Base(filepath.Dir(p)) + ": " + string(b) + "\n")
				}
			}
			return nil
		})
		t.Fatalf("kb-journey run runner-leases.journey.yaml failed: runErr=%v validateErr=%v\nfailures:\n%s\nstdout:\n%s\nstderr:\n%s\nharnessStderr:\n%s",
			runErr, validateErr, summary.String(), outBuf.String(), errBuf.String(), trimOut(hStderr.String()))
	}
}
