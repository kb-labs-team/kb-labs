// Package shell contains helpers for constructing POSIX shell command words.
package shell

import "strings"

// Quote returns s as one POSIX shell word, preserving every input byte.
func Quote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

// QuotePath quotes a remote path as one shell word. A leading ~/ retains its
// conventional home-relative meaning through the trusted "$HOME" expansion.
func QuotePath(path string) string {
	if strings.HasPrefix(path, "~/") {
		return `"$HOME"` + Quote(path[1:])
	}
	if path == "~" {
		return `"$HOME"`
	}
	return Quote(path)
}
