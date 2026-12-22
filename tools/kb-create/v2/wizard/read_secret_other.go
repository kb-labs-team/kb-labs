//go:build !unix

package wizard

import (
	"io"

	"github.com/charmbracelet/x/term"
)

func readPasswordRestoringTTY(fd uintptr, _ io.Writer) ([]byte, error) {
	return term.ReadPassword(fd)
}
