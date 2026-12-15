//go:build darwin || linux

package operationlock

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestLockRefusesNonRegularOrMultiplyLinkedPaths(t *testing.T) {
	foreign := filepath.Join(t.TempDir(), "foreign")
	const contents = "42 unrelated data"
	if err := os.WriteFile(foreign, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, create := range map[string]func(string) error{
		"symlink":  func(path string) error { return os.Symlink(foreign, path) },
		"hardlink": func(path string) error { return os.Link(foreign, path) },
		"fifo":     func(path string) error { return syscall.Mkfifo(path, 0o600) },
		"dir":      func(path string) error { return os.Mkdir(path, 0o700) },
	} {
		t.Run(name, func(t *testing.T) {
			path := Path(t.TempDir())
			if err := create(path); err != nil {
				t.Fatal(err)
			}
			if lease, err := Acquire(path, "must-fail"); lease != nil || !errors.Is(err, ErrIO) {
				if lease != nil {
					lease.Release()
				}
				t.Fatalf("Acquire = %v, %v", lease, err)
			}
			if pid, ok := Holder(path); ok {
				t.Fatalf("Holder read %d from an invalid lock path", pid)
			}
		})
	}
	data, err := os.ReadFile(foreign)
	if err != nil || string(data) != contents {
		t.Fatalf("invalid lock path altered foreign data: %q, %v", data, err)
	}
}
