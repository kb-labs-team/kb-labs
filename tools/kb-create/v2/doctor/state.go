package doctor

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/kb-labs/clikit/operationlock"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/host"
)

const (
	ActionClearStaleHostPID = "clear-stale-host-pid"
	ActionClearStaleLock    = "clear-stale-lock"
)

type hostPIDRecord struct {
	PID             int    `json:"pid"`
	ProcessIdentity string `json:"processIdentity,omitempty"`
	InstallationID  string `json:"installationId,omitempty"`
	HealthURL       string `json:"healthUrl,omitempty"`
}

// StaleStateReport summarizes what CleanStaleState removed, cleared, or kept.
type StaleStateReport struct {
	HostPIDPath          string `json:"hostPidPath,omitempty"`
	LockPath             string `json:"lockPath,omitempty"`
	RemovedHostPID       bool   `json:"removedHostPid,omitempty"`
	RemovedDeadPID       int    `json:"removedDeadPid,omitempty"`
	ClearedOperationLock bool   `json:"clearedOperationLock,omitempty"`
	PreservedLiveHostPID int    `json:"preservedLiveHostPid,omitempty"`
	PreservedLockedByPID int    `json:"preservedLockedByPid,omitempty"`
}

func fixCommandHint(platformRoot string) string {
	return contracts.ShellCommand("kb-create", "doctor", "--fix", "--platform-root", platformRoot)
}

func inspectHostPIDRecord(path string) (record hostPIDRecord, deadOrCorrupt bool, err error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return hostPIDRecord{}, false, os.ErrNotExist
	}
	if err != nil {
		return hostPIDRecord{}, false, err
	}
	if !info.Mode().IsRegular() {
		return hostPIDRecord{}, false, fmt.Errorf("host PID record %q is not a regular file", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return hostPIDRecord{}, false, err
	}
	if err := json.Unmarshal(data, &record); err != nil || record.PID <= 0 {
		return record, true, nil
	}
	return record, !host.ProcessAlive(record.PID), nil
}

// InspectHostPID checks state.HostPID() without mutating or signalling anything.
// It returns (Check, true) only when host.pid is stale, corrupt, unreadable, or
// points at a live process whose identity cannot be verified.
func InspectHostPID(platformRoot string, state host.State) (Check, bool) {
	path := state.HostPID()
	record, deadOrCorrupt, err := inspectHostPIDRecord(path)
	if errors.Is(err, os.ErrNotExist) {
		return Check{}, false
	}
	if err != nil {
		return Check{
			ID:     "host-pid",
			Code:   contracts.CodeHostProcessIdentityStale,
			OK:     false,
			Detail: fmt.Sprintf("The host PID file %s cannot be inspected: %v.", path, err),
			Hint:   fmt.Sprintf("Inspect permissions and file type for %s, then rerun `%s`.", path, contracts.ShellCommand("kb-create", "doctor", "--platform-root", platformRoot)),
		}, true
	}
	if deadOrCorrupt {
		detail := fmt.Sprintf("The host PID file %s is corrupt or invalid.", path)
		if record.PID > 0 {
			detail = fmt.Sprintf("Stale host PID file %s references dead process %d.", path, record.PID)
		}
		return Check{
			ID:     "host-pid",
			Code:   contracts.CodeHostProcessIdentityStale,
			OK:     false,
			Detail: detail,
			Hint:   fmt.Sprintf("Run `%s` to remove the stale PID file.", fixCommandHint(platformRoot)),
		}, true
	}
	if record.InstallationID == "" {
		failure := host.StaleProcessIdentityFailure(path, "host", record.PID, platformRoot, record.HealthURL)
		return Check{
			ID:     "host-pid",
			Code:   failure.Code,
			OK:     false,
			Detail: failure.Message,
			Hint:   failure.Hint,
		}, true
	}
	switch host.ProcessIdentityOf(record.PID, record.ProcessIdentity) {
	case host.ProcessIdentityMatch:
		return Check{}, false
	case host.ProcessIdentityMismatch:
		failure := host.StaleProcessIdentityFailure(path, "host", record.PID, platformRoot, record.HealthURL)
		return Check{
			ID:     "host-pid",
			Code:   failure.Code,
			OK:     false,
			Detail: failure.Message,
			Hint:   failure.Hint,
		}, true
	default:
		failure := host.UndeterminedProcessIdentityFailure(path, "host", record.PID, platformRoot, record.HealthURL)
		return Check{
			ID:     "host-pid",
			Code:   failure.Code,
			OK:     false,
			Detail: failure.Message,
			Hint:   failure.Hint,
		}, true
	}
}

