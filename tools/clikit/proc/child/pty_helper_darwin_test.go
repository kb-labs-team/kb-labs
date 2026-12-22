//go:build darwin

package child

import (
	"bytes"
	"os"
	"syscall"
	"testing"
	"unsafe"
)

func openTestPTY(t *testing.T) (master, slave *os.File) {
	t.Helper()
	masterFD, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		t.Fatalf("open /dev/ptmx: %v", err)
	}
	master = os.NewFile(uintptr(masterFD), "/dev/ptmx")
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYGRANT, 0); errno != 0 {
		_ = master.Close()
		t.Fatalf("TIOCPTYGRANT: %v", errno)
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYUNLK, 0); errno != 0 {
		_ = master.Close()
		t.Fatalf("TIOCPTYUNLK: %v", errno)
	}
	var nameBuf [128]byte
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCPTYGNAME, uintptr(unsafe.Pointer(&nameBuf[0]))); errno != 0 {
		_ = master.Close()
		t.Fatalf("TIOCPTYGNAME: %v", errno)
	}
	n := bytes.IndexByte(nameBuf[:], 0)
	if n < 0 {
		_ = master.Close()
		t.Fatal("TIOCPTYGNAME returned non-terminated path")
	}
	slavePath := string(nameBuf[:n])
	slaveFD, err := syscall.Open(slavePath, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = master.Close()
		t.Fatalf("open slave %s: %v", slavePath, err)
	}
	return master, os.NewFile(uintptr(slaveFD), slavePath)
}
