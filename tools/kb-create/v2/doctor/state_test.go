//go:build darwin || linux

package doctor

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/kb-labs/clikit/diag"
	"github.com/kb-labs/clikit/operationlock"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
)

func deadPID(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("sh", "-c", "exit 0")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	return cmd.Process.Pid
}

func startLiveHelper(t *testing.T) *exec.Cmd {
	t.Helper()
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})
	return cmd
}

func writeHostPIDJSON(t *testing.T, state host.State, record map[string]any) {
	t.Helper()
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.HostPID(), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

// case: S-392.5
func TestInspectAndCleanDeadHostPIDLeavesReadOnlyIntact(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	dead := deadPID(t)
	writeHostPIDJSON(t, state, map[string]any{
		"pid":             dead,
		"installationId":  "inst-1",
		"processIdentity": "dead-token",
	})

	chk, found := InspectHostPID(root, state)
	if !found || chk.OK || chk.Code != contracts.CodeHostProcessIdentityStale || chk.Hint == "" {
		t.Fatalf("InspectHostPID dead = (%+v, %t), want stale diagnostic with hint", chk, found)
	}
	if _, err := os.Stat(state.HostPID()); err != nil {
		t.Fatalf("read-only InspectHostPID removed host.pid: %v", err)
	}
	findings := InspectStaleStateFindings(root, state)
	if len(findings) != 1 || findings[0].Action != ActionClearStaleHostPID || !findings[0].SafeFix {
		t.Fatalf("findings = %+v, want single safe clear-stale-host-pid finding", findings)
	}

	report, err := CleanStaleState(state)
	if err != nil {
		t.Fatalf("CleanStaleState: %v", err)
	}
	if !report.RemovedHostPID || report.RemovedDeadPID != dead {
		t.Fatalf("report = %+v, want dead PID %d removed", report, dead)
	}
	if _, err := os.Stat(state.HostPID()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("host.pid still exists after CleanStaleState: %v", err)
	}
}

// case: S-392.5
func TestCleanCorruptHostPIDRemovesInvalidRecord(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.HostPID(), []byte("{truncated"), 0o600); err != nil {
		t.Fatal(err)
	}

	chk, found := InspectHostPID(root, state)
	if !found || chk.OK || chk.Code != contracts.CodeHostProcessIdentityStale || !strings.Contains(chk.Detail, "corrupt") {
		t.Fatalf("InspectHostPID corrupt = (%+v, %t)", chk, found)
	}
	report, err := CleanStaleState(state)
	if err != nil || !report.RemovedHostPID {
		t.Fatalf("CleanStaleState corrupt = (%+v, %v)", report, err)
	}
	if _, err := os.Stat(state.HostPID()); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("corrupt host.pid still exists: %v", err)
	}
}

// case: S-392.5
func TestCleanStaleStatePreservesLiveReusedPID(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	helper := startLiveHelper(t)
	writeHostPIDJSON(t, state, map[string]any{
		"pid":             helper.Process.Pid,
		"installationId":  "inst-1",
		"processIdentity": "unrelated-token",
		"healthUrl":       "http://127.0.0.1:4000/health",
	})

	chk, found := InspectHostPID(root, state)
	if !found || chk.OK || chk.Code != contracts.CodeHostProcessIdentityStale || chk.Hint == "" {
		t.Fatalf("InspectHostPID reused live PID = (%+v, %t)", chk, found)
	}
	if findings := InspectStaleStateFindings(root, state); len(findings) != 0 {
		t.Fatalf("live reused PID must not be marked safe to auto-remove: %+v", findings)
	}
	report, err := CleanStaleState(state)
	if err != nil {
		t.Fatalf("CleanStaleState: %v", err)
	}
	if report.RemovedHostPID || report.PreservedLiveHostPID != helper.Process.Pid {
		t.Fatalf("report = %+v, want live PID %d preserved", report, helper.Process.Pid)
	}
	if _, err := os.Stat(state.HostPID()); err != nil {
		t.Fatalf("live reused host.pid was removed: %v", err)
	}
	if !host.ProcessAlive(helper.Process.Pid) {
		t.Fatalf("live reused PID %d was killed!", helper.Process.Pid)
	}
}

