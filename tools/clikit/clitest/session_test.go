//go:build darwin || linux

package clitest

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestSessionInteractivePromptFreshOutputAndRedraw(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	artifactDir := t.TempDir()
	script := `printf 'Step 1\rStep 2> '; IFS= read -r ans; printf 'NEXT: %s\n' "$ans"`
	s, err := Start(ctx, Command{Path: "sh", Args: []string{"-c", script}}, Options{
		Rows:        24,
		Cols:        80,
		ArtifactDir: artifactDir,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "Step 2>"); err != nil {
		t.Fatalf("WaitFor prompt: %v", err)
	}
	if err := s.Snapshot("prompt-1"); err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if err := s.Type("hello"); err != nil {
		t.Fatal(err)
	}
	if err := s.Press(KeyEnter); err != nil {
		t.Fatal(err)
	}
	if err := s.WaitFor(ctx, "NEXT: hello"); err != nil {
		t.Fatalf("WaitFor reply: %v", err)
	}
	exit, err := s.Wait(ctx)
	if err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if exit.Code != 0 {
		t.Fatalf("exit = %+v, want 0", exit)
	}
	if err := s.TTYRestored(); err != nil {
		t.Fatalf("TTYRestored: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Idempotent close.
	if err := s.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err := os.Stat(filepath.Join(artifactDir, "session.cast")); err != nil {
		t.Fatalf("missing session.cast: %v", err)
	}
	snap, err := os.ReadFile(filepath.Join(artifactDir, "prompt-1.txt"))
	if err != nil {
		t.Fatalf("missing snapshot: %v", err)
	}
	if !strings.Contains(string(snap), "Step 2>") {
		t.Fatalf("snapshot missing visible prompt: %q", string(snap))
	}
}

func TestSessionCtrlCInterruptsForegroundProcess(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	script := `trap 'echo CAUGHT_INT; exit 130' INT; echo READY; while true; do sleep 1; done`
	s, err := Start(ctx, Command{Path: "sh", Args: []string{"-c", script}}, Options{})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "READY"); err != nil {
		t.Fatalf("WaitFor READY: %v", err)
	}
	if err := s.Press(KeyCtrlC); err != nil {
		t.Fatalf("Press CtrlC: %v", err)
	}
	if err := s.WaitFor(ctx, "CAUGHT_INT"); err != nil {
		t.Fatalf("WaitFor CAUGHT_INT: %v", err)
	}
	exit, err := s.Wait(ctx)
	if err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if exit.Code != 130 {
		t.Fatalf("exit = %+v, want code 130", exit)
	}
}

func TestSessionTTYRestoredDetectsLeakedFlags(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	s, err := Start(ctx, Command{
		Path: "sh",
		Args: []string{"-c", "stty -echo -icanon -isig; echo DIRTY"},
	}, Options{})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "DIRTY"); err != nil {
		t.Fatalf("WaitFor DIRTY: %v", err)
	}
	if _, err := s.Wait(ctx); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	err = s.TTYRestored()
	if !errors.Is(err, ErrTTYNotRestored) {
		t.Fatalf("TTYRestored error = %v, want ErrTTYNotRestored", err)
	}
	msg := err.Error()
	for _, flag := range []string{"ECHO", "ICANON", "ISIG"} {
		if !strings.Contains(msg, flag) {
			t.Fatalf("TTYRestored error %q missing flag %s", msg, flag)
		}
	}
}

func TestSessionTypeSecretWaitsForEchoOffAndNeverPressesEnter(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	secret := "TOP-SECRET-VALUE-12345"
	artifactDir := t.TempDir()
	// Delay disabling echo to test polling, then read secret without echo,
	// verify trailing newline was NOT sent automatically by waiting for Enter.
	script := `printf 'Token: '; sleep 0.1; stty -echo; IFS= read -r tok; stty echo; printf '\nLEN=%d\n' "${#tok}"`
	s, err := Start(ctx, Command{
		Path: "sh",
		Args: []string{"-c", script},
	}, Options{ArtifactDir: artifactDir})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "Token:"); err != nil {
		t.Fatalf("WaitFor prompt: %v", err)
	}
	if err := s.TypeSecret(ctx, []byte(secret)); err != nil {
		t.Fatalf("TypeSecret: %v", err)
	}
	// Verify Enter was not pressed implicitly: process should still be waiting.
	shortCtx, shortCancel := context.WithTimeout(ctx, 120*time.Millisecond)
	defer shortCancel()
	if err := s.WaitFor(shortCtx, "LEN="); err == nil {
		t.Fatal("TypeSecret implicitly pressed Enter (saw LEN= before KeyEnter)")
	}
	if err := s.Press(KeyEnter); err != nil {
		t.Fatal(err)
	}
	if err := s.WaitFor(ctx, "LEN="+strconv.Itoa(len(secret))); err != nil {
		t.Fatalf("WaitFor LEN: %v", err)
	}
	exit, err := s.Wait(ctx)
	if err != nil || exit.Code != 0 {
		t.Fatalf("Wait: exit=%+v err=%v", exit, err)
	}
	if err := s.AssertNoSecret(); err != nil {
		t.Fatalf("AssertNoSecret failed unexpectedly: %v", err)
	}
	if err := s.TTYRestored(); err != nil {
		t.Fatalf("TTYRestored: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	cast, err := os.ReadFile(filepath.Join(artifactDir, "session.cast"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cast), secret) {
		t.Fatalf("session.cast leaked secret")
	}
}

func TestSessionTypeSecretFailsWithoutWritingWhenEchoStaysOn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	secret := "NEVER-WRITE-ME-9876"
	s, err := Start(ctx, Command{
		Path: "sh",
		Args: []string{"-c", "echo READY; IFS= read -r line; echo GOT=$line"},
	}, Options{})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "READY"); err != nil {
		t.Fatal(err)
	}
	echoCtx, echoCancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer echoCancel()
	err = s.TypeSecret(echoCtx, []byte(secret))
	if !errors.Is(err, ErrEchoStillEnabled) {
		t.Fatalf("TypeSecret error = %v, want ErrEchoStillEnabled", err)
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("error leaked secret value")
	}
	if err := s.AssertNoSecret(); err != nil {
		t.Fatalf("secret should never have been written: %v", err)
	}
}

