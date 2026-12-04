//go:build !unix && !windows

package v2cli

import "os"

func supervisorProcessWasKilled(*os.ProcessState) bool { return false }
