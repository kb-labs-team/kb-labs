package pty

import (
	"context"
	"errors"
	"io"
	"os"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPipeSessionExpectAndRedaction(t *testing.T) {
	outR, outW := io.Pipe()
	inR, inW := io.Pipe()
	secret := "super-secret-pty-token-999"

	sess := NewPipeSession(outR, inW, Options{
		Env: map[string]string{"API_TOKEN": secret},
	})
	defer func() { _ = sess.Close() }()

	// Feed interactive output asynchronously and capture echoed input.
	inputDone := make(chan string, 1)
	go func() {
		defer close(inputDone)
		buf := make([]byte, 64)
		n, _ := inR.Read(buf)
		inputDone <- string(buf[:n])
		_, _ = io.WriteString(outW, "received token="+secret+"\nDONE-42\n")
		_ = outW.Close()
	}()

	_, _ = io.WriteString(outW, "Enter name: ")

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	got, err := sess.Expect(ctx, "Enter name: ")
	if err != nil || got != "Enter name: " {
		t.Fatalf("Expect literal: got %q err=%v", got, err)
	}

	if err := sess.SendLine("alice"); err != nil {
		t.Fatalf("SendLine: %v", err)
	}
	if line := <-inputDone; line != "alice\n" {
		t.Fatalf("child received %q, want %q", line, "alice\n")
	}

	match, err := sess.Expect(ctx, regexp.MustCompile(`DONE-\d+`))
	if err != nil || match != "DONE-42" {
		t.Fatalf("Expect regexp: got %q err=%v", match, err)
	}

	transcript := sess.Transcript()
	if strings.Contains(transcript, secret) {
		t.Errorf("Transcript leaked secret: %q", transcript)
	}
	if !strings.Contains(transcript, "[REDACTED]") {
		t.Errorf("Transcript missing [REDACTED]: %q", transcript)
	}

	if err := sess.AssertNoSecret(secret); err == nil {
		t.Fatalf("AssertNoSecret must fail when raw output contained secret")
	} else if strings.Contains(err.Error(), secret) {
		t.Errorf("AssertNoSecret error leaked secret value: %v", err)
	}
	if err := sess.AssertNoSecret("never-printed-secret-value"); err != nil {
		t.Errorf("AssertNoSecret unexpected failure: %v", err)
	}
}

func TestPipeSessionExpectTimeoutRedactsTail(t *testing.T) {
	outR, outW := io.Pipe()
	_, inW := io.Pipe()
	secret := "timeout-tail-secret-123456"

	sess := NewPipeSession(outR, inW, Options{
		ExtraSecrets: []string{secret},
	})
	defer func() {
		_ = outW.Close()
		_ = sess.Close()
	}()

	go func() {
		_, _ = io.WriteString(outW, "waiting with "+secret)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()

	_, err := sess.Expect(ctx, "NEVER-ARRIVES")
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Errorf("timeout error leaked secret: %v", err)
	}
}

func TestRealPTYInteractiveSession(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skipf("real PTY unsupported on %s", runtime.GOOS)
	}
	// Probe /dev/ptmx first so sandbox EPERM/ENOENT skips cleanly with exact reason.
	f, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			t.Skipf("sandbox blocks opening /dev/ptmx: %v", err)
		}
		t.Fatalf("probe /dev/ptmx: %v", err)
	}
	_ = f.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	secret := "pty-real-secret-token-7777"
	sess, err := Start(ctx, "/bin/sh", []string{"-c", "printf 'PROMPT> '; read line; printf 'ECHO:%s TOKEN=%s\\n' \"$line\" '" + secret + "'"}, Options{
		ExtraSecrets: []string{secret},
	})
	if err != nil {
		if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, syscall.ENOENT) {
			t.Skipf("sandbox blocks real PTY setup: %v", err)
		}
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = sess.Close() }()

	if _, err := sess.ExpectString(ctx, "PROMPT> "); err != nil {
		t.Fatalf("Expect PROMPT: %v", err)
	}
	if err := sess.SendLine("hello-pty"); err != nil {
		t.Fatalf("SendLine: %v", err)
	}
	if _, err := sess.ExpectString(ctx, "ECHO:hello-pty"); err != nil {
		t.Fatalf("Expect ECHO: %v", err)
	}
	if err := sess.Wait(); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if strings.Contains(sess.Transcript(), secret) {
		t.Errorf("real PTY Transcript leaked secret: %s", sess.Transcript())
	}
}

