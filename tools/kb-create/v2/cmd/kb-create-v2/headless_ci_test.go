//go:build !windows

package v2cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
)

var (
	ansiEscapePattern = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
	spinnerRunes      = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒"
)

func runHeadlessJSONCommand(t *testing.T, launcher string, home string, args ...string) (stdout string, stderr string, exitCode int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, launcher, args...)
	cmd.Env = append(
		os.Environ(),
		"HOME="+home,
		"XDG_DATA_HOME="+filepath.Join(home, "data"),
		"XDG_STATE_HOME="+filepath.Join(home, "state"),
		"KB_HOME="+filepath.Join(home, ".kb"),
		"KB_PLATFORM_ROOT=",
		"KB_NET_OFFSET=",
		"TERM=dumb",
	)

	devNull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatalf("open %s: %v", os.DevNull, err)
	}
	defer devNull.Close()
	cmd.Stdin = devNull

	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf

	runErr := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("headless command %v hung and timed out (stdout=%q stderr=%q)", args, outBuf.String(), errBuf.String())
	}
	if runErr != nil {
		if exitErr, ok := runErr.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			t.Fatalf("run %v: %v (stdout=%q stderr=%q)", args, runErr, outBuf.String(), errBuf.String())
		}
	}
	return outBuf.String(), errBuf.String(), exitCode
}

func assertSingleCleanJSONEnvelope(t *testing.T, label, stdout, stderr string) map[string]any {
	t.Helper()
	if ansiEscapePattern.MatchString(stdout) || ansiEscapePattern.MatchString(stderr) {
		t.Fatalf("%s emitted ANSI escape sequence: stdout=%q stderr=%q", label, stdout, stderr)
	}
	if strings.ContainsAny(stdout, spinnerRunes) || strings.Contains(stdout, "\r") {
		t.Fatalf("%s emitted spinner/carriage-return fragments on stdout: %q", label, stdout)
	}
	for _, banner := range []string{"Platform channel [", "Studio access [", "Admin email", "Applying installation"} {
		if strings.Contains(stdout, banner) {
			t.Fatalf("%s interleaved human banner %q on stdout: %q", label, banner, stdout)
		}
	}
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		t.Fatalf("%s expected a JSON envelope on stdout, got empty stdout (stderr=%q)", label, stderr)
	}
	dec := json.NewDecoder(strings.NewReader(trimmed))
	var envelope map[string]any
	if err := dec.Decode(&envelope); err != nil {
		t.Fatalf("%s stdout is not valid JSON: %v; stdout=%q stderr=%q", label, err, stdout, stderr)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		t.Fatalf("%s stdout contained more than one JSON value: trailing=%v err=%v stdout=%q stderr=%q", label, trailing, err, stdout, stderr)
	}
	if _, ok := envelope["ok"]; !ok {
		t.Fatalf("%s JSON envelope missing ok field: %s", label, trimmed)
	}
	return envelope
}

