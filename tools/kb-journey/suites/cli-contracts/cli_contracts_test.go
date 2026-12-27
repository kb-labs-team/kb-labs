//go:build darwin || linux

package clicontracts_test

import (
	"context"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/kb-labs/clikit/clitest"
)

type cliTarget struct {
	name             string
	moduleDir        string
	versionArgs      []string
	extraChecks      func(t *testing.T, bin string)
	interruptArgs    []string
	interruptWaitFor string
}

var allGoCLIs = []cliTarget{
	{
		name:        "kb-create",
		moduleDir:   "kb-create",
		versionArgs: []string{"version"},
		extraChecks: func(t *testing.T, bin string) {
			t.Helper()
			// kb-create also exposes --version alongside the version subcommand.
			sb, err := clitest.NewSandbox(t.TempDir())
			if err != nil {
				t.Fatalf("new sandbox: %v", err)
			}
			defer func() { _ = sb.Close() }()
			res := clitest.CheckVersion(context.Background(), sb, clitest.ContractSpec{
				Name:        "kb-create",
				Binary:      bin,
				VersionArgs: []string{"--version"},
				Timeout:     10 * time.Second,
			})
			if !res.Passed {
				t.Errorf("kb-create --version failed: %v\n%s", res.Err, res.Detail)
			}
		},
	},
	{
		name:        "kb-dev",
		moduleDir:   "kb-dev",
		versionArgs: []string{"--version"},
	},
	{
		name:        "kb-devkit",
		moduleDir:   "kb-devkit",
		versionArgs: []string{"--version"},
	},
	{
		name:        "kb-deploy",
		moduleDir:   "kb-deploy",
		versionArgs: []string{"--version"},
	},
	{
		name:        "kb-env",
		moduleDir:   "kb-env",
		versionArgs: []string{"--version"},
	},
	{
		name:        "kb-monitor",
		moduleDir:   "kb-monitor",
		versionArgs: []string{"--version"},
	},
}

func workspaceToolsDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot determine test source path")
	}
	// suites/cli-contracts -> suites -> kb-journey -> tools
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
}

func buildCLIBinary(t *testing.T, toolsDir, moduleDir, name string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), name)
	cmd := exec.Command("go", "build", "-o", bin, ".")
	cmd.Dir = filepath.Join(toolsDir, moduleDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build %s (%s): %v\n%s", name, cmd.Dir, err, out)
	}
	return bin
}

// case: PC-001.1
func TestAllGoCLIsHumanAndMachineContracts(t *testing.T) {
	toolsDir := workspaceToolsDir(t)

	for _, target := range allGoCLIs {
		target := target
		t.Run(target.name, func(t *testing.T) {
			t.Parallel()
			bin := buildCLIBinary(t, toolsDir, target.moduleDir, target.name)

			spec := clitest.ContractSpec{
				Name:             target.name,
				Binary:           bin,
				Timeout:          10 * time.Second,
				HelpArgs:         []string{"--help"},
				VersionArgs:      target.versionArgs,
				UnknownFlagArgs:  []string{clitest.DefaultUnknownFlag},
				InterruptArgs:    target.interruptArgs,
				InterruptWaitFor: target.interruptWaitFor,
			}

			results := clitest.RunContract(context.Background(), spec)
			for _, res := range results {
				res := res
				t.Run(res.Name, func(t *testing.T) {
					if !res.Passed {
						t.Errorf("%s contract %q failed: %v\n%s", target.name, res.Name, res.Err, res.Detail)
					}
				})
			}

			if target.extraChecks != nil {
				target.extraChecks(t, bin)
			}

			t.Run("subcommand-unknown-flag", func(t *testing.T) {
				sb, err := clitest.NewSandbox(t.TempDir())
				if err != nil {
					t.Fatalf("new sandbox: %v", err)
				}
				defer func() { _ = sb.Close() }()
				res := clitest.CheckUnknownFlag(context.Background(), sb, clitest.ContractSpec{
					Name:            target.name,
					Binary:          bin,
					Timeout:         10 * time.Second,
					UnknownFlagArgs: []string{"status", clitest.DefaultUnknownFlag},
				})
				if !res.Passed {
					t.Errorf("%s subcommand unknown-flag failed: %v\n%s", target.name, res.Err, res.Detail)
				}
			})
		})
	}
}
