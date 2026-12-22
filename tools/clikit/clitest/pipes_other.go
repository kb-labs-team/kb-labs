//go:build !darwin && !linux

package clitest

import "context"

// RunPipes executes cmd with separate stdin, stdout, and stderr pipes.
func RunPipes(_ context.Context, _ Command, _ []byte, _ Options) (Output, error) {
	return Output{}, ErrUnsupported
}
