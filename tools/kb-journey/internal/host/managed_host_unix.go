//go:build !windows

package host

import (
	"errors"
	"os/exec"
	"syscall"
)

func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func getProcessGroupID(pid int) int {
	if pgid, err := syscall.Getpgid(pid); err == nil && pgid > 0 {
		return pgid
	}
	return pid
}

func signalProcessGroup(pgid int, sig syscall.Signal) error {
	if pgid <= 0 {
		return nil
	}
	err := syscall.Kill(-pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func terminateProcessGroup(cmd *exec.Cmd, pgid int) error {
	if pgid > 0 {
		return signalProcessGroup(pgid, syscall.SIGTERM)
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
		return signalProcessGroup(pgid, syscall.SIGKILL)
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
