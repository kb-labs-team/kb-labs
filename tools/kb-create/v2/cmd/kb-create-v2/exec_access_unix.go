//go:build unix

package v2cli

import (
	"os"

	"golang.org/x/sys/unix"
)

func canExecuteFile(path string, _ os.FileInfo) bool {
	return unix.Faccessat(unix.AT_FDCWD, path, unix.X_OK, unix.AT_EACCESS) == nil
}
