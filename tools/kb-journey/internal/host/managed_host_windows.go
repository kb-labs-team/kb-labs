//go:build windows

package host

import (
	"os"
	"os/exec"
)

func setProcessGroup(_ *exec.Cmd) error { return nil }

func getProcessGroupID(pid int) int {
	return pid
}

func terminateProcessGroup(cmd *exec.Cmd, _ int) error {
	if cmd != nil && cmd.Process != nil {
		return cmd.Process.Signal(os.Interrupt)
	}
	return nil
}

func killProcessGroup(cmd *exec.Cmd, _ int) error {
	if cmd != nil && cmd.Process != nil {
		return cmd.Process.Kill()
	}
	return nil
}

func processGroupAlive(_ int) bool {
	return false
}
