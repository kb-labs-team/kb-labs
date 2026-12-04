//go:build windows

package v2cli

import "os"

// os.Process.Kill uses TerminateProcess with exit code 1 on Windows.
func supervisorProcessWasKilled(state *os.ProcessState) bool {
	return state != nil && state.ExitCode() == 1
}
