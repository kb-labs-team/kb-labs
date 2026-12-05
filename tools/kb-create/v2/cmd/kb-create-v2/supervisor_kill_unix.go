//go:build unix

package v2cli

import (
	"os"
	"syscall"
)

func supervisorProcessWasKilled(state *os.ProcessState) bool {
	if state == nil {
		return false
	}
	status, ok := state.Sys().(syscall.WaitStatus)
	return ok && status.Signaled() && status.Signal() == syscall.SIGKILL
}
