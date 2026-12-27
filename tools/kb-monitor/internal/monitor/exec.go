package monitor

import (
	"fmt"
	"strings"

	"github.com/kb-labs/kb-monitor/internal/ssh"
)

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func composePath(path string) string {
	if suffix, ok := strings.CutPrefix(path, "~/"); ok {
		return `"$HOME"/` + shellQuote(suffix)
	}
	return shellQuote(path)
}

func execCommand(composeFile, service string, args []string) string {
	parts := []string{"docker compose -f", composePath(composeFile), "exec -T --", shellQuote(service)}
	for _, arg := range args {
		parts = append(parts, shellQuote(arg))
	}
	return strings.Join(parts, " ")
}

// ExecContainer passes the original argv directly to Compose without a second shell.
func ExecContainer(client *ssh.Client, composeFile, service string, args []string) (string, error) {
	remote := execCommand(composeFile, service, args)
	out, err := client.Run(remote)
	if err != nil {
		return out, fmt.Errorf("exec: %w", err)
	}
	return out, nil
}
