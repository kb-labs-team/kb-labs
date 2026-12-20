//go:build !darwin && !linux

package snapshot

import "context"

func cloneCoW(_ context.Context, _, _ string) error {
	return ErrCoWUnsupported
}
