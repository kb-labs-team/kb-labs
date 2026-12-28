//go:build !unix

package v2cli

import "os"

func canExecuteFile(_ string, info os.FileInfo) bool {
	return info.Mode().Perm()&0o111 != 0
}