// case: S-392.5
func TestUnlockedStaleOperationLockClearedKeepingInode(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	dead := deadPID(t)
	if err := os.WriteFile(state.OperationLock(), []byte(fmt.Sprintf("%d update\n", dead)), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeInfo, err := os.Stat(state.OperationLock())
	if err != nil {
		t.Fatal(err)
	}

	chk, found := InspectOperationLock(root, state)
	if !found || !chk.OK || chk.Code != contracts.CodeOperationInProgress || chk.Hint == "" {
		t.Fatalf("InspectOperationLock stale unlocked = (%+v, %t)", chk, found)
	}
	findings := InspectStaleStateFindings(root, state)
	if len(findings) != 1 || findings[0].Severity != SeverityWarning || findings[0].Action != ActionClearStaleLock || !findings[0].SafeFix {
		t.Fatalf("findings = %+v, want warning safe clear-stale-lock", findings)
	}

	report, err := CleanStaleState(state)
	if err != nil || !report.ClearedOperationLock {
		t.Fatalf("CleanStaleState stale lock = (%+v, %v)", report, err)
	}
	afterInfo, err := os.Stat(state.OperationLock())
	if err != nil {
		t.Fatalf("operation.lock inode must remain after clearing metadata: %v", err)
	}
	if !os.SameFile(beforeInfo, afterInfo) {
		t.Fatalf("operation.lock inode changed during stale cleanup")
	}
	if afterInfo.Size() != 0 {
		t.Fatalf("operation.lock metadata was not truncated: size=%d", afterInfo.Size())
	}
}

// case: S-392.5
func TestActiveOperationLockIsReportedAndNeverCleared(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	lease, err := operationlock.Acquire(state.OperationLock(), "update")
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()

	dead := deadPID(t)
	writeHostPIDJSON(t, state, map[string]any{"pid": dead, "installationId": "inst-1"})

	chk, found := InspectOperationLock(root, state)
	if !found || chk.OK || chk.Code != contracts.CodeOperationInProgress || chk.Hint == "" {
		t.Fatalf("InspectOperationLock active = (%+v, %t)", chk, found)
	}
	report, err := CleanStaleState(state)
	var typed *diag.Diag
	if !errors.As(err, &typed) || typed.Code != contracts.CodeOperationInProgress {
		t.Fatalf("CleanStaleState active lock = (%+v, %v), want %s", report, err, contracts.CodeOperationInProgress)
	}
	if report.ClearedOperationLock || report.RemovedHostPID {
		t.Fatalf("CleanStaleState mutated state while operation lock was held: %+v", report)
	}
	if _, err := os.Stat(state.HostPID()); err != nil {
		t.Fatalf("host.pid was removed while operation lock was held: %v", err)
	}
}

// case: S-392.5
func TestSymlinkOperationLockIsRejectedWithoutMutation(t *testing.T) {
	root, state := installation(t, "/bin/sh")
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, state.OperationLock()); err != nil {
		t.Fatal(err)
	}

	chk, found := InspectOperationLock(root, state)
	if !found || chk.OK || chk.Code != contracts.CodeHostStateDirUnwritable {
		t.Fatalf("InspectOperationLock symlink = (%+v, %t)", chk, found)
	}
	if _, err := CleanStaleState(state); err == nil {
		t.Fatal("CleanStaleState accepted a symlink operation.lock")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "keep" {
		t.Fatalf("symlink target mutated: %q, %v", data, err)
	}
}

// case: S-392.5
func TestUnlockedOperationLockWithCorruptMetadataIsCleared(t *testing.T) {
	_, state := installation(t, "/bin/sh")
	if err := os.MkdirAll(state.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.OperationLock(), []byte("corrupt-garbage\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Ensure no stale fd holds lock by verifying non-blocking flock succeeds.
	f, err := os.Open(state.OperationLock())
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		t.Fatalf("expected unlocked fixture: %v", err)
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	_ = f.Close()

	report, err := CleanStaleState(state)
	if err != nil || !report.ClearedOperationLock {
		t.Fatalf("CleanStaleState corrupt lock = (%+v, %v)", report, err)
	}
	data, err := os.ReadFile(state.OperationLock())
	if err != nil || len(data) != 0 {
		t.Fatalf("operation.lock not cleared: %q, %v", data, err)
	}
}
