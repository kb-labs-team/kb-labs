package host

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// TestServicesFixture wraps a live kb-testservices subprocess serving
// real protocol-level loopback LLM, S3, and Telegram instances.
type TestServicesFixture struct {
	ControlURL  string
	AdminToken  string
	LLMURL      string
	S3URL       string
	TelegramURL string
	specPath    string
	stopOnce    sync.Once
	stopFn      func()
}

type testServicesReadiness struct {
	Schema     string `json:"schema"`
	ControlURL string `json:"controlUrl"`
	AdminToken string `json:"adminToken"`
	PID        int    `json:"pid"`
	Instances  []struct {
		ID   string            `json:"id"`
		Kind string            `json:"kind"`
		Name string            `json:"name"`
		URL  string            `json:"url"`
		Env  map[string]string `json:"env"`
	} `json:"instances"`
}

func resolveTestServicesBin() (string, error) {
	envKey := strings.Join([]string{"KB", "TESTSERVICES", "BIN"}, "_")
	if explicit := strings.TrimSpace(os.Getenv(envKey)); explicit != "" {
		if info, err := os.Stat(explicit); err == nil && !info.IsDir() {
			return explicit, nil
		}
		return "", fmt.Errorf("%s=%q does not exist or is a directory", envKey, explicit)
	}
	binName := "kb-testservices"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	if exe, err := os.Executable(); err == nil {
		sibling := filepath.Join(filepath.Dir(exe), binName)
		if info, sErr := os.Stat(sibling); sErr == nil && !info.IsDir() {
			return sibling, nil
		}
	}
	if found, err := exec.LookPath(binName); err == nil {
		return found, nil
	}
	return "", fmt.Errorf("kb-testservices binary not found (set KB_TESTSERVICES_BIN, place next to kb-journey, or add to PATH)")
}

// StartTestServicesFixture spawns `kb-testservices serve --spec <tmpSpec>`
// pre-acquiring llm (matching llmAPIKey), s3, and telegram protocol servers.
// Process-group isolation uses clikit/proc/child via the package host helpers.
func StartTestServicesFixture(ctx context.Context, llmAPIKey string) (*TestServicesFixture, error) {
	binPath, err := resolveTestServicesBin()
	if err != nil {
		return nil, err
	}
	apiKey := strings.TrimSpace(llmAPIKey)
	if apiKey == "" {
		apiKey = "test-llm-key"
	}
	spec := map[string]any{
		"instances": []map[string]any{
			{
				"kind": "llm",
				"name": "quota-llm",
				"config": map[string]any{
					"apiKey": apiKey,
				},
			},
			{
				"kind": "s3",
				"name": "quota-s3",
			},
			{
				"kind": "telegram",
				"name": "quota-telegram",
			},
		},
	}
	specBytes, err := json.Marshal(spec)
	if err != nil {
		return nil, fmt.Errorf("marshal kb-testservices spec: %w", err)
	}
	tmpFile, err := os.CreateTemp("", "kb-testservices-spec-*.json")
	if err != nil {
		return nil, fmt.Errorf("create temp kb-testservices spec: %w", err)
	}
	specPath := tmpFile.Name()
	if _, err := tmpFile.Write(specBytes); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("write temp kb-testservices spec: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("close temp kb-testservices spec: %w", err)
	}

	cmd := exec.Command(binPath, "serve", "--listen", "127.0.0.1:0", "--spec", specPath)
	if err := setProcessGroup(cmd); err != nil {
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("configure kb-testservices process group: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("kb-testservices stdout pipe: %w", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("start kb-testservices (%s): %w", binPath, err)
	}
	pgid := getProcessGroupID(cmd.Process.Pid)
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- cmd.Wait()
	}()

	stopFn := func() {
		_ = terminateProcessGroup(cmd, pgid)
		select {
		case <-doneCh:
		case <-time.After(3 * time.Second):
			_ = killProcessGroup(cmd, pgid)
			select {
			case <-doneCh:
			case <-time.After(2 * time.Second):
			}
		}
		_ = os.Remove(specPath)
	}

	type readResult struct {
		line string
		err  error
	}
	lineCh := make(chan readResult, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		if scanner.Scan() {
			lineCh <- readResult{line: scanner.Text()}
			return
		}
		if sErr := scanner.Err(); sErr != nil {
			lineCh <- readResult{err: sErr}
			return
		}
		lineCh <- readResult{err: fmt.Errorf("eof before readiness line")}
	}()

	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()

	var readyLine string
	select {
	case rr := <-lineCh:
		if rr.err != nil {
			stopFn()
			return nil, fmt.Errorf("kb-testservices failed to emit readiness JSON: %w (stderr=%s)", rr.err, strings.TrimSpace(stderrBuf.String()))
		}
		readyLine = rr.line
	case waitErr := <-doneCh:
		_ = os.Remove(specPath)
		return nil, fmt.Errorf("kb-testservices exited before readiness (err=%v stderr=%s)", waitErr, strings.TrimSpace(stderrBuf.String()))
	case <-ctx.Done():
		stopFn()
		return nil, fmt.Errorf("context cancelled waiting for kb-testservices: %w", ctx.Err())
	case <-timer.C:
		stopFn()
		return nil, fmt.Errorf("timed out waiting for kb-testservices readiness (stderr=%s)", strings.TrimSpace(stderrBuf.String()))
	}

	var ready testServicesReadiness
	if err := json.Unmarshal([]byte(readyLine), &ready); err != nil {
		stopFn()
		return nil, fmt.Errorf("parse kb-testservices readiness JSON %q: %w", readyLine, err)
	}
	fx := &TestServicesFixture{
		ControlURL: strings.TrimRight(ready.ControlURL, "/"),
		AdminToken: ready.AdminToken,
		specPath:   specPath,
		stopFn:     stopFn,
	}
	for _, inst := range ready.Instances {
		u := strings.TrimRight(inst.URL, "/")
		switch inst.Kind {
		case "llm":
			fx.LLMURL = u
		case "s3":
			fx.S3URL = u
		case "telegram":
			fx.TelegramURL = u
		}
	}
	if fx.LLMURL == "" || fx.S3URL == "" || fx.TelegramURL == "" {
		fx.Close()
		return nil, fmt.Errorf("kb-testservices readiness missing required instances (llm=%q s3=%q telegram=%q)", fx.LLMURL, fx.S3URL, fx.TelegramURL)
	}
	return fx, nil
}

// Close stops the kb-testservices process group and removes its temporary spec file.
func (f *TestServicesFixture) Close() {
	if f == nil {
		return
	}
	f.stopOnce.Do(func() {
		if f.stopFn != nil {
			f.stopFn()
		}
	})
}
