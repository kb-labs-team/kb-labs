//go:build darwin || linux

package operationlock

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

var errFileLocked = errors.New("operation lock is held")

func openLockFile(path string, flags int) (*os.File, error) {
	invalid := fmt.Errorf("operation lock %q must be a regular file with one link", path)
	info, err := os.Lstat(path)
	if err == nil && !validLockFile(info) {
		return nil, invalid
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	file, err := os.OpenFile(path, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return nil, err
	}
	info, err = file.Stat()
	if err == nil && !validLockFile(info) {
		err = invalid
	}
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

func validLockFile(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && info.Mode().IsRegular() && stat.Nlink == 1
}

func lockFile(file *os.File) error {
	err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
		return errFileLocked
	}
	return err
}

func unlockFile(file *os.File) { _ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN) }