func readLockMetadata(path string) (raw string, pid int, hasPID bool, err error) {
	file, err := os.Open(path)
	if err != nil {
		return "", 0, false, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 1024))
	if err != nil {
		return "", 0, false, err
	}
	return readLockMetadataBytes(data)
}

func readLockMetadataBytes(data []byte) (raw string, pid int, hasPID bool, err error) {
	raw = strings.TrimSpace(string(data))
	if raw == "" {
		return "", 0, false, nil
	}
	fields := strings.Fields(raw)
	parsed, parseErr := strconv.Atoi(fields[0])
	if parseErr == nil && parsed > 0 {
		return raw, parsed, true, nil
	}
	return raw, 0, false, nil
}

// InspectOperationLock inspects state.OperationLock() without altering the
// lock inode or contents. Unlocked stale descriptive metadata is reported with
// OK=true so healthy idle installations remain green after completed commands.
func InspectOperationLock(platformRoot string, state host.State) (Check, bool) {
	path := state.OperationLock()
	kind, err := probeOperationLock(path)
	switch kind {
	case lockProbeAbsent:
		return Check{}, false
	case lockProbeUnsupported:
		return Check{
			ID:     "operation-lock",
			Code:   contracts.CodeOperationLockUnsupported,
			OK:     false,
			Detail: "Installation operation locks are supported only on Linux and macOS.",
			Hint:   "Run this command on a Linux or macOS host.",
		}, true
	case lockProbeInvalid:
		return Check{
			ID:     "operation-lock",
			Code:   contracts.CodeHostStateDirUnwritable,
			OK:     false,
			Detail: fmt.Sprintf("The operation lock file %s is invalid or unreadable: %v.", path, err),
			Hint:   fmt.Sprintf("Inspect permissions and file type for %s before retrying `%s`.", path, contracts.ShellCommand("kb-create", "doctor", "--platform-root", platformRoot)),
		}, true
	case lockProbeHeld:
		holder, hasHolder := operationlock.Holder(path)
		process := "unknown"
		if hasHolder {
			process = strconv.Itoa(holder)
		}
		return Check{
			ID:     "operation-lock",
			Code:   contracts.CodeOperationInProgress,
			OK:     false,
			Detail: fmt.Sprintf("Another launcher operation is already running (process %s).", process),
			Hint:   "Wait for it to finish, then rerun `kb-create doctor`.",
		}, true
	case lockProbeUnlocked:
		raw, pid, hasPID, readErr := readLockMetadata(path)
		if readErr != nil || raw == "" {
			return Check{}, false
		}
		if hasPID && host.ProcessAlive(pid) {
			return Check{}, false
		}
		detail := fmt.Sprintf("No active operation lock; stale metadata in %s could not be parsed.", path)
		if hasPID {
			detail = fmt.Sprintf("No active operation lock; stale metadata in %s references dead process %d.", path, pid)
		}
		return Check{
			ID:     "operation-lock",
			Code:   contracts.CodeOperationInProgress,
			OK:     true,
			Detail: detail,
			Hint:   fmt.Sprintf("Run `%s` to clear stale lock metadata.", fixCommandHint(platformRoot)),
		}, true
	default:
		return Check{}, false
	}
}

