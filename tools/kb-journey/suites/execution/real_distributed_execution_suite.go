package execution

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
)

type distExecHarnessInfo struct {
	Ready      bool   `json:"ready"`
	ControlURL string `json:"controlUrl"`
}

type distExecSession struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	info   distExecHarnessInfo
	stderr *syncBuf
	once   sync.Once
}

func (s *distExecSession) close() {
	s.once.Do(func() {
		if s.info.ControlURL != "" {
			req, err := http.NewRequest(http.MethodPost, s.info.ControlURL+"/shutdown", nil)
			if err == nil {
				if resp, doErr := (&http.Client{Timeout: 3 * time.Second}).Do(req); doErr == nil {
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

func startDistExecHarness(ctx context.Context, repoRoot string) (*distExecSession, error) {
	harnessJS := filepath.Join(repoRoot, "tools", "kb-journey", "suites", "execution", "testdata", "distributed_execution_harness.mjs")
	hCtx, cancel := context.WithCancel(ctx)
	cmd := exec.CommandContext(hCtx, "node", harnessJS)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	var stderr syncBuf
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("start distributed_execution_harness: %w", err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		cancel()
		_ = cmd.Wait()
		return nil, fmt.Errorf("read readiness: %w (stderr=%s)", err, stderr.String())
	}
	var info distExecHarnessInfo
	if err := json.Unmarshal([]byte(line), &info); err != nil || !info.Ready {
		cancel()
		_ = cmd.Wait()
		return nil, fmt.Errorf("invalid readiness %q (stderr=%s)", line, stderr.String())
	}
	return &distExecSession{cmd: cmd, cancel: cancel, info: info, stderr: &stderr}, nil
}

func callDistExecStep(controlURL, step string) error {
	req, err := http.NewRequest(http.MethodPost, controlURL+"/run/"+step, bytes.NewReader([]byte("{}")))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if resp.StatusCode != http.StatusOK || body["ok"] != true {
		return fmt.Errorf("step %s failed: HTTP %d body=%v", step, resp.StatusCode, body)
	}
	return nil
}

// NewDistributedExecutionSuite returns the Go Journey suite covering the 16
// non-linear/multi-node/RBAC/plugin steps of S-420..S-425 not claimed in YAML.
func NewDistributedExecutionSuite(session *distExecSession) *cases.Suite {
	suite := cases.NewSuite("distributed-execution-plane")
	steps := []struct {
		name  string
		claim string
		route string
	}{
		{"workspace mode override precedence and schema validation", "S-420.1", "s420-workspace-contract"},
		{"container mount containment, protectedPaths, and symlink escape denial", "S-420.2", "s420-container-containment"},
		{"agent sessionScope isolation across shared /workspace projects", "S-420.3", "s420-session-scope"},
		{"worktree materialize respects installDeps false vs default", "S-420.4", "s420-worktree-install-deps"},
		{"project-assigned pull-lease routing and monotonic epoch fencing", "S-421.2", "s421-project-lease-isolation"},
		{"host drain stops claims and fails over with incremented epoch", "S-421.3", "s421-drain-and-failover"},
		{"shared-pool and multi-project host descriptor contracts", "S-421.6", "s421-shared-and-multi-project-node"},
		{"log ingest attempt-proof fencing rejects stale lease epoch", "S-421.7", "s421-log-attempt-proof-fencing"},
		{"log batch deduplication retry and SSE Last-Event-ID resume", "S-421.8", "s421-log-dedup-retry-and-sse"},
		{"ScopedLogReader and ADR-0063 RBAC before search", "S-421.9", "s421-rbac-before-search"},
		{"offline queued lease claimed once when assigned node connects", "S-422.2", "s422-offline-queue-then-complete"},
		{"DB-backed agent session resumes on fresh node", "S-423.1", "s423-db-session-resume"},
		{"commit push keeps vault credentials off node workspace disk", "S-423.2", "s423-commit-vault-push"},
		{"workflow >24h approval continuation enforces revoked PAT vs explicit operator", "S-423.3", "s423-approval-continuation"},
		{"local-only residency blocks cloud sync and log egress before network", "S-425.1", "s425-local-only-residency"},
		{"prefer-cloud unreachable requires explicit local fallback confirmation", "S-425.2", "s425-prefer-cloud-fallback"},
	}
	for _, st := range steps {
		route := st.route
		suite.Step(st.name, []string{st.claim}, func(_ *cases.Context) error {
			return callDistExecStep(session.info.ControlURL, route)
		})
	}
	return suite
}
