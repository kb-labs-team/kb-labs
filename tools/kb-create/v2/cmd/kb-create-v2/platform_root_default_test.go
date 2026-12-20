package v2cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/gateway"
	"github.com/kb-labs/create/v2/versionroot"
	"github.com/spf13/cobra"
)

func isolateLauncherEnv(t *testing.T) (home, xdgData string) {
	t.Helper()
	home = t.TempDir()
	xdgData = t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", xdgData)
	t.Setenv(platformRootEnv, "")
	return home, xdgData
}

func registerTestRoot(t *testing.T, root, url string, rec contracts.InstallReceipt) string {
	t.Helper()
	if rec.ID == "" {
		rec.ID = "receipt-" + filepath.Base(root)
	}
	if rec.Plan.Host == nil {
		rec.Plan.Host = &contracts.HostSpec{HealthURL: url + "/health"}
	}
	if rec.Plan.ServiceGraph.PlatformVersion == "" {
		rec.Plan.ServiceGraph.PlatformVersion = "1.0.0"
	}
	writeVersionedReceipt(t, root, rec)
	registry := gateway.Registry{Path: gateway.RegistryPath("")}
	if err := registry.Writer(gateway.Apply).Register(root, url); err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.ForPlatformPath(root)
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Clean(layout.InstallRoot())
}

