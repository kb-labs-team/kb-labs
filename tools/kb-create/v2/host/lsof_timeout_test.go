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

// case: S-025.13
func TestListenerOwnerWaitDelayBoundsInheritedStdoutDescendant(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script lsof stub is Unix-only")
	}
	binDir := t.TempDir()
	stub := filepath.Join(binDir, "lsof")
	// Spawn a background child inheriting stdout and exit immediately; without
	// WaitDelay, cmd.Output() waits until the descendant closes stdout.
	if err := os.WriteFile(stub, []byte("#!/bin/sh\nsleep 10 &\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	origPath := os.Getenv("PATH")
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+origPath)
	origTimeout := listenerOwnerTimeout
	origWaitDelay := listenerOwnerWaitDelay
	listenerOwnerTimeout = 500 * time.Millisecond
	listenerOwnerWaitDelay = 100 * time.Millisecond
	t.Cleanup(func() {
		listenerOwnerTimeout = origTimeout
		listenerOwnerWaitDelay = origWaitDelay
	})

	start := time.Now()
	_ = listenerOwner("49999")
	elapsed := time.Since(start)
	if elapsed > 2*time.Second {
		t.Fatalf("listenerOwner hung for %s waiting on descendant stdout despite WaitDelay", elapsed)
	}
}
