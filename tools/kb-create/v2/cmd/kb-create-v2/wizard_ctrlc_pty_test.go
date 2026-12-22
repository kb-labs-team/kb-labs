//go:build darwin || linux

package v2cli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/kb-labs/clikit/clitest"
)

func TestWizardPasswordPromptCtrlCRestoresTTY(t *testing.T) {
	binDir := t.TempDir()
	wizardBin := filepath.Join(binDir, "wizard-pty")
	build := exec.Command("go", "build", "-o", wizardBin, "../../testsupport/wizard-pty")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build wizard-pty: %v\n%s", err, out)
	}

	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	platRoot := filepath.Join(sb.Root(), "platform")
	sess, err := clitest.Start(ctx, sb.Command(wizardBin, platRoot), clitest.Options{Rows: 40, Cols: 120})
	if err != nil {
		t.Fatalf("clitest.Start: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })

	prompts := []struct {
		wait  string
		value string
	}{
		{wait: "Project directory", value: ""},
		{wait: "Platform channel [", value: ""},
		{wait: "Optional components", value: ""},
		{wait: "Studio access [", value: "secured"},
		{wait: "Admin email:", value: "admin@example.com"},
		{wait: "Admin tenant:", value: ""},
	}
	for _, step := range prompts {
		if err := sess.WaitFor(ctx, step.wait); err != nil {
			t.Fatalf("WaitFor %q: %v\nscreen:\n%s", step.wait, err, sess.Screen())
		}
		if step.value != "" {
			if err := sess.Type(step.value); err != nil {
				t.Fatalf("Type %q: %v", step.value, err)
			}
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("Press Enter: %v", err)
		}
	}

	if err := sess.WaitFor(ctx, "Admin password:"); err != nil {
		t.Fatalf("WaitFor Admin password: %v\nscreen:\n%s", err, sess.Screen())
	}
	// Send Ctrl-C after a short pause so term.ReadPassword has disabled ECHO.
	time.Sleep(100 * time.Millisecond)
	if err := sess.Press(clitest.KeyCtrlC); err != nil {
		t.Fatalf("Press CtrlC: %v", err)
	}
	exit, err := sess.Wait(ctx)
	if err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if exit.Code == 0 {
		t.Fatalf("expected non-zero exit after Ctrl-C, got %+v", exit)
	}
	if err := sess.TTYRestored(); err != nil {
		t.Fatalf("terminal ECHO/state not restored after Ctrl-C during password prompt: %v", err)
	}
	if _, err := os.Stat(filepath.Join(platRoot, "current", ".kb", "v2", "receipt.json")); !os.IsNotExist(err) {
		t.Fatalf("unexpected receipt created after Ctrl-C interrupt: err=%v", err)
	}
}