// case: S-025.12, S-348.9
func TestResolvePlatformRootPrecedence(t *testing.T) {
	t.Run("explicit overrides env and registry", func(t *testing.T) {
		isolateLauncherEnv(t)
		regRoot := registerTestRoot(t, filepath.Join(t.TempDir(), "registered"), "http://127.0.0.1:4100", contracts.InstallReceipt{})
		t.Setenv(platformRootEnv, filepath.Join(t.TempDir(), "env-root"))
		explicit := filepath.Join(t.TempDir(), "explicit root\n")

		got, failure := resolvePlatformRoot(explicit, "")
		if failure != nil {
			t.Fatalf("unexpected failure: %v", failure)
		}
		if got != explicit {
			t.Fatalf("got %q, want verbatim explicit %q (not %q)", got, explicit, regRoot)
		}
	})

	t.Run("env overrides single and multi and corrupt registry", func(t *testing.T) {
		_, xdgData := isolateLauncherEnv(t)
		indexPath := filepath.Join(xdgData, "kb-create", "gateway-roots.json")
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		envRoot := filepath.Join(t.TempDir(), "from-env")
		t.Setenv(platformRootEnv, envRoot)

		got, failure := resolvePlatformRoot("", "")
		if failure != nil {
			t.Fatalf("unexpected failure: %v", failure)
		}
		if got != envRoot {
			t.Fatalf("got %q, want %q", got, envRoot)
		}
	})

	t.Run("single registered root auto-detected", func(t *testing.T) {
		isolateLauncherEnv(t)
		want := registerTestRoot(t, filepath.Join(t.TempDir(), "single"), "http://127.0.0.1:4200", contracts.InstallReceipt{})

		got, failure := resolvePlatformRoot("", "")
		if failure != nil {
			t.Fatalf("unexpected failure: %v", failure)
		}
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("multiple registered roots fail closed listing every root", func(t *testing.T) {
		isolateLauncherEnv(t)
		rootA := registerTestRoot(t, filepath.Join(t.TempDir(), "alpha"), "http://127.0.0.1:4300", contracts.InstallReceipt{})
		rootB := registerTestRoot(t, filepath.Join(t.TempDir(), "beta"), "http://127.0.0.1:4400", contracts.InstallReceipt{})

		got, failure := resolvePlatformRoot("", "")
		if failure == nil {
			t.Fatalf("expected failure for multiple roots, got %q", got)
		}
		if failure.Code != contracts.CodeInputRequired {
			t.Fatalf("code = %q, want %q", failure.Code, contracts.CodeInputRequired)
		}
		for _, want := range []string{rootA, rootB} {
			if !strings.Contains(failure.Message, want) {
				t.Fatalf("message %q omits root %q", failure.Message, want)
			}
		}
		if !strings.Contains(failure.Hint, "--platform-root <path>") || !strings.Contains(failure.Hint, platformRootEnv) {
			t.Fatalf("hint %q missing --platform-root or %s guidance", failure.Hint, platformRootEnv)
		}
	})

	t.Run("missing or empty index falls back to default ~/kb-platform", func(t *testing.T) {
		home, xdgData := isolateLauncherEnv(t)
		want := filepath.Join(home, "kb-platform")

		got, failure := resolvePlatformRoot("", "")
		if failure != nil {
			t.Fatalf("missing index failed: %v", failure)
		}
		if got != want {
			t.Fatalf("missing index got %q, want %q", got, want)
		}

		indexPath := filepath.Join(xdgData, "kb-create", "gateway-roots.json")
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath, []byte(`{"schema":2,"roots":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}
		got, failure = resolvePlatformRoot("", "")
		if failure != nil {
			t.Fatalf("empty index failed: %v", failure)
		}
		if got != want {
			t.Fatalf("empty index got %q, want %q", got, want)
		}
	})

	t.Run("corrupted index propagates KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE", func(t *testing.T) {
		_, xdgData := isolateLauncherEnv(t)
		indexPath := filepath.Join(xdgData, "kb-create", "gateway-roots.json")
		if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(indexPath, []byte(`{"schema":1,"roots":[]}`), 0o600); err != nil {
			t.Fatal(err)
		}

		_, failure := resolvePlatformRoot("", "")
		if failure == nil || failure.Code != contracts.CodeGatewayIndexUnavailable {
			t.Fatalf("corrupt index failure = %v, want %s", failure, contracts.CodeGatewayIndexUnavailable)
		}
	})
}

// case: S-025.12, S-025.10
func TestCommandsPropagateCorruptGatewayIndexWhenPlatformRootOmitted(t *testing.T) {
	_, xdgData := isolateLauncherEnv(t)
	indexPath := filepath.Join(xdgData, "kb-create", "gateway-roots.json")
	if err := os.MkdirAll(filepath.Dir(indexPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(indexPath, []byte("not-json"), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	cases := []struct {
		name string
		call func() *diag.Diag
	}{
		{"status", func() *diag.Diag { _, d := executeStatus(ctx, statusCommandInput{}); return d }},
		{"doctor", func() *diag.Diag { _, d := executeDoctor(ctx, doctorCommandInput{}); return d }},
		{"doctor-fix", func() *diag.Diag { _, d := executeDoctor(ctx, doctorCommandInput{Fix: true}); return d }},
		{"doctor-recover", func() *diag.Diag {
			_, d := executeDoctor(ctx, doctorCommandInput{Recover: recoverRequest{Enabled: true, Yes: true}})
			return d
		}},
		{"start", func() *diag.Diag { _, d := executeHostStart(ctx, hostCommand{}); return d }},
		{"stop", func() *diag.Diag { _, d := executeHostStop(ctx, hostCommand{}); return d }},
		{"restart", func() *diag.Diag { _, d := executeHostRestart(ctx, hostCommand{}); return d }},
		{"uninstall", func() *diag.Diag {
			_, d := executeUninstall(ctx, uninstallCommandInput{Yes: true})
			return d
		}},
		{"rollback", func() *diag.Diag {
			_, d := executeRollback(ctx, rollbackCommandInput{Yes: true})
			return d
		}},
		{"plan", func() *diag.Diag {
			_, d := executePlan(ctx, planCommandInput{})
			return d
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.call()
			if got == nil || got.Code != contracts.CodeGatewayIndexUnavailable {
				t.Fatalf("%s failure = %v, want %s", tc.name, got, contracts.CodeGatewayIndexUnavailable)
			}
		})
	}
}

// case: S-025.12
func TestDoctorRecoverDefaultsPlatformRootAndBootstrapAdminEmail(t *testing.T) {
	isolateLauncherEnv(t)
	root := filepath.Join(t.TempDir(), "secured-root")
	argsFile := filepath.Join(t.TempDir(), "recover-args.txt")
	toolScript := filepath.Join(t.TempDir(), "fake-recover.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + contracts.ShellCommand(argsFile) + "\necho recovered\n"
	if err := os.WriteFile(toolScript, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	adminEmail := "owner@example.test"
	emailJSON, err := json.Marshal(adminEmail)
	if err != nil {
		t.Fatal(err)
	}
	rec := contracts.InstallReceipt{
		ID: "secured-recover-receipt",
		Plan: contracts.ResolvedInstallPlan{
			Request: contracts.InstallRequest{
				PlatformRoot: root,
				Values: map[string]string{
					"gateway.access.mode":          `"secured"`,
					"gateway.bootstrap.adminEmail": string(emailJSON),
				},
			},
			Host: &contracts.HostSpec{
				Command:   "true",
				HealthURL: "http://127.0.0.1:4599/health",
				Recover:   &contracts.ToolSpec{Command: toolScript},
			},
			ServiceGraph: contracts.ServiceGraph{
				PlatformVersion: "1.0.0",
				Services:        []contracts.Service{{ID: "gateway", Port: 4599}},
			},
		},
	}
	registerTestRoot(t, root, "http://127.0.0.1:4599", rec)

	var stdout, stderr bytes.Buffer
	cmd := &cobra.Command{Use: "kb-create doctor"}
	cmd.SetOut(&stdout)
	cmd.SetErr(&stderr)
	result, failure := executeDoctor(context.Background(), doctorCommandInput{
		Command: cmd,
		Recover: recoverRequest{Enabled: true, Generate: true, Yes: true},
	})
	if failure != nil {
		t.Fatalf("executeDoctor(--recover) failed: %v", failure)
	}
	recovered, ok := result.(doctorRecoveryResult)
	if !ok || !recovered.Recovered {
		t.Fatalf("unexpected recovery result: %#v", result)
	}
	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	gotArgs := strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
	wantPrefix := []string{"--email", adminEmail, "--generate", "--yes"}
	if strings.Join(gotArgs, " ") != strings.Join(wantPrefix, " ") {
		t.Fatalf("recover tool args = %q, want %q", gotArgs, wantPrefix)
	}

	// Explicit --email overrides recorded bootstrap admin email.
	override := "other@example.test"
	_, failure = executeDoctor(context.Background(), doctorCommandInput{
		Command: cmd,
		Recover: recoverRequest{Enabled: true, Email: override, Generate: true, Yes: true},
	})
	if failure != nil {
		t.Fatalf("executeDoctor(--recover --email) failed: %v", failure)
	}
	rawArgs, err = os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	gotArgs = strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
	wantOverride := []string{"--email", override, "--generate", "--yes"}
	if strings.Join(gotArgs, " ") != strings.Join(wantOverride, " ") {
		t.Fatalf("recover tool override args = %q, want %q", gotArgs, wantOverride)
	}
}
