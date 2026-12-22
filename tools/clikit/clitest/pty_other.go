//go:build !darwin && !linux

package clitest

import "os"

func openPTY(_, _ uint16) (master, slave *os.File, err error) {
	return nil, nil, ErrUnsupported
}

type termState struct {
	echo   bool
	icanon bool
	isig   bool
}

func readTermState(_ uintptr) (termState, error) {
	return termState{}, ErrUnsupported
}

func isPTYClosedErr(_ error) bool {
	return false
}
