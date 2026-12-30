//go:build !windows && !linux && !darwin

package host

import (
	"errors"
	"syscall"
)

func ProcessIdentityForPID(int) (string, error) {
	return "", errors.New("process identity verification is unsupported on this platform")
}

func signalPIDWithIdentity(pid int, _ string, platformRoot string, _ syscall.Signal) error {
	return HostIdentityUnverified(pid, platformRoot, "identity-bound signaling is unsupported on this platform")
}

func signalProcessGroupWithIdentity(pid int, _ string, platformRoot string, _ syscall.Signal, _ func() error) error {
	return HostIdentityUnverified(pid, platformRoot, "identity-bound signaling is unsupported on this platform")
}
