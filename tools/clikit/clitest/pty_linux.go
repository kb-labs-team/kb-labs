//go:build linux

package clitest

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

type winsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

func openPTY(rows, cols uint16) (master, slave *os.File, err error) {
	masterFD, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	master = os.NewFile(uintptr(masterFD), "/dev/ptmx")
	cleanup := func() {
		_ = master.Close()
	}

	var unlock int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCSPTLCK: %w", errno)
	}

	var ptyNum uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&ptyNum))); errno != 0 {
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCGPTN: %w", errno)
	}

	slavePath := fmt.Sprintf("/dev/pts/%d", ptyNum)
	slaveFD, err := syscall.Open(slavePath, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		cleanup()
		return nil, nil, fmt.Errorf("open pty slave %s: %w", slavePath, err)
	}
	slave = os.NewFile(uintptr(slaveFD), slavePath)

	ws := winsize{Rows: rows, Cols: cols}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws))); errno != 0 {
		_ = slave.Close()
		cleanup()
		return nil, nil, fmt.Errorf("ioctl TIOCSWINSZ: %w", errno)
	}
	return master, slave, nil
}

type termState struct {
	echo   bool
	icanon bool
	isig   bool
}

func readTermState(fd uintptr) (termState, error) {
	tios, err := unix.IoctlGetTermios(int(fd), unix.TCGETS)
	if err != nil {
		return termState{}, err
	}
	return termState{
		echo:   tios.Lflag&unix.ECHO != 0,
		icanon: tios.Lflag&unix.ICANON != 0,
		isig:   tios.Lflag&unix.ISIG != 0,
	}, nil
}

func isPTYClosedErr(err error) bool {
	return errors.Is(err, syscall.EIO)
}
