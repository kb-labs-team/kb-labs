package monitor

import (
	"os/exec"
	"strings"
	"testing"
)

func TestShellQuote(t *testing.T) {
	for _, s := range []string{"", "two words", "a'b", "\"$HOME\"", "$(echo expanded)", "`echo expanded`", "one\ntwo"} {
		out, err := exec.Command("sh", "-c", "printf '%s' "+shellQuote(s)).Output()
		if err != nil || string(out) != s {
			t.Errorf("shellQuote(%q) returned %q through sh: %v", s, out, err)
		}
	}
}

func TestExecCommandPreservesArguments(t *testing.T) {
	args := []string{"sh", "-c", "echo '$HOME'\necho `pwd`"}
	command := execCommand("~/app name/$file", "api'$(pwd)", args)
	sh := exec.Command("sh", "-c", "HOME='/home/test user'; docker() { printf '%s\\000' \"$@\"; }; "+command)
	out, err := sh.Output()
	want := append([]string{"compose", "-f", "/home/test user/app name/$file", "exec", "-T", "--", "api'$(pwd)"}, args...)
	if err != nil || string(out) != strings.Join(want, "\x00")+"\x00" {
		t.Fatalf("remote argv = %q, want %q: %v", out, want, err)
	}
}