// InspectStaleStateFindings returns structured findings for verified-stale
// host.pid and unlocked stale operation.lock metadata.
func InspectStaleStateFindings(platformRoot string, state host.State) []Finding {
	var findings []Finding
	pidPath := state.HostPID()
	if record, deadOrCorrupt, err := inspectHostPIDRecord(pidPath); err == nil && deadOrCorrupt {
		hint := fmt.Sprintf("The host PID file %s is corrupt or invalid. Run `%s` to remove it.", pidPath, fixCommandHint(platformRoot))
		if record.PID > 0 {
			hint = fmt.Sprintf("Stale host PID file %s references dead process %d. Run `%s` to remove it.", pidPath, record.PID, fixCommandHint(platformRoot))
		}
		findings = append(findings, Finding{
			Code:      contracts.CodeHostProcessIdentityStale,
			Severity:  SeverityError,
			Component: "kb-create",
			Path:      pidPath,
			Hint:      hint,
			Action:    ActionClearStaleHostPID,
			SafeFix:   true,
		})
	}
	lockPath := state.OperationLock()
	kind, _ := probeOperationLock(lockPath)
	if kind == lockProbeUnlocked {
		raw, pid, hasPID, readErr := readLockMetadata(lockPath)
		if readErr == nil && raw != "" && (!hasPID || !host.ProcessAlive(pid)) {
			hint := fmt.Sprintf("Unlocked operation lock %s contains stale metadata. Run `%s` to clear it.", lockPath, fixCommandHint(platformRoot))
			if hasPID {
				hint = fmt.Sprintf("Unlocked operation lock %s contains stale metadata for dead process %d. Run `%s` to clear it.", lockPath, pid, fixCommandHint(platformRoot))
			}
			findings = append(findings, Finding{
				Code:      contracts.CodeOperationInProgress,
				Severity:  SeverityWarning,
				Component: "kb-create",
				Path:      lockPath,
				Hint:      hint,
				Action:    ActionClearStaleLock,
				SafeFix:   true,
			})
		}
	}
	return findings
}

// CleanStaleState removes only confirmed dead/corrupt host.pid records and
// clears unlocked stale operation.lock metadata while keeping the lock inode
// stable. It never removes or signals a live PID and never clears an actively
// held operation lock.
func CleanStaleState(state host.State) (StaleStateReport, error) {
	report := StaleStateReport{HostPIDPath: state.HostPID(), LockPath: state.OperationLock()}
	lockFile, kind, err := openAndLockExclusive(state.OperationLock())
	switch kind {
	case lockProbeHeld:
		holder, hasHolder := operationlock.Holder(state.OperationLock())
		process := "unknown"
		if hasHolder {
			report.PreservedLockedByPID = holder
			process = strconv.Itoa(holder)
		}
		failure := contracts.NewDiag(contracts.CodeOperationInProgress, fmt.Sprintf("Another launcher operation is already running (process %s).", process), "Wait for it to finish, then rerun `kb-create doctor --fix`.", nil)
		failure.Meta = map[string]any{"pid": process}
		return report, failure
	case lockProbeUnsupported:
		return report, contracts.NewDiag(contracts.CodeOperationLockUnsupported, "Installation operation locks are supported only on Linux and macOS.", "Run this command on a Linux or macOS host.", err)
	case lockProbeInvalid:
		failure := contracts.NewDiag(contracts.CodeHostStateDirUnwritable, fmt.Sprintf("Cannot inspect operation lock %s: %v.", state.OperationLock(), err), "Fix permissions or remove the invalid lock path, then rerun `kb-create doctor --fix`.", err)
		failure.Meta = map[string]any{"path": state.OperationLock()}
		return report, failure
	case lockProbeUnlocked:
		defer unlockAndClose(lockFile)
		if data, readErr := io.ReadAll(io.LimitReader(lockFile, 1024)); readErr == nil {
			raw, pid, hasPID, _ := readLockMetadataBytes(data)
			if raw != "" && (!hasPID || !host.ProcessAlive(pid)) {
				if _, err := lockFile.Seek(0, io.SeekStart); err != nil {
					return report, err
				}
				if err := lockFile.Truncate(0); err != nil {
					return report, err
				}
				if err := lockFile.Sync(); err != nil {
					return report, err
				}
				report.ClearedOperationLock = true
			}
		}
	case lockProbeAbsent:
	}

	record, deadOrCorrupt, err := inspectHostPIDRecord(state.HostPID())
	if errors.Is(err, os.ErrNotExist) {
		return report, nil
	}
	if err != nil {
		return report, err
	}
	if !deadOrCorrupt {
		report.PreservedLiveHostPID = record.PID
		return report, nil
	}
	if err := os.Remove(state.HostPID()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return report, err
	}
	report.RemovedHostPID = true
	if record.PID > 0 {
		report.RemovedDeadPID = record.PID
	}
	return report, nil
}
