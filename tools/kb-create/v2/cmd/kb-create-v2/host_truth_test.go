//go:build !windows

package v2cli

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
	"github.com/kb-labs/create/v2/receipt"
	"github.com/kb-labs/create/v2/supervisor"
	"github.com/kb-labs/create/v2/versionroot"
)

// These tests run the real launcher as the supervisor and a real child process
// as the host, and kill the child the way ENOSPC or the OOM killer would.

func (i installation) hostPID(t *testing.T) int {
	t.Helper()
	status, _, raw := i.run("status", "--json")
	hostStatus, _ := status["host"].(map[string]any)
	pid, _ := hostStatus["pid"].(float64)
	if pid == 0 {
		t.Fatalf("no host pid in status: %s", raw)
	}
	return int(pid)
}

func (i installation) waitNewRunningHost(t *testing.T, previous int) int {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		status, _, _ := i.run("status", "--json")
		if hostStatus, _ := status["host"].(map[string]any); hostStatus != nil {
			if pid, _ := hostStatus["pid"].(float64); int(pid) != previous && int(pid) != 0 && hostStatus["state"] == "running" {
				return int(pid)
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("the supervisor did not replace killed host %d with a running one", previous)
	return 0
}

// waitHostState waits for the want state with the restart budget spent: between
// a death and the supervisor recording it, the last record is still the old one.
func (i installation) waitHostState(t *testing.T, want string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	var last string
	for time.Now().Before(deadline) {
		status, _, raw := i.run("status", "--json")
		last = raw
		if exit, _ := status["hostExit"].(map[string]any); status["hostState"] == want && exit["exhausted"] == true {
			return status
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("status never reported hostState %q: %s", want, last)
	return nil
}

// case: S-296.1
func TestSupervisorRestartsAHostChildThatDiedUnexpectedly(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %s", raw)
	}
	first := inst.hostPID(t)
	if err := syscall.Kill(first, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	second := inst.waitNewRunningHost(t, first)
	doctor, _, raw := inst.run("doctor", "--json")
	if doctor["platform"].(map[string]any)["ok"] != true {
		t.Fatalf("doctor disagrees with status after the restart (pid %d): %s", second, raw)
	}
}

// case: S-296.6
func TestSupervisorRecoversRetainedRunningVersionAfterOperationFinishes(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %d %s", code, raw)
	}
	first := inst.hostPID(t)
	runner, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	if _, code, raw := inst.update(t, updatePlan(t, inst.root, inst.port), &recordingInstaller{}); code != 0 {
		t.Fatalf("update: %d %s", code, raw)
	}
	release, err := runner.State.AcquireOperation("test-installation-operation")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err := syscall.Kill(first, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		status, _, raw := inst.run("status", "--json")
		if _, ok := status["hostExit"].(map[string]any); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("supervisor did not report the dead child: %s", raw)
		}
		time.Sleep(50 * time.Millisecond)
	}
	// The recovery delay is one second. Hold the lease across that attempt.
	time.Sleep(1500 * time.Millisecond)
	if status, _, raw := inst.run("status", "--json"); status["running"] != false {
		t.Fatalf("recovery started while another launcher operation was holding the lease: %s", raw)
	}
	release()
	inst.waitNewRunningHost(t, first)
	status, code, raw := inst.run("status", "--json")
	if code != 0 || status["runningVersion"] != "1.0.0" || status["installedVersion"] != "2.0.0" || status["pendingRestart"] == nil {
		t.Fatalf("automatic recovery did not preserve the pending update: %d %s", code, raw)
	}
	if _, err := os.Stat(runner.TreeRoot); err != nil {
		t.Fatalf("automatic recovery lost the original running tree: %v", err)
	}
}

// case: S-296.7
func TestHostStopRefusesLinkedOperationLockAndAcceptsIncompleteMetadata(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %d %s", code, raw)
	}
	pid := inst.hostPID(t)
	runner, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	lockPath := runner.State.OperationLock()
	original := []byte("foreign file contents\n")
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, original, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(lockPath); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if info, err := os.Lstat(lockPath); err == nil && info.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(lockPath)
		}
	})
	if err := os.Symlink(outside, lockPath); err != nil {
		t.Fatal(err)
	}
	if _, code, raw := inst.run("stop", "--json"); code != 1 || errorCodeFromOutput(raw) != contracts.CodeHostStateDirUnwritable {
		t.Errorf("stop with linked lock: %d %s", code, raw)
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != string(original) {
		t.Errorf("stop altered unrelated file: %q, %v", got, err)
	}
	if !host.ProcessAlive(pid) {
		t.Error("stop signalled the host without acquiring its operation lock")
	}
	if err := os.Remove(lockPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code, raw := inst.run("stop", "--json"); code != 0 || !waitHostExit(pid, 5*time.Second) {
		t.Fatalf("stop with incomplete metadata: %d %s", code, raw)
	}
}

// case: S-024.11
func TestFailedRollbackResumesTheLastSupervisedVersionAfterItsChildExits(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %d %s", code, raw)
	}
	first, code, raw := inst.update(t, updatePlan(t, inst.root, inst.port), &recordingInstaller{})
	if code != 0 {
		t.Fatalf("update: %d %s", code, raw)
	}
	runner, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	release, err := runner.State.AcquireOperation("prepare-rollback-fixture")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err := syscall.Kill(inst.hostPID(t), syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		status, _, raw := inst.run("status", "--json")
		if status["hostState"] == "host-exited" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("supervisor did not report the dead child: %s", raw)
		}
		time.Sleep(25 * time.Millisecond)
	}
	installer := &blockedRollbackInstaller{entered: make(chan struct{}), release: make(chan struct{})}
	close(installer.release)
	layout, err := versionroot.ForPlatformPath(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	outgoing, err := receipt.Read(layout.PlatformRoot())
	if err != nil {
		t.Fatal(err)
	}
	snapshot := first["snapshot"].(map[string]any)["id"].(string)
	_, failure := runVersionRollback(context.Background(), rollbackCommandInput{
		PlatformRoot: inst.root, Executable: inst.launcher, Snapshot: snapshot, Yes: true, Artifacts: installer,
	}, layout, runner.State, outgoing, snapshot)
	release()
	if failure == nil || failure.Code != contracts.CodeUpdateApplyFailed {
		t.Fatalf("rollback failure = %#v", failure)
	}
	select {
	case <-installer.entered:
	default:
		t.Fatal("rollback returned before invoking the failing artifact restore")
	}
	status, code, raw := inst.run("status", "--json")
	if code != 0 || status["runningVersion"] != "1.0.0" || status["installedVersion"] != "2.0.0" || status["pendingRestart"] == nil {
		t.Fatalf("failed rollback did not resume the last supervised version: %d %s", code, raw)
	}
}

