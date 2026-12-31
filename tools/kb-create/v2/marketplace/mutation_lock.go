package marketplace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/versionroot"
)

const MutationLockSchema = "kb.marketplace.mutation-lock/v1"

type MutationLockToken struct {
	Path  string `json:"path"`
	Token string `json:"token"`
}

type mutationLockRecord struct {
	Schema string `json:"schema"`
	Token  string `json:"token"`
	PID    int    `json:"pid"`
}

type MutationLease struct {
	token MutationLockToken
}

type MutationBusyError struct {
	PID     int
	Stale   bool
	Cause   error
	Message string
}

func (err *MutationBusyError) Error() string {
	if err.Message != "" {
		return err.Message
	}
	state := "another Marketplace operation is updating the package lock"
	if err.Stale {
		state = "a stale Marketplace mutation guard is blocking package changes; recover the owning operation before retrying"
	}
	if err.PID > 0 {
		state += fmt.Sprintf(" (owner PID %d)", err.PID)
	}
	if err.Cause != nil {
		state += ": " + err.Cause.Error()
	}
	return state
}
func (err *MutationBusyError) Unwrap() error { return err.Cause }

func MutationBusyDiagnostic(cause error) *diag.Diag {
	var busy *MutationBusyError
	if !errors.As(cause, &busy) {
		return nil
	}
	message := "Another Marketplace package mutation is still in progress."
	if busy.Stale {
		message = "A stale Marketplace package mutation lease is blocking this operation."
	}
	hint := "Wait for any active kb-create update or kb marketplace install, uninstall, link, or update process to finish. If none are running and the lease is stale, remove <install-root>/state/marketplace.lock.guard, then retry."
	return contracts.NewDiag("KB_MARKETPLACE_MUTATION_BUSY", message, hint, cause)
}

func (lease *MutationLease) Token() MutationLockToken {
	if lease == nil {
		return MutationLockToken{}
	}
	return lease.token
}

// AcquireMutationLease serializes update snapshot/activation with Marketplace
// writers. The guard lives under the install container, so it remains stable
// while the active platform pointer changes.
func AcquireMutationLease(ctx context.Context, installRoot string) (*MutationLease, error) {
	root, err := filepath.Abs(installRoot)
	if err != nil {
		return nil, err
	}
	guard := filepath.Join(root, "state", "marketplace.lock.guard")
	if err := os.MkdirAll(filepath.Dir(guard), 0o700); err != nil {
		return nil, err
	}
	canonicalGuardDir, err := filepath.EvalSymlinks(filepath.Dir(guard))
	if err != nil {
		return nil, fmt.Errorf("resolve canonical Marketplace mutation guard directory: %w", err)
	}
	guard = filepath.Join(canonicalGuardDir, filepath.Base(guard))
	random := make([]byte, 24)
	if _, err := rand.Read(random); err != nil {
		return nil, err
	}
	token := hex.EncodeToString(random)
	payload, _ := json.Marshal(mutationLockRecord{Schema: MutationLockSchema, Token: token, PID: os.Getpid()})
	deadline := time.NewTimer(30 * time.Second)
	defer deadline.Stop()
	for {
		initPath := fmt.Sprintf("%s.init.%s", guard, token)
		file, createErr := os.OpenFile(initPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if createErr != nil {
			return nil, fmt.Errorf("create Marketplace mutation guard temp file: %w", createErr)
		}
		if _, err := file.Write(payload); err != nil {
			file.Close()
			os.Remove(initPath)
			return nil, err
		}
		if err := file.Sync(); err != nil {
			file.Close()
			os.Remove(initPath)
			return nil, err
		}
		if err := file.Close(); err != nil {
			os.Remove(initPath)
			return nil, err
		}
		linkErr := os.Link(initPath, guard)
		_ = os.Remove(initPath)
		if linkErr == nil {
			return &MutationLease{token: MutationLockToken{Path: guard, Token: token}}, nil
		}
		if !errors.Is(linkErr, os.ErrExist) {
			return nil, fmt.Errorf("publish Marketplace mutation guard: %w", linkErr)
		}
		pid, stale := inspectMutationOwner(guard)
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, &MutationBusyError{PID: pid, Stale: stale, Cause: ctx.Err()}
		case <-deadline.C:
			timer.Stop()
			return nil, &MutationBusyError{PID: pid, Stale: stale}
		case <-timer.C:
		}
	}
}

func inspectMutationOwner(path string) (int, bool) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, true
	}
	var current mutationLockRecord
	if json.Unmarshal(data, &current) != nil || current.Schema != MutationLockSchema || current.Token == "" || current.PID <= 0 {
		return 0, true
	}
	return current.PID, false
}

func (lease *MutationLease) Release() error {
	if lease == nil || lease.token.Path == "" {
		return nil
	}
	data, err := os.ReadFile(lease.token.Path)
	if err != nil {
		return err
	}
	var current mutationLockRecord
	if err := json.Unmarshal(data, &current); err != nil {
		return fmt.Errorf("decode Marketplace mutation guard before release: %w", err)
	}
	if current.Schema != MutationLockSchema || current.Token != lease.token.Token {
		return fmt.Errorf("Marketplace mutation guard ownership changed before release")
	}
	return os.Remove(lease.token.Path)
}

// GuardPath returns the shared install-root lock location for a platform path.
func GuardPath(platformRoot string) (string, error) {
	layout, err := versionroot.ForPlatformPath(platformRoot)
	if err != nil {
		return "", err
	}
	return filepath.Join(layout.Root, "state", "marketplace.lock.guard"), nil
}
