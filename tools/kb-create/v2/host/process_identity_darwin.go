//go:build darwin

package host

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"github.com/kb-labs/create/v2/versionroot"
	"golang.org/x/sys/unix"
)

type darwinProcessSnapshot struct {
	pid          int
	startSec     int64
	startUsec    int32
	exePath      string
	identity     string
	platformRoot string
}

func ProcessIdentityForPID(pid int) (string, error) {
	if pid == os.Getpid() {
		return currentProcessIdentity()
	}
	data, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return "", fmt.Errorf("read process %d arguments and environment: %w", pid, err)
	}
	_, identity, _, err := processIdentityFromProcArgsWithExeAndRoot(data)
	return identity, err
}

func captureDarwinProcessSnapshot(pid int) (darwinProcessSnapshot, error) {
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil {
		return darwinProcessSnapshot{}, fmt.Errorf("read kinfo_proc for pid %d: %w", pid, err)
	}
	data, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return darwinProcessSnapshot{}, fmt.Errorf("read kern.procargs2 for pid %d: %w", pid, err)
	}
	exePath, identity, envRoot, err := processIdentityFromProcArgsWithExeAndRoot(data)
	if err != nil {
		return darwinProcessSnapshot{}, err
	}
	return darwinProcessSnapshot{
		pid:          pid,
		startSec:     info.Proc.P_starttime.Sec,
		startUsec:    info.Proc.P_starttime.Usec,
		exePath:      exePath,
		identity:     identity,
		platformRoot: envRoot,
	}, nil
}

// signalPIDWithIdentity double-checks (PID, start_time, exe path, identity token,
// platformRoot ownership) immediately before signaling so PID reuse fails closed.
func signalPIDWithIdentity(pid int, expected string, platformRoot string, sig syscall.Signal) error {
	if pid <= 0 || expected == "" {
		return HostIdentityUnverified(pid, platformRoot, "missing PID or process identity token")
	}
	return signalDarwinWithDoubleCheck(pid, expected, platformRoot, captureDarwinProcessSnapshot, func() error {
		err := syscall.Kill(pid, sig)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	})
}

func signalProcessGroupWithIdentity(pid int, expected string, platformRoot string, _ syscall.Signal, groupFn func() error) error {
	if pid <= 0 || expected == "" {
		return HostIdentityUnverified(pid, platformRoot, "missing PID or process identity token")
	}
	return signalDarwinWithDoubleCheck(pid, expected, platformRoot, captureDarwinProcessSnapshot, groupFn)
}

func darwinPlatformRootMatches(observed, expected string) bool {
	if expected == "" {
		return true
	}
	if observed == "" {
		return false
	}
	clean := func(p string) string {
		abs, err := filepath.Abs(p)
		if err != nil {
			abs = filepath.Clean(p)
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			return filepath.Clean(resolved)
		}
		return filepath.Clean(abs)
	}
	obsClean := clean(observed)
	expClean := clean(expected)
	if obsClean == expClean {
		return true
	}
	obsLayout, obsErr := versionroot.ForPlatformPath(obsClean)
	expLayout, expErr := versionroot.ForPlatformPath(expClean)
	if obsErr == nil && expErr == nil {
		return clean(obsLayout.InstallRoot()) == clean(expLayout.InstallRoot())
	}
	return false
}

func signalDarwinWithDoubleCheck(
	pid int,
	expected string,
	platformRoot string,
	capture func(int) (darwinProcessSnapshot, error),
	send func() error,
) error {
	first, err := capture(pid)
	if err != nil {
		return HostIdentityUnverified(pid, platformRoot, err.Error())
	}
	if first.exePath == "" || first.identity == "" || first.identity != expected {
		return HostIdentityUnverified(pid, platformRoot, "process identity snapshot did not match expected owner")
	}
	if !darwinPlatformRootMatches(first.platformRoot, platformRoot) {
		return HostIdentityUnverified(pid, platformRoot, "process platformRoot ownership did not match installation")
	}
	second, err := capture(pid)
	if err != nil {
		return HostIdentityUnverified(pid, platformRoot, err.Error())
	}
	if second != first {
		return HostIdentityUnverified(pid, platformRoot, "process identity changed during verification")
	}
	if err := send(); err != nil {
		return HostIdentityUnverified(pid, platformRoot, fmt.Sprintf("signal delivery failed: %v", err))
	}
	return nil
}

func processIdentityFromProcArgs(data []byte) (string, error) {
	_, identity, _, err := processIdentityFromProcArgsWithExeAndRoot(data)
	return identity, err
}

func processIdentityFromProcArgsWithExeAndRoot(data []byte) (string, string, string, error) {
	if len(data) < 4 {
		return "", "", "", errors.New("process argument record is truncated")
	}
	argc := int(binary.NativeEndian.Uint32(data[:4]))
	if argc < 0 {
		return "", "", "", errors.New("process argument count is invalid")
	}
	offset := 4
	exeEnd := skipProcString(data, offset)
	if exeEnd < 0 {
		return "", "", "", errors.New("process executable path is missing")
	}
	exePath := string(data[offset : exeEnd-1])
	offset = exeEnd
	for offset < len(data) && data[offset] == 0 {
		offset++
	}
	for range argc {
		offset = skipProcString(data, offset)
		if offset < 0 {
			return "", "", "", errors.New("process argument list is truncated")
		}
	}
	envBlock := data[offset:]
	identity, err := processIdentityFromEnvironment(envBlock)
	if err != nil {
		return exePath, "", "", err
	}
	envRoot := envValueFromBlock(envBlock, "KB_PLATFORM_ROOT")
	return exePath, identity, envRoot, nil
}

func envValueFromBlock(data []byte, key string) string {
	prefix := []byte(key + "=")
	for _, entry := range bytes.Split(data, []byte{0}) {
		if bytes.HasPrefix(entry, prefix) {
			return string(entry[len(prefix):])
		}
	}
	return ""
}

func skipProcString(data []byte, offset int) int {
	if offset >= len(data) {
		return -1
	}
	for index := offset; index < len(data); index++ {
		if data[index] == 0 {
			return index + 1
		}
	}
	return -1
}
