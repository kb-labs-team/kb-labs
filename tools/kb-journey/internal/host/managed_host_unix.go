//go:build !windows

package host

import (
	"errors"
	"os/exec"
	"syscall"

	"github.com/kb-labs/clikit/proc/child"
)

func setProcessGroup(cmd *exec.Cmd) error {
	return child.Configure(cmd, child.ProcessGroup)
}

func getProcessGroupID(pid int) int {
	if pgid, err := syscall.Getpgid(pid); err == nil && pgid > 0 {
		return pgid
	}
	return pid
}

func terminateProcessGroup(cmd *exec.Cmd, pgid int) error {
	if pgid > 0 {
		return child.TerminateTree(pgid)
	}
	if cmd != nil && cmd.Process != nil {
		err := cmd.Process.Signal(syscall.SIGTERM)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	return nil
}

func killProcessGroup(cmd *exec.Cmd, pgid int) error {
	if pgid > 0 {
		return child.KillTree(pgid)
	}
	if cmd != nil && cmd.Process != nil {
		err := cmd.Process.Kill()
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	return nil
}

func processGroupAlive(pgid int) bool {
	if pgid <= 0 {
		return false
	}
	err := syscall.Kill(-pgid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
