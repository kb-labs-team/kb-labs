//go:build unix

package wizard

import (
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/charmbracelet/x/term"
)

// readPasswordRestoringTTY reads a password with echo disabled while ensuring
// the terminal state is restored even if SIGINT or SIGTERM terminates the
// process mid-prompt (term.ReadPassword alone leaves ECHO disabled on signal).
func readPasswordRestoringTTY(fd uintptr, out io.Writer) ([]byte, error) {
	prevState, stateErr := term.GetState(fd)
	if stateErr == nil {
		sigCh := make(chan os.Signal, 1)
		stopCh := make(chan struct{})
		doneCh := make(chan struct{})
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		go func() {
			defer close(doneCh)
			select {
			case sig := <-sigCh:
				signal.Stop(sigCh)
				_ = term.Restore(fd, prevState)
				if out != nil {
					_, _ = fmt.Fprintln(out)
				}
				if sysSig, ok := sig.(syscall.Signal); ok {
					_ = syscall.Kill(os.Getpid(), sysSig)
				}
			case <-stopCh:
				signal.Stop(sigCh)
			}
		}()
		defer func() {
			close(stopCh)
			<-doneCh
			_ = term.Restore(fd, prevState)
		}()
	}
	return term.ReadPassword(fd)
}
