//go:build darwin || linux

package clitest

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestContainsANSI(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want bool
	}{
		{"plain", "Usage: foo [command]", false},
		{"csi color", "\x1b[31merror\x1b[0m", true},
		{"csi bold", "\x1b[1m[ERR ]\x1b[0m", true},
		{"osc title", "\x1b]0;title\x07", true},
		{"bare esc", "oops \x1b here", true},
	}
	for _, tc := range cases {
		if got := ContainsANSI(tc.in); got != tc.want {
			t.Errorf("%s: ContainsANSI(%q) = %v, want %v", tc.name, tc.in, got, tc.want)
		}
	}
}

func TestContainsStackTrace(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want bool
	}{
		{"clean error", "[ERR ] KB_RUNTIME_INPUT_INVALID: bad flag\nHint: run --help", false},
		{"panic", "panic: nil pointer dereference\n", true},
		{"goroutine dump", "goroutine 1 [running]:\nmain.main()\n", true},
		{"json stack log", `{"level":"ERROR","stack":"runtime/debug.Stack()\n"}`, true},
		{"fatal error", "fatal error: all goroutines are asleep", true},
	}
	for _, tc := range cases {
		if got := ContainsStackTrace(tc.in); got != tc.want {
			t.Errorf("%s: ContainsStackTrace(%q) = %v, want %v", tc.name, tc.in, got, tc.want)
		}
	}
}

func writeFakeCLI(t *testing.T, script string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "fakecli")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestRunContractPassesOnWellBehavedCLI(t *testing.T) {
	bin := writeFakeCLI(t, `
case "$1" in
  --help) echo "Usage: fakecli [command]" ;;
  --version) echo "fakecli 1.0.0" ;;
  --definitely-not-a-real-flag) echo "Error: unknown flag $1. Hint: run fakecli --help" >&2; exit 2 ;;
  watch)
    trap 'echo "bye"; exit 130' INT
    echo "READY"
    while true; do sleep 1; done
    ;;
  *) echo "unknown" >&2; exit 2 ;;
esac
`)
	results := RunContract(context.Background(), ContractSpec{
		Name:             "fakecli",
		Binary:           bin,
		Timeout:          5 * time.Second,
		InterruptArgs:    []string{"watch"},
		InterruptWaitFor: "READY",
	})
	if len(results) != 6 {
		t.Fatalf("got %d results, want 6", len(results))
	}
	for _, r := range results {
		if !r.Passed {
			t.Errorf("contract %s failed unexpectedly: %v (detail=%q)", r.Name, r.Err, r.Detail)
		}
	}
}

func TestRunContractCatchesBugs(t *testing.T) {
	bin := writeFakeCLI(t, `
case "$1" in
  --help) printf '\033[32mUsage:\033[0m buggy\n' ;;
  --version) echo "buggy 0.1" ;;
  --definitely-not-a-real-flag) echo "goroutine 1 [running]:" >&2; exit 1 ;;
  dirty-tty)
    stty -echo -icanon
    echo "DIRTY"
    sleep 5
    ;;
  *) exit 1 ;;
esac
`)
	results := RunContract(context.Background(), ContractSpec{
		Name:             "buggy",
		Binary:           bin,
		Timeout:          5 * time.Second,
		InterruptArgs:    []string{"dirty-tty"},
		InterruptWaitFor: "DIRTY",
	})
	byName := map[string]ContractResult{}
	for _, r := range results {
		byName[r.Name] = r
	}
	if byName["unknown-flag"].Passed {
		t.Error("expected unknown-flag to fail on goroutine stack trace")
	}
	if byName["no-color"].Passed || !strings.Contains(byName["no-color"].Err.Error(), "ANSI") {
		t.Errorf("expected no-color to fail on ANSI leak, got %+v", byName["no-color"])
	}
	if byName["pty-ctrl-c"].Passed {
		t.Errorf("expected pty-ctrl-c to fail when TTY flags are left dirty, got %+v", byName["pty-ctrl-c"])
	}
}

func TestCheckClosedStdinDumbTermTimesOutOnHang(t *testing.T) {
	bin := writeFakeCLI(t, `
if [ "$1" = "--help" ]; then
  sleep 10
fi
`)
	sb, err := NewSandbox("")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sb.Close() }()

	res := CheckClosedStdinDumbTerm(context.Background(), sb, ContractSpec{
		Name:    "hangcli",
		Binary:  bin,
		Timeout: 300 * time.Millisecond,
	})
	if res.Passed {
		t.Fatal("expected hanging CLI to fail closed-stdin-dumb-term check")
	}
}
