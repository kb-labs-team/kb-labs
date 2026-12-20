//go:build darwin

package snapshot

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"strings"
)

// cloneCoW uses APFS clonefile semantics via `cp -cR` on macOS.
func cloneCoW(ctx context.Context, src, dst string) error {
	cmd := exec.CommandContext(ctx, "cp", "-cR", src, dst)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if strings.Contains(msg, "not supported") || strings.Contains(msg, "Operation not supported") {
			return fmt.Errorf("%w: %s", ErrCoWUnsupported, msg)
		}
		return fmt.Errorf("apfs clone failed (cp -cR): %w: %s", err, msg)
	}
	return nil
}
