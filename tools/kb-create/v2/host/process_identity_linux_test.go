//go:build linux

package host

import (
	"errors"
	"testing"
)

func TestLinuxEnvironmentWithoutLaunchTokenIsNotVerified(t *testing.T) {
	identity, err := processIdentityFromLinuxEnvironment([]byte("PATH=/bin\x00"))
	if identity != "" {
		t.Fatalf("identity = %q, want no verified identity", identity)
	}
	if !errors.Is(err, errProcessEnvironmentNotReady) {
		t.Fatalf("error = %v, want %v", err, errProcessEnvironmentNotReady)
	}
	if status := processIdentityStatusWithReader(42, "launch-token", func(int) (string, error) {
		return processIdentityFromLinuxEnvironment([]byte("PATH=/bin\x00"))
	}, func(int) bool { return true }); status != ProcessIdentityUndetermined {
		t.Fatalf("status = %v, want undetermined until the launch token is observable", status)
	}
	signals := 0
	if signalWithIdentityReader(42, "launch-token", func(int) (string, error) {
		return processIdentityFromLinuxEnvironment([]byte("PATH=/bin\x00"))
	}, func(int) bool { return true }, func() error {
		signals++
		return nil
	}) {
		t.Fatal("process with unverified identity was signalled")
	}
	if signals != 0 {
		t.Fatalf("signals sent = %d, want 0", signals)
	}
}

// case: S-468.7
func TestVerifyLinuxEnvironForPidfdFailsClosed(t *testing.T) {
	if err := verifyLinuxEnvironForPidfd(42, "expected-token", func(int) ([]byte, error) {
		return []byte(ProcessIdentityEnv + "=expected-token\x00"), nil
	}); err != nil {
		t.Fatalf("matching token failed: %v", err)
	}
	for _, tc := range []struct {
		name string
		read func(int) ([]byte, error)
	}{
		{
			name: "missing token",
			read: func(int) ([]byte, error) { return []byte("PATH=/bin\x00"), nil },
		},
		{
			name: "mismatched token",
			read: func(int) ([]byte, error) { return []byte(ProcessIdentityEnv + "=other-token\x00"), nil },
		},
		{
			name: "unreadable environ",
			read: func(int) ([]byte, error) { return nil, errors.New("permission denied") },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := verifyLinuxEnvironForPidfd(42, "expected-token", tc.read); err == nil {
				t.Fatalf("expected failure for %s", tc.name)
			}
		})
	}
}
