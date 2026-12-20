//go:build !darwin && !linux

package pty

import (
	"os"
	"syscall"
)

func openPTY(_, _ uint16) (master, slave *os.File, err error) {
	return nil, nil, ErrUnsupported
}

func sysProcAttr() *syscall.SysProcAttr {
	return nil
}

func killProcessGroup(_ int, _ os.Signal) error {
	return ErrUnsupported
}

func isPTYClosedErr(_ error) bool {
	return false
}