func TestRealPTYClitestActionsAndArtifacts(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skipf("real PTY unsupported on %s", runtime.GOOS)
	}
	f, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		if errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) || errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			t.Skipf("sandbox blocks opening /dev/ptmx: %v", err)
		}
		t.Fatalf("probe /dev/ptmx: %v", err)
	}
	_ = f.Close()

	t.Run("wait-for, type-secret, snapshot, cast, exit result, and tty restoration", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		artifactDir := t.TempDir()
		secret := "adapter-secret-value-8844"
		script := "printf 'SECRET> '; stty -echo; read s; stty echo; printf '\\nLEN=%s\\n' \"${#s}\""
		sess, err := Start(ctx, "/bin/sh", []string{"-c", script}, Options{
			ArtifactDir: artifactDir,
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer func() { _ = sess.Close() }()

		if err := sess.WaitFor(ctx, "SECRET>"); err != nil {
			t.Fatalf("WaitFor SECRET>: %v", err)
		}
		if err := sess.TypeSecret(ctx, []byte(secret)); err != nil {
			t.Fatalf("TypeSecret: %v", err)
		}
		if err := sess.Press("Enter"); err != nil {
			t.Fatalf("Press Enter: %v", err)
		}
		if err := sess.WaitFor(ctx, "LEN=25"); err != nil {
			t.Fatalf("WaitFor LEN=25: %v\nscreen=%s", err, sess.Screen())
		}
		snapPath, err := sess.Snapshot("after-secret")
		if err != nil || snapPath == "" {
			t.Fatalf("Snapshot: path=%q err=%v", snapPath, err)
		}
		res, err := sess.WaitContext(ctx)
		if err != nil {
			t.Fatalf("WaitContext: %v", err)
		}
		if res.ExitCode != 0 || res.Signal != "" || !res.TTYRestored {
			t.Fatalf("unexpected ExitResult: %+v", res)
		}
		if err := sess.AssertNoSecret(secret); err != nil {
			t.Fatalf("AssertNoSecret: %v", err)
		}
		castPath := sess.CastPath()
		if err := sess.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}
		for _, p := range []string{snapPath, castPath} {
			data, readErr := os.ReadFile(p)
			if readErr != nil {
				t.Fatalf("read artifact %s: %v", p, readErr)
			}
			if strings.Contains(string(data), secret) {
				t.Fatalf("artifact %s leaked raw secret", p)
			}
		}
	})

	t.Run("press CtrlC sends 0x03 and restores tty", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		script := "trap 'printf \"CAUGHT_INT\\n\"; exit 130' INT; printf 'WAITING\\n'; while true; do sleep 1; done"
		sess, err := Start(ctx, "/bin/sh", []string{"-c", script}, Options{})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer func() { _ = sess.Close() }()

		if err := sess.WaitFor(ctx, "WAITING"); err != nil {
			t.Fatalf("WaitFor WAITING: %v", err)
		}
		if err := sess.Press("CtrlC"); err != nil {
			t.Fatalf("Press CtrlC: %v", err)
		}
		if err := sess.WaitFor(ctx, "CAUGHT_INT"); err != nil {
			t.Fatalf("WaitFor CAUGHT_INT: %v\nscreen=%s", err, sess.Screen())
		}
		res, err := sess.WaitContext(ctx)
		if err != nil {
			t.Fatalf("WaitContext: %v", err)
		}
		if res.ExitCode != 130 {
			t.Fatalf("expected exit code 130 after CtrlC trap, got %+v", res)
		}
		if !res.TTYRestored {
			t.Fatalf("expected TTY restored after CtrlC exit, got %+v", res)
		}
	})

	t.Run("press rejects unknown key", func(t *testing.T) {
		outR, outW := io.Pipe()
		_, inW := io.Pipe()
		sess := NewPipeSession(outR, inW, Options{})
		defer func() {
			_ = outW.Close()
			_ = sess.Close()
		}()
		if err := sess.Press("CtrlZ"); !errors.Is(err, ErrInvalidKey) {
			t.Fatalf("expected ErrInvalidKey for CtrlZ, got %v", err)
		}
	})
}
