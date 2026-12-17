//go:build linux

package proc

import (
	"io/fs"
	"syscall"
	"testing"
)

func TestChildProcessVanishedCoversExitDuringRead(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"open after exit", &fs.PathError{Op: "open", Path: "/proc/1/stat", Err: syscall.ENOENT}, true},
		{"read after reap", &fs.PathError{Op: "read", Path: "/proc/1/stat", Err: syscall.ESRCH}, true},
		{"permission", &fs.PathError{Op: "open", Path: "/proc/1/stat", Err: syscall.EACCES}, false},
	}
	for _, c := range cases {
		if got := childProcessVanished(c.err); got != c.want {
			t.Errorf("%s: childProcessVanished = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestParseChildProcStatProcessGroupDuringExit(t *testing.T) {
	// Linux do_task_stat initializes pgid to -1 and leaves it there if
	// lock_task_sighand fails while a task is exiting. comm may contain ')'.
	cases := []struct {
		name    string
		stat    string
		group   int
		invalid bool
	}{
		{"live", "123 (worker ) name) S 1 123 123 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 98765", 123, false},
		{"exiting", "123 (worker ) name) X 1 -1 -1 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 98765", -1, false},
		{"namespace without group", "123 (worker) I 0 0 0 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 98765", 0, false},
		{"invalid group", "123 (worker) S 1 invalid 123 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 98765", 0, true},
		{"invalid negative group", "123 (worker) S 1 -2 123 0 -1 0 0 0 0 0 0 0 0 0 0 0 1 0 98765", 0, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			stat, err := parseChildProcStat(123, []byte(c.stat))
			if (err != nil) != c.invalid {
				t.Fatalf("parse error = %v, want invalid = %v", err, c.invalid)
			}
			if err == nil && (stat.processGroupID != c.group || stat.startTicks != 98765) {
				t.Fatalf("parsed stat = %+v, want group %d and start ticks 98765", stat, c.group)
			}
		})
	}
}
