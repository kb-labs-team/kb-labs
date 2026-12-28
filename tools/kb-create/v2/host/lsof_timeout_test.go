package host

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// case: S-025.13
func TestListenerOwnerHonorsLsofTimeout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script lsof stub is Unix-only")
	}
	binDir := t.TempDir()
	stub := filepath.Join(binDir, "lsof")
	if err := os.WriteFile(stub, []byte("#!/bin/sh\nsleep 10\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+origPath)
	origTimeout := listenerOwnerTimeout
	listenerOwnerTimeout = 100 * time.Millisecond
	t.Cleanup(func() { listenerOwnerTimeout = origTimeout })

	start := time.Now()
	_ = listenerOwner("49999")
	elapsed := time.Since(start)
	if elapsed > 2*time.Second {
		t.Fatalf("listenerOwner hung for %s despite 100ms timeout", elapsed)
	}
}
