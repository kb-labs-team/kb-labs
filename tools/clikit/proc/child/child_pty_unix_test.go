//go:build darwin || linux

package child

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestStartManagedPTYValidationErrors(t *testing.T) {
	master, slave := openTestPTY(t)
	defer func() {
		_ = slave.Close()
		_ = master.Close()
	}()
	obs := fixedGroupObserver{root: ProcessIdentity{StartedAt: time.Now()}}
	if _, err := StartManagedPTY(nil, slave, obs); err == nil {
		t.Fatal("expected error for nil command")
	}
	if _, err := StartManagedPTY(exec.Command("true"), nil, obs); err == nil {
		t.Fatal("expected error for nil slave")
	}
	if _, err := StartManagedPTY(exec.Command("true"), slave, nil); err == nil {
		t.Fatal("expected error for nil observer")
	}
}

func TestStartManagedPTYAttachesControllingTerminalAndSession(t *testing.T) {
	master, slave := openTestPTY(t)
	defer func() { _ = master.Close() }()

	// Opening /dev/tty succeeds only when the process has a controlling terminal.
	// Wait for input before exiting so the parent can verify Getsid/Getpgid deterministically.
	cmd := exec.Command("sh", "-c", "test -t 0 && test -c /dev/tty && (echo ok > /dev/tty) && echo SID=$$ && IFS= read -r _")
	obs := fixedGroupObserver{root: ProcessIdentity{StartedAt: time.Now()}}
	started, err := StartManagedPTY(cmd, slave, obs)
	if err != nil {
		_ = slave.Close()
		t.Fatalf("StartManagedPTY: %v", err)
	}
	_ = slave.Close()

	// Wait until the child emits SID= before checking its session and group IDs.
	var buf bytes.Buffer
	tmp := make([]byte, 256)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !strings.Contains(buf.String(), "SID=") {
		n, readErr := master.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
		}
		if readErr != nil {
			break
		}
	}
	sid, sidErr := unix.Getsid(cmd.Process.Pid)
	pgid, pgidErr := unix.Getpgid(cmd.Process.Pid)
	_, _ = master.Write([]byte("\n"))

	rest, _ := io.ReadAll(master)
	buf.Write(rest)
	if err := waitStartedBounded(t, started, context.Background()); err != nil {
		t.Fatalf("Wait: %v; output=%q", err, buf.String())
	}
	if sidErr != nil || sid != cmd.Process.Pid {
		t.Fatalf("Getsid(%d) = %d, err=%v; want %d", cmd.Process.Pid, sid, sidErr, cmd.Process.Pid)
	}
	if pgidErr != nil || pgid != cmd.Process.Pid {
		t.Fatalf("Getpgid(%d) = %d, err=%v; want %d", cmd.Process.Pid, pgid, pgidErr, cmd.Process.Pid)
	}
	text := buf.String()
	wantPID := strconv.Itoa(cmd.Process.Pid)
	if !strings.Contains(text, "ok") || !strings.Contains(text, "SID="+wantPID) {
		t.Fatalf("unexpected PTY output: %q (want ok and SID=%s)", text, wantPID)
	}
}

func TestStartManagedPTYCancelKillsGrandchildAndEnforcesSingleWait(t *testing.T) {
	master, slave := openTestPTY(t)
	defer func() { _ = master.Close() }()

	cmd := exec.Command("sh", "-c", "sleep 60 & echo GC=$!; wait")
	obs := fixedGroupObserver{root: ProcessIdentity{StartedAt: time.Now()}}
	started, err := StartManagedPTY(cmd, slave, obs)
	if err != nil {
		_ = slave.Close()
		t.Fatalf("StartManagedPTY: %v", err)
	}
	_ = slave.Close()

	// Read grandchild PID from master.
	var buf bytes.Buffer
	tmp := make([]byte, 256)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && !strings.Contains(buf.String(), "\n") {
		n, err := master.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
		}
		if err != nil {
			break
		}
	}
	gcPID := 0
	for _, line := range strings.Fields(buf.String()) {
		if strings.HasPrefix(line, "GC=") {
			gcPID, _ = strconv.Atoi(strings.TrimPrefix(line, "GC="))
		}
	}
	if gcPID <= 0 {
		t.Fatalf("failed to parse grandchild PID from %q", buf.String())
	}
	t.Cleanup(func() { _ = KillTree(gcPID) })

	ctx, cancel := context.WithCancel(context.Background())
	waitDone := waitInBackground(started, ctx)
	cancel()

	select {
	case err := <-waitDone:
		if err == nil {
			t.Fatal("expected cancellation error from Wait")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StartManagedPTY Wait did not return promptly after cancellation")
	}

	if err := started.Wait(context.Background()); !errors.Is(err, ErrWaitCalled) {
		t.Fatalf("second Wait error = %v, want ErrWaitCalled", err)
	}
	waitGone(t, gcPID)
}
