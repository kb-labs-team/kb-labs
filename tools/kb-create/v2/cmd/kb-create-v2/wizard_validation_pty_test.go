//go:build darwin || linux

package v2cli

import (
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/clikit/clitest"
	"github.com/kb-labs/create/v2/contracts"
)

// case: S-394.3
func TestWizardInlineValidationAndRetryPTY(t *testing.T) {
	launcher, _ := binaries(t)
	sb, err := clitest.NewSandbox("")
	if err != nil {
		t.Fatalf("NewSandbox: %v", err)
	}
	t.Cleanup(func() { _ = sb.Close() })

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen occupied loopback port: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	busyURL := "http://" + listener.Addr().String()
	_, busyPort, err := net.SplitHostPort(listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	freeURL := freeTestGatewayURL(t)

	indexPath := writeWizardUXTestIndex(t, sb.Root())
	platRoot := filepath.Join(sb.Root(), "platform")
	missingProject := filepath.Join(sb.Root(), "no-such-project")

	const missingEnvName = "KB_MISSING_WIZARD_VALIDATION_SECRET"
	const badSecret1 = "aaaaaaaa-one"
	const badSecret2 = "bbbbbbbb-two"
	const validSecret = "Valid-Pty-Secret-948271!"

	cmd := sb.Command(
		launcher, "install",
		"--index", indexPath,
		"--platform-root", platRoot,
		"--scenario", "bogus",
		"--gateway-url", "bad://nope",
		"--components", "invalid",
		"--secret-env", "gateway.bootstrap.password="+missingEnvName,
	)
	if cmd.Env != nil {
		delete(cmd.Env, missingEnvName)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()

	sess, err := clitest.Start(ctx, cmd, clitest.Options{Rows: 45, Cols: 120})
	if err != nil {
		t.Fatalf("clitest.Start: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })

	typeHidden := func(wait, value string) {
		t.Helper()
		if err := sess.WaitFor(ctx, wait); err != nil {
			t.Fatalf("WaitFor %q: %v\nscreen:\n%s", wait, err, sess.Screen())
		}
		time.Sleep(80 * time.Millisecond)
		if value != "" {
			if err := sess.Type(value); err != nil {
				t.Fatalf("Type hidden: %v", err)
			}
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("Press Enter: %v", err)
		}
	}

	typeStep := func(wait, value string) {
		t.Helper()
		if err := sess.WaitFor(ctx, wait); err != nil {
			t.Fatalf("WaitFor %q: %v\nscreen:\n%s", wait, err, sess.Screen())
		}
		if value != "" {
			if err := sess.Type(value); err != nil {
				t.Fatalf("Type %q: %v", value, err)
			}
		}
		if err := sess.Press(clitest.KeyEnter); err != nil {
			t.Fatalf("Press Enter: %v", err)
		}
	}

	// 1. Missing secret env reference triggers inline KB_INSTALL_SECRET_INPUT_INVALID and hidden retry loop.
	if err := sess.WaitFor(ctx, "Error ["+contracts.CodeSecretInputInvalid+"]:"); err != nil {
		t.Fatalf("WaitFor missing secret-env diagnostic: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeHidden("gateway.bootstrap.password (hidden input):", "")
	if err := sess.WaitFor(ctx, "a value is required; try again"); err != nil {
		t.Fatalf("WaitFor empty secret retry message: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeHidden("gateway.bootstrap.password (hidden input):", badSecret1)
	typeHidden("Confirm gateway.bootstrap.password:", badSecret2)
	if err := sess.WaitFor(ctx, "the two entries do not match; try again"); err != nil {
		t.Fatalf("WaitFor mismatched secret retry message: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeHidden("gateway.bootstrap.password (hidden input):", validSecret)
	typeHidden("Confirm gateway.bootstrap.password:", validSecret)

	// 2. Invalid project directory -> retry -> blank.
	typeStep("Project directory", missingProject)
	if err := sess.WaitFor(ctx, "Error ["+contracts.CodeWizardInputInvalid+"]:"); err != nil {
		t.Fatalf("WaitFor project validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Project directory", "")

	// 3. Invalid --scenario -> inline KB_INSTALL_SCENARIO_INVALID -> invalid retry -> valid "explore".
	if err := sess.WaitFor(ctx, "Error ["+contracts.CodeScenarioInvalid+"]:"); err != nil {
		t.Fatalf("WaitFor scenario validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Scenario [", "another-bad")
	if err := sess.WaitFor(ctx, `scenario "another-bad" is not available`); err != nil {
		t.Fatalf("WaitFor second scenario error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Scenario [", "explore")

	// 4. Invalid channel -> retry -> default stable.
	typeStep("Platform channel [", "nightly")
	if err := sess.WaitFor(ctx, `platform channel "nightly" is not available`); err != nil {
		t.Fatalf("WaitFor channel validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Platform channel [", "")

	// 5. Invalid --gateway-url -> inline KB_INSTALL_WIZARD_INPUT_INVALID -> occupied port -> KB_INSTALL_PORT_IN_USE -> free URL.
	if err := sess.WaitFor(ctx, "gateway URL must be an http loopback origin with an explicit port"); err != nil {
		t.Fatalf("WaitFor gateway URL validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Gateway URL", busyURL)
	if err := sess.WaitFor(ctx, "Error ["+contracts.CodePortInUse+"]:"); err != nil {
		t.Fatalf("WaitFor occupied port error: %v\nscreen:\n%s", err, sess.Screen())
	}
	if !strings.Contains(sess.Screen(), "Port "+busyPort+" is already in use") {
		t.Fatalf("expected busy port %s in output:\n%s", busyPort, sess.Screen())
	}
	typeStep("Gateway URL", freeURL)

	// 6. Invalid --components -> inline KB_INSTALL_WIZARD_INPUT_INVALID -> invalid retry -> valid "studio,workflow".
	if err := sess.WaitFor(ctx, `unsupported optional component "invalid"`); err != nil {
		t.Fatalf("WaitFor component validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Optional components", "workflow,bogus")
	if err := sess.WaitFor(ctx, `unsupported optional component "bogus"`); err != nil {
		t.Fatalf("WaitFor second component error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Optional components", "studio,workflow")

	// 7. Scenario select + free-text fields with inline errors and retries.
	typeStep("Studio access [", "weird")
	if err := sess.WaitFor(ctx, `studio access "weird" is not available`); err != nil {
		t.Fatalf("WaitFor access mode error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Studio access [", "secured")

	typeStep("Admin email:", "not-an-email")
	if err := sess.WaitFor(ctx, "must be a valid email address"); err != nil {
		t.Fatalf("WaitFor email validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Admin email:", "admin@example.com")

	typeStep("Admin tenant:", "INVALID TENANT")
	if err := sess.WaitFor(ctx, "must be 2-40 lowercase letters, digits or dashes"); err != nil {
		t.Fatalf("WaitFor tenant validation error: %v\nscreen:\n%s", err, sess.Screen())
	}
	typeStep("Admin tenant:", "acme")

	// Password was already captured from missing secret-env recovery, so wizard goes straight to JWT secret.
	typeStep("Session signing secret:", "")

	// 8. Review summary proves all valid retry values were preserved.
	if err := sess.WaitFor(ctx, "Proceed with installation? [Y/n]"); err != nil {
		t.Fatalf("WaitFor review prompt: %v\nscreen:\n%s", err, sess.Screen())
	}
	screen := sess.Screen()
	for _, want := range []string{
		"Review installation summary:",
		"Scenario: explore",
		"Platform root: " + platRoot,
		"Components: studio, workflow",
		"Access mode: secured",
	} {
		if !strings.Contains(screen, want) {
			t.Fatalf("review summary missing %q:\n%s", want, screen)
		}
	}
	if strings.Contains(screen, "Admin password:") {
		t.Fatalf("wizard unexpectedly double-prompted Admin password after secret-env recovery:\n%s", screen)
	}
	for _, sensitive := range []string{missingEnvName, badSecret1, badSecret2, validSecret} {
		if strings.Contains(screen, sensitive) {
			t.Fatalf("PTY output leaked sensitive identifier/secret %q", sensitive)
		}
	}

	// Decline so zero mutations happen.
	if err := sess.Type("n"); err != nil {
		t.Fatal(err)
	}
	if err := sess.Press(clitest.KeyEnter); err != nil {
		t.Fatal(err)
	}
	exit, err := sess.Wait(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if exit.Code == 0 {
		t.Fatalf("expected non-zero exit when declining review, got %+v", exit)
	}
	if err := sess.TTYRestored(); err != nil {
		t.Fatalf("TTY state not restored: %v", err)
	}
	for _, sensitive := range []string{badSecret1, badSecret2, validSecret} {
		assertNoSecretInTree(t, sb.Root(), sensitive)
	}
	if _, err := os.Stat(platRoot); !os.IsNotExist(err) {
		t.Fatalf("declined run left platform root behind: %s (err=%v)", platRoot, err)
	}
}

// case: S-394.3
func TestWizardNonInteractiveInvalidInputsFailFast(t *testing.T) {
	launcher, _ := binaries(t)
	home := t.TempDir()
	indexPath := writeWizardUXTestIndex(t, home)
	freeURL := freeTestGatewayURL(t)

	cases := []struct {
		name     string
		args     []string
		wantCode string
	}{
		{
			name:     "invalid scenario",
			args:     []string{"install", "--index", indexPath, "--platform-root", filepath.Join(home, "p1"), "--scenario", "bogus", "--platform-channel", "stable", "--gateway-url", freeURL},
			wantCode: contracts.CodeScenarioInvalid,
		},
		{
			name:     "malformed gateway url",
			args:     []string{"install", "--index", indexPath, "--platform-root", filepath.Join(home, "p2"), "--scenario", "explore", "--platform-channel", "stable", "--gateway-url", "bad://nope"},
			wantCode: contracts.CodeInputRequired,
		},
		{
			name:     "invalid components",
			args:     []string{"install", "--index", indexPath, "--platform-root", filepath.Join(home, "p3"), "--scenario", "explore", "--platform-channel", "stable", "--components", "bogus", "--gateway-url", freeURL},
			wantCode: contracts.CodeInputRequired,
		},
	}

	for _, tc := range cases {
		for _, stdinKind := range []string{"null", "pipe"} {
			t.Run(tc.name+"/"+stdinKind, func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				cmd := exec.CommandContext(ctx, launcher, tc.args...)
				cmd.Env = append(os.Environ(),
					"HOME="+home,
					"XDG_DATA_HOME="+filepath.Join(home, "data"),
					"XDG_STATE_HOME="+filepath.Join(home, "state"),
				)
				if stdinKind == "null" {
					devNull, err := os.Open(os.DevNull)
					if err != nil {
						t.Fatal(err)
					}
					defer devNull.Close()
					cmd.Stdin = devNull
				} else {
					cmd.Stdin = strings.NewReader("ignored\n")
				}
				output, err := cmd.CombinedOutput()
				if err == nil {
					t.Fatalf("expected non-zero exit, got success:\n%s", output)
				}
				text := string(output)
				if !strings.Contains(text, tc.wantCode) {
					t.Fatalf("expected error code %s, got:\n%s", tc.wantCode, text)
				}
				if strings.Contains(text, "Try again.") || strings.Contains(text, "Scenario [") || strings.Contains(text, "Gateway URL (press Enter") {
					t.Fatalf("non-interactive run unexpectedly prompted or retried:\n%s", text)
				}
			})
		}
	}
}
