package clitest

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

func resolveCommandPath(cmd Command) (string, error) {
	if strings.TrimSpace(cmd.Path) == "" {
		return "", errors.New("clitest: command path is required")
	}
	if strings.ContainsRune(cmd.Path, filepath.Separator) {
		return cmd.Path, nil
	}
	if cmd.Env != nil {
		return lookPathIn(cmd.Path, cmd.Env["PATH"])
	}
	return exec.LookPath(cmd.Path)
}

func lookPathIn(file, pathEnv string) (string, error) {
	if pathEnv == "" {
		return "", &exec.Error{Name: file, Err: exec.ErrNotFound}
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			dir = "."
		}
		candidate := filepath.Join(dir, file)
		if isExecutableFile(candidate) {
			return candidate, nil
		}
	}
	return "", &exec.Error{Name: file, Err: exec.ErrNotFound}
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	return info.Mode()&0o111 != 0
}

func envSlice(env map[string]string) []string {
	if env == nil {
		return nil
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, len(keys))
	for i, k := range keys {
		out[i] = k + "=" + env[k]
	}
	return out
}

func extractExit(err error) (Exit, error) {
	if err == nil {
		return Exit{Code: 0}, nil
	}
	var exit exitStatus
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		exit.code = exitErr.ExitCode()
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			exit.signal = status.Signal().String()
			if exit.code < 0 {
				exit.code = 128 + int(status.Signal())
			}
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return Exit{Code: exit.code, Signal: exit.signal}, err
		}
		return Exit{Code: exit.code, Signal: exit.signal}, nil
	}
	return Exit{}, err
}

type exitStatus struct {
	code   int
	signal string
}

func diffTermState(initial, final termState) []string {
	var diff []string
	if initial.echo != final.echo {
		diff = append(diff, fmt.Sprintf("ECHO(%t->%t)", initial.echo, final.echo))
	}
	if initial.icanon != final.icanon {
		diff = append(diff, fmt.Sprintf("ICANON(%t->%t)", initial.icanon, final.icanon))
	}
	if initial.isig != final.isig {
		diff = append(diff, fmt.Sprintf("ISIG(%t->%t)", initial.isig, final.isig))
	}
	return diff
}