// case: S-393.1
func TestHeadlessCLIJSONEnvelopesWithoutTTY(t *testing.T) {
	launcher, _ := binaries(t)
	index, err := filepath.Abs(filepath.Join("testdata", "x251-release-index.json"))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("install without required target fails immediately with KB_INSTALL_INPUT_REQUIRED", func(t *testing.T) {
		home := t.TempDir()
		stdout, stderr, exitCode := runHeadlessJSONCommand(t, launcher, home, "install", "--json")
		if exitCode == 0 {
			t.Fatalf("expected non-zero exit code for missing install inputs, got 0 (stdout=%q)", stdout)
		}
		envelope := assertSingleCleanJSONEnvelope(t, "install(no-inputs)", stdout, stderr)
		if envelope["ok"] != false {
			t.Fatalf("expected ok=false, got %v", envelope)
		}
		errObj, _ := envelope["error"].(map[string]any)
		code, _ := errObj["code"].(string)
		if code != contracts.CodeInputRequired && code != contracts.CodeConfigRequired {
			t.Fatalf("expected %s or %s, got %q (envelope=%v)", contracts.CodeInputRequired, contracts.CodeConfigRequired, code, envelope)
		}
	})

	t.Run("install without release index fails immediately with typed JSON error", func(t *testing.T) {
		home := t.TempDir()
		root := filepath.Join(home, "platform")
		stdout, stderr, exitCode := runHeadlessJSONCommand(t, launcher, home, "install", "--json", "--platform-root", root)
		if exitCode == 0 {
			t.Fatalf("expected non-zero exit code for missing release index, got 0 (stdout=%q)", stdout)
		}
		envelope := assertSingleCleanJSONEnvelope(t, "install(missing-index)", stdout, stderr)
		if envelope["ok"] != false {
			t.Fatalf("expected ok=false, got %v", envelope)
		}
		errObj, _ := envelope["error"].(map[string]any)
		if code, _ := errObj["code"].(string); code == "" {
			t.Fatalf("expected non-empty error.code, got %v", envelope)
		}
	})

	t.Run("install secured missing admin email fails without prompting", func(t *testing.T) {
		home := t.TempDir()
		root := filepath.Join(home, "platform")
		stdout, stderr, exitCode := runHeadlessJSONCommand(
			t,
			launcher,
			home,
			"install",
			"--json",
			"--index", index,
			"--platform-root", root,
			"--scenario", "custom",
			"--scenario-answers", `{"access.mode":"secured"}`,
			"--platform-channel", "canary",
			"--gateway-url", "http://127.0.0.1:7000",
		)
		if exitCode == 0 {
			t.Fatalf("expected non-zero exit code when admin.email is missing, got 0 (stdout=%q)", stdout)
		}
		envelope := assertSingleCleanJSONEnvelope(t, "install(missing-admin-email)", stdout, stderr)
		if envelope["ok"] != false {
			t.Fatalf("expected ok=false, got %v", envelope)
		}
		errObj, _ := envelope["error"].(map[string]any)
		if code, _ := errObj["code"].(string); code != contracts.CodeScenarioInvalid {
			t.Fatalf("expected %s, got %q (envelope=%v)", contracts.CodeScenarioInvalid, code, envelope)
		}
		if !strings.Contains(stdout, "admin.email") {
			t.Fatalf("expected missing admin.email detail in envelope, got %s", stdout)
		}
	})

	t.Run("start without installation exits non-zero with single JSON envelope", func(t *testing.T) {
		home := t.TempDir()
		root := filepath.Join(home, "uninstalled-platform")
		stdout, stderr, exitCode := runHeadlessJSONCommand(t, launcher, home, "start", "--json", "--platform-root", root)
		if exitCode == 0 {
			t.Fatalf("expected non-zero exit code for start on uninstalled root, got 0 (stdout=%q)", stdout)
		}
		envelope := assertSingleCleanJSONEnvelope(t, "start(uninstalled)", stdout, stderr)
		if envelope["ok"] != false {
			t.Fatalf("expected ok=false, got %v", envelope)
		}
		errObj, _ := envelope["error"].(map[string]any)
		if code, _ := errObj["code"].(string); code == "" {
			t.Fatalf("expected non-empty error.code, got %v", envelope)
		}
		if correlationID, _ := errObj["correlationId"].(string); correlationID == "" {
			t.Fatalf("expected non-empty error.correlationId, got %v", envelope)
		}
	})

	t.Run("plan succeeds headlessly with a single clean JSON envelope", func(t *testing.T) {
		home := t.TempDir()
		root := filepath.Join(home, "platform")
		stdout, stderr, exitCode := runHeadlessJSONCommand(
			t,
			launcher,
			home,
			"plan",
			"--json",
			"--index", index,
			"--platform-root", root,
			"--platform-channel", "canary",
			"--gateway-url", "http://127.0.0.1:7000",
		)
		if exitCode != 0 {
			t.Fatalf("plan failed with exit=%d stdout=%q stderr=%q", exitCode, stdout, stderr)
		}
		envelope := assertSingleCleanJSONEnvelope(t, "plan(headless)", stdout, stderr)
		if envelope["ok"] != true {
			t.Fatalf("expected ok=true, got %v", envelope)
		}
	})
}
