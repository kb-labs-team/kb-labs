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