func TestSessionAssertNoSecretCatchesSplitChunksAndRedactsArtifacts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	secret := "SPLIT-SECRET-ALPHA-BETA"
	artifactDir := t.TempDir()
	// Emit the secret split across three separate writes with delays.
	script := `printf 'p1=%s' 'SPLIT-SE'; sleep 0.05; printf '%s' 'CRET-ALP'; sleep 0.05; printf '%s\n' 'HA-BETA'`
	s, err := Start(ctx, Command{
		Path: "sh",
		Args: []string{"-c", script},
	}, Options{
		Secrets:     []string{secret},
		ArtifactDir: artifactDir,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.WaitFor(ctx, "p1="); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Wait(ctx); err != nil {
		t.Fatal(err)
	}
	err = s.AssertNoSecret()
	if !errors.Is(err, ErrSecretLeaked) {
		t.Fatalf("AssertNoSecret = %v, want ErrSecretLeaked", err)
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("AssertNoSecret error leaked raw secret: %v", err)
	}
	if strings.Contains(s.Screen(), secret) {
		t.Fatalf("Screen() exposed raw secret: %q", s.Screen())
	}
	if err := s.Snapshot("leaked"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	snap, err := os.ReadFile(filepath.Join(artifactDir, "leaked.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(snap), secret) {
		t.Fatalf("snapshot leaked raw secret: %q", string(snap))
	}
	cast, err := os.ReadFile(filepath.Join(artifactDir, "session.cast"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(cast), secret) || strings.Contains(string(cast), "SPLIT-SE") {
		t.Fatalf("session.cast leaked split secret: %s", string(cast))
	}
}

func TestSessionCloseKillsHangingGrandchildWithoutDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	s, err := Start(ctx, Command{
		Path: "sh",
		Args: []string{"-c", "sleep 60 & echo GC=$!; wait"},
	}, Options{})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := s.WaitFor(ctx, "GC="); err != nil {
		_ = s.Close()
		t.Fatalf("WaitFor GC: %v", err)
	}
	gcPID := 0
	for _, field := range strings.Fields(s.Screen()) {
		if strings.HasPrefix(field, "GC=") {
			gcPID, _ = strconv.Atoi(strings.TrimPrefix(field, "GC="))
		}
	}
	if gcPID <= 0 {
		_ = s.Close()
		t.Fatalf("failed to parse grandchild PID from %q", s.Screen())
	}
	t.Cleanup(func() { _ = syscall.Kill(gcPID, syscall.SIGKILL) })

	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(gcPID, 0); err != nil {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("grandchild PID %d survived session.Close()", gcPID)
}

func TestSessionInvalidKeyAndEmptyPattern(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := Start(ctx, Command{Path: "sh", Args: []string{"-c", "sleep 5"}}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.Press(Key("NotAKey")); !errors.Is(err, ErrInvalidKey) {
		t.Fatalf("Press invalid key = %v, want ErrInvalidKey", err)
	}
	if err := s.WaitFor(ctx, ""); err == nil {
		t.Fatal("WaitFor empty pattern succeeded, want error")
	}
}

func TestRunPipesBehaviorAndCancellation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	artifactDir := t.TempDir()
	secret := "PIPE-SECRET-XYZ"
	out, err := RunPipes(ctx, Command{
		Path: "sh",
		Args: []string{"-c", "cat; printf 'err:%s' '" + secret + "' >&2; exit 7"},
	}, []byte("stdin-data"), Options{
		Secrets:     []string{secret},
		ArtifactDir: artifactDir,
	})
	if err != nil {
		t.Fatalf("RunPipes returned error for nonzero exit: %v", err)
	}
	if out.Exit.Code != 7 {
		t.Fatalf("exit code = %d, want 7", out.Exit.Code)
	}
	if out.Stdout != "stdin-data" {
		t.Fatalf("stdout = %q, want %q", out.Stdout, "stdin-data")
	}
	if !strings.Contains(out.Stderr, "err:") {
		t.Fatalf("stderr = %q, want err: prefix", out.Stderr)
	}
	stderrArtifact, err := os.ReadFile(filepath.Join(artifactDir, "stderr.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stderrArtifact), secret) {
		t.Fatalf("stderr artifact leaked secret: %q", string(stderrArtifact))
	}

	cancelCtx, cancelNow := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancelNow()
	_, err = RunPipes(cancelCtx, Command{Path: "sh", Args: []string{"-c", "sleep 30"}}, nil, Options{})
	if err == nil {
		t.Fatal("expected cancellation error from RunPipes")
	}
}
