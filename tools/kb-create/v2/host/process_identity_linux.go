//go:build linux

package host

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func ProcessIdentityForPID(pid int) (string, error) {
	if pid == os.Getpid() {
		return currentProcessIdentity()
	}
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/environ")
	if err != nil {
		return "", fmt.Errorf("read process %d environment: %w", pid, err)
	}
	return processIdentityFromLinuxEnvironment(data)
}

func processIdentityFromLinuxEnvironment(data []byte) (string, error) {
	identity, err := processIdentityFromEnvironment(data)
	if err != nil {
		return "", err
	}
	if identity == "" {
		// A readable environment without the recorded token does not verify
		// either identity. Keep it undetermined; callers must never treat this
		// as permission to signal the process.
		return "", errProcessEnvironmentNotReady
	}
	return identity, nil
}

// signalPIDWithIdentity opens a pidfd for pid, verifies /proc/<pid>/environ
// while holding that fd open, and delivers sig via pidfd_send_signal so PID
// reuse cannot redirect the signal to an unrelated process.
func signalPIDWithIdentity(pid int, expected string, platformRoot string, sig syscall.Signal) error {
	if pid <= 0 || expected == "" {
		return HostIdentityUnverified(pid, platformRoot, "missing PID or process identity token")
	}
	if pid == os.Getpid() {
		return HostIdentityUnverified(pid, platformRoot, "refusing to signal current process")
	}
	pidfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return HostIdentityUnverified(pid, platformRoot, fmt.Sprintf("pidfd_open failed: %v", err))
	}
	defer unix.Close(pidfd)

	if err := verifyLinuxEnvironForPidfd(pid, expected, func(target int) ([]byte, error) {
		return os.ReadFile("/proc/" + strconv.Itoa(target) + "/environ")
	}); err != nil {
		return HostIdentityUnverified(pid, platformRoot, err.Error())
	}
	if err := unix.PidfdSendSignal(pidfd, sig, nil, 0); err != nil {
		if errors.Is(err, unix.ESRCH) {
			return nil
		}
		return HostIdentityUnverified(pid, platformRoot, fmt.Sprintf("pidfd_send_signal failed: %v", err))
	}
	return nil
}

// signalProcessGroupWithIdentity opens a pidfd for pid, verifies /proc/<pid>/environ
// while holding that fd open, and delivers sig strictly through pidfd_send_signal
// (never falling back to numeric syscall.Kill(-pid, sig)) to avoid PID-group reuse races.
func signalProcessGroupWithIdentity(pid int, expected string, platformRoot string, sig syscall.Signal, _ func() error) error {
	if pid <= 0 || expected == "" {
		return HostIdentityUnverified(pid, platformRoot, "missing PID or process identity token")
	}
	if pid == os.Getpid() {
		return HostIdentityUnverified(pid, platformRoot, "refusing to signal current process")
	}
	pidfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return HostIdentityUnverified(pid, platformRoot, fmt.Sprintf("pidfd_open failed: %v", err))
	}
	defer unix.Close(pidfd)

	if err := verifyLinuxEnvironForPidfd(pid, expected, func(target int) ([]byte, error) {
		return os.ReadFile("/proc/" + strconv.Itoa(target) + "/environ")
	}); err != nil {
		return HostIdentityUnverified(pid, platformRoot, err.Error())
	}
	// While holding the verified leader's pidfd open (preventing PGID reuse),
	// discover and signal every descendant in the same process group through its own
	// pidfd_open + pidfd_send_signal handle (never numeric syscall.Kill(-pid, sig)).
	for _, memberPID := range collectLinuxProcessGroupMembers(pid) {
		memberFD, openErr := unix.PidfdOpen(memberPID, 0)
		if openErr != nil {
			continue
		}
		if sameLinuxProcessGroup(memberPID, pid) {
			if sigErr := unix.PidfdSendSignal(memberFD, sig, nil, 0); sigErr != nil && !errors.Is(sigErr, unix.ESRCH) {
				unix.Close(memberFD)
				return HostIdentityUnverified(memberPID, platformRoot, fmt.Sprintf("pidfd_send_signal descendant failed: %v", sigErr))
			}
		}
		unix.Close(memberFD)
	}
	if err := unix.PidfdSendSignal(pidfd, sig, nil, 0); err != nil {
		if errors.Is(err, unix.ESRCH) {
			return nil
		}
		return HostIdentityUnverified(pid, platformRoot, fmt.Sprintf("pidfd_send_signal failed: %v", err))
	}
	return nil
}

func collectLinuxProcessGroupMembers(leaderPID int) []int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var members []int
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		memberPID, err := strconv.Atoi(entry.Name())
		if err != nil || memberPID <= 0 || memberPID == leaderPID || memberPID == os.Getpid() {
			continue
		}
		if sameLinuxProcessGroup(memberPID, leaderPID) {
			members = append(members, memberPID)
		}
	}
	return members
}

func sameLinuxProcessGroup(pid, leaderPGID int) bool {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	// Format: pid (comm) state ppid pgrp ...
	closeParen := strings.LastIndexByte(string(data), ')')
	if closeParen < 0 || closeParen+2 >= len(data) {
		return false
	}
	fields := strings.Fields(string(data[closeParen+2:]))
	if len(fields) < 3 {
		return false
	}
	pgrp, err := strconv.Atoi(fields[2])
	return err == nil && pgrp == leaderPGID
}

func verifyLinuxEnvironForPidfd(pid int, expected string, readEnv func(int) ([]byte, error)) error {
	if pid <= 0 || expected == "" {
		return errors.New("missing PID or expected identity")
	}
	data, err := readEnv(pid)
	if err != nil {
		return fmt.Errorf("read process %d environment: %w", pid, err)
	}
	actual, err := processIdentityFromLinuxEnvironment(data)
	if err != nil {
		return fmt.Errorf("process %d environment identity unreadable: %w", pid, err)
	}
	if actual != expected {
		return errors.New("process identity token mismatch")
	}
	return nil
}
