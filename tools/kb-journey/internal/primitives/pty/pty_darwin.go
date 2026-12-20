//go:build darwin

package pty

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

type winsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

func openPTY(rows, cols uint16) (master, slave *os.File, err error) {
	masterFd, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	master = os.NewFile(uintptr(masterFd), "/dev/ptmx")
	cleanup := func() {
		_ = master.Close()
	}

	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYGRANT, 0); errno != 0 {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCPTYGRANT: %w", errno)
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYUNLK, 0); errno != 0 {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCPTYUNLK: %w", errno)
	}

	var nameBuf [128]byte
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYGNAME, uintptr(unsafe.Pointer(&nameBuf[0]))); errno != 0 {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCPTYGNAME: %w", errno)
	}
	if n := bytes.IndexByte(nameBuf[:], 0); n >= 0 {
		slavePath := string(nameBuf[:n])
		slaveFd, err := syscall.Open(slavePath, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
		if err != nil {
			cleanup()
			return nil, nil, fmt.Errorf("open pty slave %s: %w", slavePath, err)
		}
		slave = os.NewFile(uintptr(slaveFd), slavePath)
	} else {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCPTYGNAME returned non-terminated path")
	}

	ws := winsize{Rows: rows, Cols: cols}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws))); errno != 0 {
		_ = slave.Close()
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCSWINSZ: %w", errno)
	}

	return master, slave, nil
}

func sysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}
}

func killProcessGroup(pid int, sig os.Signal) error {
	sysSig, ok := sig.(syscall.Signal)
	if !ok {
		return errors.New("signal is not a syscall.Signal")
	}
	return syscall.Kill(-pid, sysSig)
}

func isPTYClosedErr(err error) bool {
	return errors.Is(err, syscall.EIO)
}
