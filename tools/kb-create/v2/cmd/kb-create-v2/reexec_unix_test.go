//go:build unix

package v2cli

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

// case: S-468.12
func TestSelfUpdateReexecUnixPreservesArgsAndSetsGuard(t *testing.T) {
	t.Setenv(selfUpdateReexecEnv, "")
	_ = os.Unsetenv(selfUpdateReexecEnv)

	prev := selfUpdateExecSyscall
	t.Cleanup(func() { selfUpdateExecSyscall = prev })

	var gotPath string
	var gotArgs []string
	var gotEnv []string
	selfUpdateExecSyscall = func(argv0 string, argv, envv []string) error {
		gotPath = argv0
		gotArgs = argv
		gotEnv = envv
		return nil
	}

	args := []string{"/old/kb-create", "update", "--platform-root", "/tmp/my-platform", "--json"}
	if _, err := reexecUpdatedLauncher("/new/kb-create", args, []string{"PATH=/usr/bin"}); err != nil {
		t.Fatalf("reexecUpdatedLauncher failed: %v", err)
	}
	if gotPath != "/new/kb-create" {
		t.Fatalf("exec path = %q, want /new/kb-create", gotPath)
	}
	wantArgs := []string{"/new/kb-create", "update", "--platform-root", "/tmp/my-platform", "--json"}
	if !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Fatalf("exec args = %v, want %v", gotArgs, wantArgs)
	}
	hasGuard := false
	for _, entry := range gotEnv {
		if entry == selfUpdateReexecEnv+"=1" {
			hasGuard = true
		}
		if strings.HasPrefix(entry, selfUpdateReexecEnv+"=") && entry != selfUpdateReexecEnv+"=1" {
			t.Fatalf("unexpected guard env entry %q", entry)
		}
	}
	if !hasGuard {
		t.Fatalf("missing %s=1 in env %v", selfUpdateReexecEnv, gotEnv)
	}
}