// case: S-296.8
func TestPinnedRunnerValidatesTheRetainedTreeWithoutCurrent(t *testing.T) {
	inst := newInstallation(t)
	runner, err := host.NewRunner(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	layout, err := versionroot.ForPlatformPath(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(layout.PlatformRoot()); err != nil {
		t.Fatal(err)
	}
	if _, err := host.NewVersionRunner(inst.root, runner.TreeRoot, runner.Identity.ReceiptID); err != nil {
		t.Fatalf("the valid retained tree depends on current: %v", err)
	}
	link := filepath.Join(runner.TreeRoot, "foreign-link")
	if err := os.Symlink(t.TempDir(), link); err != nil {
		t.Fatal(err)
	}
	if _, err := host.NewVersionRunner(inst.root, runner.TreeRoot, runner.Identity.ReceiptID); err == nil ||
		!strings.Contains(err.Error(), "escapes the install root") {
		t.Fatalf("the pinned runner accepted the external link: %v", err)
	}
}

// case: S-296.2, S-296.3, S-296.4
func TestExhaustedRestartBudgetIsOneTruthAcrossStatusDoctorStartAndStop(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %s", raw)
	}
	pid := inst.hostPID(t)
	// Three restarts are allowed; the fourth death exhausts the budget.
	for restart := 0; restart < 3; restart++ {
		if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
		pid = inst.waitNewRunningHost(t, pid)
	}
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}

	status := inst.waitHostState(t, "host-exited")
	startCommand := contracts.ShellCommand("kb-create", "start", "--platform-root", inst.root)
	exit, _ := status["hostExit"].(map[string]any)
	if status["running"] != false || exit == nil || exit["exhausted"] != true || exit["cause"] == "" || status["next"] != startCommand {
		t.Fatalf("status of a dead child under a live supervisor: %v", status)
	}
	doctor, _, raw := inst.run("doctor", "--json")
	var hostCheck map[string]any
	for _, item := range doctor["platform"].(map[string]any)["checks"].([]any) {
		if check, _ := item.(map[string]any); check["id"] == "host-process" {
			hostCheck = check
		}
	}
	if hostCheck == nil || hostCheck["ok"] == true || hostCheck["hint"] != fmt.Sprintf("Run `%s`.", startCommand) ||
		!containsText(hostCheck["detail"], exit["cause"]) {
		t.Fatalf("doctor disagrees with status: %s", raw)
	}

	recovered, code, raw := inst.run("start", "--json")
	if code != 0 || errorCodeFromOutput(raw) == contracts.CodeHostAlreadyRunning {
		t.Fatalf("start must recover the dead child, got %d %s", code, raw)
	}
	_ = recovered
	if state, _ := inst.hostState(t); state != "running" {
		t.Fatalf("host after start = %s", state)
	}
	if after, _, _ := inst.run("status", "--json"); after["hostState"] != "running" {
		t.Fatalf("status after recovery: %v", after)
	}

	// stop works from the dead-child state too.
	if err := syscall.Kill(inst.hostPID(t), syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	if _, code, raw := inst.run("stop", "--json"); code != 0 {
		t.Fatalf("stop: %s", raw)
	}
	if state, _ := inst.hostState(t); state != "stopped" {
		t.Fatalf("host after stop = %s", state)
	}
}

func containsText(haystack any, needle any) bool {
	text, _ := haystack.(string)
	part, _ := needle.(string)
	return part != "" && strings.Contains(text, part)
}

// Between a child's death and the supervisor recording it, status must not
// present the previous death as the cause. The supervisor is frozen so the
// window is held open deterministically.
// case: S-296.5
func TestStatusDoesNotShowAnEarlierDeathAsTheCurrentCause(t *testing.T) {
	inst := newInstallation(t)
	if _, code, raw := inst.run("start", "--json"); code != 0 {
		t.Fatalf("start: %s", raw)
	}
	first := inst.hostPID(t)
	if err := syscall.Kill(first, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	second := inst.waitNewRunningHost(t, first)

	state, err := host.StateForRoot(inst.root)
	if err != nil {
		t.Fatal(err)
	}
	record, ok := supervisor.ReadRecord(state)
	if !ok {
		t.Fatal("no supervisor record")
	}
	if err := syscall.Kill(record.PID, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	resumed := false
	resume := func() {
		if !resumed {
			resumed = true
			_ = syscall.Kill(record.PID, syscall.SIGCONT)
		}
	}
	defer resume()
	if err := syscall.Kill(second, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(15 * time.Second)
	var status map[string]any
	for time.Now().Before(deadline) {
		status, _, _ = inst.run("status", "--json")
		if status["hostState"] == "host-exited" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if status["hostState"] != "host-exited" {
		t.Fatalf("status never saw the dead child: %v", status)
	}
	if exit, present := status["hostExit"]; present && exit != nil {
		t.Fatalf("status shows the earlier death as the cause of this one: %v", exit)
	}
	resume()
	inst.waitNewRunningHost(t, second)
}
