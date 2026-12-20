//go:build linux

package snapshot

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
)

// cloneCoW probes `cp --reflink=always -a` on Linux and returns
// ErrCoWUnsupported when the underlying filesystem does not support reflinks.
func cloneCoW(ctx context.Context, src, dst string) error {
	cmd := exec.CommandContext(ctx, "cp", "--reflink=always", "-a", src, dst)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		lower := strings.ToLower(msg)
		if strings.Contains(lower, "failed to clone") ||
			strings.Contains(lower, "not supported") ||
			strings.Contains(lower, "invalid cross-device link") {
			return fmt.Errorf("%w: %s", ErrCoWUnsupported, msg)
		}
		return fmt.Errorf("reflink clone failed (cp --reflink=always -a): %w: %s", err, msg)
	}
	return nil
}
