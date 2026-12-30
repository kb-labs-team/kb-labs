//go:build darwin

package host

import (
	"errors"
	"testing"

	"github.com/kb-labs/clikit/diag"
)

// case: S-468.7
func TestDarwinDoubleCheckIdentityBlocksSignalOnMismatchOrChange(t *testing.T) {
	base := darwinProcessSnapshot{
		pid:          1234,
		startSec:     1700000000,
		startUsec:    42,
		exePath:      "/opt/kb/node",
		identity:     "expected-token",
		platformRoot: "/opt/kb",
	}

	t.Run("matches both snapshots and signals once", func(t *testing.T) {
		signals := 0
		err := signalDarwinWithDoubleCheck(1234, "expected-token", "/opt/kb", func(int) (darwinProcessSnapshot, error) {
			return base, nil
		}, func() error {
			signals++
			return nil
		})
		if err != nil || signals != 1 {
			t.Fatalf("got err=%v signals=%d, want nil and 1", err, signals)
		}
	})

	t.Run("blocks signal when snapshot changes between checks", func(t *testing.T) {
		calls := 0
		signals := 0
		changed := base
		changed.startUsec = 99
		err := signalDarwinWithDoubleCheck(1234, "expected-token", "/opt/kb", func(int) (darwinProcessSnapshot, error) {
			calls++
			if calls == 1 {
				return base, nil
			}
			return changed, nil
		}, func() error {
			signals++
			return nil
		})
		var typed *diag.Diag
		if !errors.As(err, &typed) || typed.Code != "KB_HOST_IDENTITY_UNVERIFIED" {
			t.Fatalf("got err=%v, want KB_HOST_IDENTITY_UNVERIFIED", err)
		}
		if signals != 0 {
			t.Fatalf("signals sent = %d, want 0", signals)
		}
	})

	t.Run("blocks signal when token does not match", func(t *testing.T) {
		signals := 0
		wrong := base
		wrong.identity = "foreign-token"
		err := signalDarwinWithDoubleCheck(1234, "expected-token", "/opt/kb", func(int) (darwinProcessSnapshot, error) {
			return wrong, nil
		}, func() error {
			signals++
			return nil
		})
		var typed *diag.Diag
		if !errors.As(err, &typed) || typed.Code != "KB_HOST_IDENTITY_UNVERIFIED" {
			t.Fatalf("got err=%v, want KB_HOST_IDENTITY_UNVERIFIED", err)
		}
		if signals != 0 {
			t.Fatalf("signals sent = %d, want 0", signals)
		}
	})

	t.Run("blocks signal when platformRoot ownership differs or is missing", func(t *testing.T) {
		for _, root := range []string{"", "/other/kb"} {
			signals := 0
			foreign := base
			foreign.platformRoot = root
			err := signalDarwinWithDoubleCheck(1234, "expected-token", "/opt/kb", func(int) (darwinProcessSnapshot, error) {
				return foreign, nil
			}, func() error {
				signals++
				return nil
			})
			var typed *diag.Diag
			if !errors.As(err, &typed) || typed.Code != "KB_HOST_IDENTITY_UNVERIFIED" {
				t.Fatalf("root=%q got err=%v, want KB_HOST_IDENTITY_UNVERIFIED", root, err)
			}
			if signals != 0 {
				t.Fatalf("root=%q signals sent = %d, want 0", root, signals)
			}
		}
	})
}
