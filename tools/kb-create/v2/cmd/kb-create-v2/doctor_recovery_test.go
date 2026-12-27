//go:build !windows

package v2cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	clikitcommand "github.com/kb-labs/clikit/command"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/receipt"
)

// case: S-400.14, S-400.16
func TestDoctorRecoverForwardsTenantSelectOwnerAndSupportsPasswordlessOwner(t *testing.T) {
	isolateLauncherEnv(t)
	root := filepath.Join(t.TempDir(), "sso-only-root")
	argsFile := filepath.Join(t.TempDir(), "recover-args.txt")
	toolScript := filepath.Join(t.TempDir(), "fake-recover.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + contracts.ShellCommand(argsFile) + "\necho '{\"ok\":true,\"recoveryId\":\"rec_1\"}'\n"
	if err := os.WriteFile(toolScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	// Receipt WITHOUT gateway.bootstrap.adminEmail (passwordless SSO Owner installation).
	rec := contracts.InstallReceipt{
		ID: "sso-only-recover-receipt",
		Plan: contracts.ResolvedInstallPlan{
			Request: contracts.InstallRequest{
				PlatformRoot: root,
				Values: map[string]string{
					"gateway.access.mode": `"secured"`,
				},
			},
			Host: &contracts.HostSpec{
				Command:   "true",
				HealthURL: "http://127.0.0.1:4699/health",
				Recover:   &contracts.ToolSpec{Command: toolScript},
			},
			ServiceGraph: contracts.ServiceGraph{
				PlatformVersion: "1.0.0",
				Services:        []contracts.Service{{ID: "gateway", Port: 4699}},
			},
		},
	}
	registerTestRoot(t, root, "http://127.0.0.1:4699", rec)

	// 1. Passwordless SSO Owner with --tenant (no --email, no bootstrap email in receipt).
	var stdout, stderr bytes.Buffer
	code := clikitcommand.Execute(
		newRootCommand(),
		[]string{"doctor", "--platform-root", root, "--recover", "--tenant", "acme-corp", "--yes", "--json"},
		&stdout,
		&stderr,
	)
	if code.Code() != 0 {
		t.Fatalf("passwordless doctor --recover failed: code=%d stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	gotArgs := strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
	wantArgs := []string{"--tenant", "acme-corp", "--yes", "--json"}
	if strings.Join(gotArgs, " ") != strings.Join(wantArgs, " ") {
		t.Fatalf("passwordless recover args = %q, want %q", gotArgs, wantArgs)
	}

	// 2. Explicit --select-owner appointment forwards --tenant and --select-owner even if bootstrap email exists.
	recWithBootstrapEmail := rec
	recWithBootstrapEmail.Plan.Request.Values = map[string]string{
		"gateway.access.mode":          `"secured"`,
		"gateway.bootstrap.adminEmail": `"legacy-admin@example.test"`,
	}
	rootWithEmail := filepath.Join(t.TempDir(), "multi-admin-root")
	recWithBootstrapEmail.Plan.Request.PlatformRoot = rootWithEmail
	registerTestRoot(t, rootWithEmail, "http://127.0.0.1:4698", recWithBootstrapEmail)

	stdout.Reset()
	stderr.Reset()
	code = clikitcommand.Execute(
		newRootCommand(),
		[]string{"doctor", "--platform-root", rootWithEmail, "--recover", "--tenant", "acme-corp", "--select-owner", "usr_appointed_owner", "--yes", "--json"},
		&stdout,
		&stderr,
	)
	if code.Code() != 0 {
		t.Fatalf("--select-owner doctor --recover failed: code=%d stdout=%s stderr=%s", code.Code(), stdout.String(), stderr.String())
	}
	rawArgs, err = os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	gotArgs = strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
	wantSelectArgs := []string{"--tenant", "acme-corp", "--select-owner", "usr_appointed_owner", "--yes", "--json"}
	if strings.Join(gotArgs, " ") != strings.Join(wantSelectArgs, " ") {
		t.Fatalf("--select-owner recover args = %q, want %q", gotArgs, wantSelectArgs)
	}
}

// case: S-400.13
func TestDoctorRecoverRefusesWhenHostIsRunning(t *testing.T) {
	inst := newInstallation(t)
	invokedMarker := filepath.Join(t.TempDir(), "recover-was-invoked")
	toolScript := filepath.Join(t.TempDir(), "fake-recover.sh")
	script := "#!/bin/sh\ntouch " + contracts.ShellCommand(invokedMarker) + "\n"
	if err := os.WriteFile(toolScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	activeRoot := platformRootForTest(t, inst.root)
	active, err := receipt.Read(activeRoot)
	if err != nil {
		t.Fatal(err)
	}
	active.Plan.Host.Recover = &contracts.ToolSpec{Command: toolScript}
	if err := receipt.Write(activeRoot, active); err != nil {
		t.Fatal(err)
	}

	if _, startCode, startRaw := inst.run("start", "--json"); startCode != 0 {
		t.Fatalf("start host failed: code=%d raw=%s", startCode, startRaw)
	}
	t.Cleanup(func() {
		_, _, _ = inst.run("stop", "--json")
	})

	_, recoverCode, recoverRaw := inst.run("doctor", "--recover", "--tenant", "default", "--yes", "--json")
	if recoverCode == 0 || !strings.Contains(recoverRaw, contracts.CodeRecoveryHostRunning) {
		t.Fatalf("expected %s when host is running: code=%d raw=%s", contracts.CodeRecoveryHostRunning, recoverCode, recoverRaw)
	}
	if _, statErr := os.Stat(invokedMarker); !os.IsNotExist(statErr) {
		t.Fatal("recovery tool was executed while host was running")
	}
}

// case: S-400.15
func TestDoctorRecoverScrubsAnyRecoverySecretsFromJSONAndTextOutput(t *testing.T) {
	isolateLauncherEnv(t)
	root := filepath.Join(t.TempDir(), "zero-leak-root")
	toolScript := filepath.Join(t.TempDir(), "leaky-recover.sh")

	const rawRecoverySecret = "RAW_RECOVERY_256BIT_SECRET_99887766"
	const rawGeneratedPass = "GENERATED_PASS_SECRET_55443322"
	const rawPatSecret = "kbl_pat_leaked_token_11223344"

	script := "#!/bin/sh\n" +
		"printf '{\"ok\":true,\"recoveryId\":\"rec_safe\",\"recoveryFilePath\":\"/safe/.kb/recovery/owner-recovery.code\",\"recoveryCode\":\"%s\",\"generatedPassword\":\"%s\",\"token\":\"%s\"}\\n' " +
		contracts.ShellCommand(rawRecoverySecret) + " " +
		contracts.ShellCommand(rawGeneratedPass) + " " +
		contracts.ShellCommand(rawPatSecret) + "\n" +
		"printf 'Recovery code: %s\\npassword=%s\\nBearer %s\\n' " +
		contracts.ShellCommand(rawRecoverySecret) + " " +
		contracts.ShellCommand(rawGeneratedPass) + " " +
		contracts.ShellCommand(rawPatSecret) + " >&2\n"
	if err := os.WriteFile(toolScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	rec := contracts.InstallReceipt{
		ID: "zero-leak-receipt",
		Plan: contracts.ResolvedInstallPlan{
			Request: contracts.InstallRequest{
				PlatformRoot: root,
				Values:       map[string]string{"gateway.access.mode": `"secured"`},
			},
			Host: &contracts.HostSpec{
				Command:   "true",
				HealthURL: "http://127.0.0.1:4697/health",
				Recover:   &contracts.ToolSpec{Command: toolScript},
			},
			ServiceGraph: contracts.ServiceGraph{
				PlatformVersion: "1.0.0",
				Services:        []contracts.Service{{ID: "gateway", Port: 4697}},
			},
		},
	}
	registerTestRoot(t, root, "http://127.0.0.1:4697", rec)

	for _, mode := range []string{"json", "human"} {
		t.Run(mode, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			args := []string{"doctor", "--platform-root", root, "--recover", "--tenant", "default", "--yes"}
			if mode == "json" {
				args = append(args, "--json")
			}
			code := clikitcommand.Execute(newRootCommand(), args, &stdout, &stderr)
			if code.Code() != 0 {
				t.Fatalf("doctor --recover (%s) failed: code=%d out=%s err=%s", mode, code.Code(), stdout.String(), stderr.String())
			}
			combined := stdout.String() + "\n" + stderr.String()
			for _, forbidden := range []string{rawRecoverySecret, rawGeneratedPass, rawPatSecret} {
				if strings.Contains(combined, forbidden) {
					t.Fatalf("INV-08 violation in %s mode: output leaked secret %q: %s", mode, forbidden, combined)
				}
			}
		})
	}
}

// audit: INV-15
func TestRejectInvalidRecoveryBeforePlatformAccess(t *testing.T) {
	for _, args := range [][]string{
		{"--generate", "--password-stdin"}, {"--select-owner", "usr_1", "--generate"},
		{"--select-owner", "usr_1", "--email", "admin@example.test"},
		{"--tenant=--generate"}, {"--tenant="}, {"--select-owner= "}, {"--email=bad"},
		{"--email=admin@example.test\n"}, {"--fix"}, {"--doctor-input=other.json"},
	} {
		var out, stderr bytes.Buffer
		cmd := append([]string{"doctor", "--platform-root", filepath.Join(t.TempDir(), "absent"), "--recover", "--yes", "--json"}, args...)
		status := clikitcommand.Execute(newRootCommand(), cmd, &out, &stderr)
		if status.Code() == 0 || !strings.Contains(out.String()+stderr.String(), contracts.CodeInputRequired) {
			t.Errorf("%q: %s %s", args, out.String(), stderr.String())
		}
	}
}
