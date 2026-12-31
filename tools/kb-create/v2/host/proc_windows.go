//go:build windows

package host

import (
	"github.com/kb-labs/clikit/proc/child"
	"golang.org/x/sys/windows"
)

func TerminateProcessIfIdentity(pid int, processIdentity string) bool {
	return signalPIDWithIdentity(pid, processIdentity, "") == nil
}

func KillProcessIfIdentity(pid int, processIdentity string) bool {
	return signalPIDWithIdentity(pid, processIdentity, "") == nil
}

func TerminateProcessGroupIfIdentity(pid int, processIdentity string) bool {
	return signalProcessGroupWithIdentity(pid, processIdentity, "", func() error { return child.TerminateTree(pid) }) == nil
}

func KillProcessGroupIfIdentity(pid int, processIdentity string) bool {
	return signalProcessGroupWithIdentity(pid, processIdentity, "", func() error { return child.KillTree(pid) }) == nil
}

func TerminateProcessGroupVerified(pid int, processIdentity, platformRoot string) error {
	return signalProcessGroupWithIdentity(pid, processIdentity, platformRoot, func() error { return child.TerminateTree(pid) })
}

func KillProcessGroupVerified(pid int, processIdentity, platformRoot string) error {
	return signalProcessGroupWithIdentity(pid, processIdentity, platformRoot, func() error { return child.KillTree(pid) })
}

func TerminateProcessVerified(pid int, processIdentity, platformRoot string) error {
	return signalPIDWithIdentity(pid, processIdentity, platformRoot)
}

func KillProcessVerified(pid int, processIdentity, platformRoot string) error {
	return signalPIDWithIdentity(pid, processIdentity, platformRoot)
}

func ProcessAlive(pid int) bool { return processAlive(pid) }

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	var code uint32
	if err := windows.GetExitCodeProcess(handle, &code); err != nil {
		return false
	}
	return code == 259 // STILL_ACTIVE
}
