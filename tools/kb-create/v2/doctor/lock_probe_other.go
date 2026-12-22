//go:build !darwin && !linux

package doctor

import (
	"errors"
	"os"
)

type lockProbeKind uint8

const (
	lockProbeAbsent lockProbeKind = iota
	lockProbeUnlocked
	lockProbeHeld
	lockProbeInvalid
	lockProbeUnsupported
)

func probeOperationLock(path string) (lockProbeKind, error) {
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return lockProbeAbsent, nil
	} else if err != nil {
		return lockProbeInvalid, err
	}
	return lockProbeUnsupported, nil
}

func openAndLockExclusive(path string) (*os.File, lockProbeKind, error) {
	kind, err := probeOperationLock(path)
	return nil, kind, err
}

func unlockAndClose(*os.File) {}
