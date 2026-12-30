//go:build unix

package v2cli

import (
	"fmt"
	"os"
	"strings"
	"syscall"
)

const selfUpdateReexecEnv = "KB_CREATE_SELF_UPDATE_REEXEC"

var (
	selfUpdateExecSyscall = syscall.Exec
	selfUpdateReexecFunc  = reexecUpdatedLauncher
)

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

// reexecUpdatedLauncher replaces the current process exactly once with the
// newly installed launcher binary, preserving argv, platformRoot, --json, and
// exit code. It refuses to run if KB_CREATE_SELF_UPDATE_REEXEC=1 is already set.
func reexecUpdatedLauncher(executable string, args, env []string) (int, error) {
	if isSelfUpdateReexec() {
		return 0, fmt.Errorf("refusing nested launcher self-update re-exec (%s=1 is already set)", selfUpdateReexecEnv)
	}
	if strings.TrimSpace(executable) == "" {
		return 0, fmt.Errorf("re-exec target executable path is empty")
	}
	if len(args) == 0 {
		args = []string{executable}
	} else {
		copied := make([]string, len(args))
		copy(copied, args)
		copied[0] = executable
		args = copied
	}
	if err := selfUpdateExecSyscall(executable, args, withReexecEnv(env)); err != nil {
		return 0, fmt.Errorf("re-exec updated launcher %s: %w", executable, err)
	}
	return 0, nil
}
