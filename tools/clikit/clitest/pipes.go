//go:build darwin || linux

package clitest

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/kb-labs/clikit/proc"
	"github.com/kb-labs/clikit/proc/child"
)

// RunPipes executes cmd with separate stdin, stdout, and stderr pipes under
// child.StartManaged process-group ownership. Nonzero exit codes are returned
// as Output.Exit data with a nil error.
func RunPipes(ctx context.Context, cmd Command, stdin []byte, opts Options) (Output, error) {
	secrets := newSecretTracker(opts.Secrets, opts.Redact)
	resolved, err := resolveCommandPath(cmd)
	if err != nil {
		return Output{}, fmt.Errorf("clitest RunPipes: %s", secrets.redact(err.Error()))
	}

	execCmd := exec.Command(resolved, cmd.Args...)
	if cmd.Dir != "" {
		execCmd.Dir = cmd.Dir
	}
	if cmd.Env != nil {
		execCmd.Env = envSlice(cmd.Env)
	}
	if len(stdin) > 0 {
		execCmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	execCmd.Stdout = &stdout
	execCmd.Stderr = &stderr

	started, err := child.StartManaged(execCmd, child.ProcessGroup, proc.ChildProcessObserver())
	if err != nil {
		return Output{}, fmt.Errorf("clitest RunPipes start: %s", secrets.redact(err.Error()))
	}
	waitErr := started.Wait(ctx)
	exit, infraErr := extractExit(waitErr)
	out := Output{
		Exit:   exit,
		Stdout: stdout.String(),
		Stderr: stderr.String(),
	}
	if opts.ArtifactDir != "" {
		if mkErr := os.MkdirAll(opts.ArtifactDir, 0o755); mkErr == nil {
			_ = os.WriteFile(filepath.Join(opts.ArtifactDir, "stdout.txt"), []byte(secrets.redact(out.Stdout)), 0o600)
			_ = os.WriteFile(filepath.Join(opts.ArtifactDir, "stderr.txt"), []byte(secrets.redact(out.Stderr)), 0o600)
		}
	}
	if infraErr != nil {
		return out, fmt.Errorf("clitest RunPipes wait: %s", secrets.redact(infraErr.Error()))
	}
	return out, nil
}
