//go:build darwin || linux

package doctor

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

type lockProbeKind uint8

const (
	lockProbeAbsent lockProbeKind = iota
	lockProbeUnlocked
	lockProbeHeld
	lockProbeInvalid
	lockProbeUnsupported
)

func validLockFileInfo(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && info.Mode().IsRegular() && stat.Nlink == 1
}

// probeOperationLock inspects operation.lock without modifying its inode or
// contents. It uses a non-blocking shared flock so read-only doctor runs do
// not contend with one another while still detecting an active exclusive lock.
func probeOperationLock(path string) (lockProbeKind, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return lockProbeAbsent, nil
	}
	if err != nil {
		return lockProbeInvalid, err
	}
	if !validLockFileInfo(info) {
		return lockProbeInvalid, fmt.Errorf("operation lock %q must be a regular file with one link", path)
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return lockProbeInvalid, err
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil {
		return lockProbeInvalid, err
	}
	if !validLockFileInfo(info) {
		return lockProbeInvalid, fmt.Errorf("operation lock %q must be a regular file with one link", path)
	}
	err = syscall.Flock(int(file.Fd()), syscall.LOCK_SH|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
		return lockProbeHeld, nil
	}
	if err != nil {
		return lockProbeInvalid, err
	}
	_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	return lockProbeUnlocked, nil
}

// openAndLockExclusive opens an existing regular single-link lock file and
// acquires an exclusive non-blocking flock so stale metadata can be cleared
// safely without replacing the shared inode.
func openAndLockExclusive(path string) (*os.File, lockProbeKind, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, lockProbeAbsent, nil
	}
	if err != nil {
		return nil, lockProbeInvalid, err
	}
	if !validLockFileInfo(info) {
		return nil, lockProbeInvalid, fmt.Errorf("operation lock %q must be a regular file with one link", path)
	}
	file, err := os.OpenFile(path, os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, lockProbeInvalid, err
	}
	info, err = file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, lockProbeInvalid, err
	}
	if !validLockFileInfo(info) {
		_ = file.Close()
		return nil, lockProbeInvalid, fmt.Errorf("operation lock %q must be a regular file with one link", path)
	}
	err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
		_ = file.Close()
		return nil, lockProbeHeld, nil
	}
	if err != nil {
		_ = file.Close()
		return nil, lockProbeInvalid, err
	}
	return file, lockProbeUnlocked, nil
}

func unlockAndClose(file *os.File) {
	_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	_ = file.Close()
}
