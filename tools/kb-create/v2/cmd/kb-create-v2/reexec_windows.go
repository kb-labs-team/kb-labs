//go:build windows

package v2cli

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

const selfUpdateReexecEnv = "KB_CREATE_SELF_UPDATE_REEXEC"

var selfUpdateReexecFunc = reexecUpdatedLauncher

func withReexecEnv(env []string) []string {
	prefix := selfUpdateReexecEnv + "="
	out := make([]string, 0, len(env)+1)
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, prefix+"1")
}

func isSelfUpdateReexec() bool {
	return os.Getenv(selfUpdateReexecEnv) == "1"
}

// reexecUpdatedLauncher spawns the newly installed launcher binary once on
// Windows, forwarding stdin/stdout/stderr, argv, platformRoot, --json, and the
// child exit code. It refuses to run if KB_CREATE_SELF_UPDATE_REEXEC=1 is set.
func reexecUpdatedLauncher(executable string, args, env []string) (int, error) {
	if isSelfUpdateReexec() {
		return 0, fmt.Errorf("refusing nested launcher self-update re-exec (%s=1 is already set)", selfUpdateReexecEnv)
	}
	if strings.TrimSpace(executable) == "" {
		return 0, fmt.Errorf("re-exec target executable path is empty")
	}
	var childArgs []string
	if len(args) > 1 {
		childArgs = args[1:]
	}
	cmd := exec.Command(executable, childArgs...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Env = withReexecEnv(env)
	err := cmd.Run()
	if err == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), nil
	}
	return 0, fmt.Errorf("re-exec updated launcher %s: %w", executable, err)
}
