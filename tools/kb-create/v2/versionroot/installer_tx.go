package versionroot

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kb-labs/clikit/operationlock"
)

const InstallerTxSchema = "kb.create.installer-tx/v1"

// InstallerTxState represents the four durable states of state/installer-tx.json.
type InstallerTxState string

const (
	InstallerTxStateStaging     InstallerTxState = "staging"
	InstallerTxStateActivating  InstallerTxState = "activating"
	InstallerTxStateCommitted   InstallerTxState = "committed"
	InstallerTxStateRollingBack InstallerTxState = "rolling-back"
)

// InstallerTxFileBackup records a single mutable metadata/config/lock file
// participating in an install/update transaction so activating and rolling-back
// recovery can restore it idempotently.
type InstallerTxFileBackup struct {
	Path           string `json:"path"`
	BackupPath     string `json:"backupPath,omitempty"`
	Existed        bool   `json:"existed"`
	ExpectedSHA256 string `json:"expectedSha256,omitempty"`
}

// InstallerTxRecord is the durable record persisted at state/installer-tx.json.
type InstallerTxRecord struct {
	Schema              string                  `json:"schema"`
	OperationID         string                  `json:"operationId"`
	State               InstallerTxState        `json:"state"`
	InitialInstall      bool                    `json:"initialInstall,omitempty"`
	ReusedTarget        bool                    `json:"reusedTarget,omitempty"`
	StageRoot           string                  `json:"stageRoot,omitempty"`
	PreviousVersionRoot string                  `json:"previousVersionRoot,omitempty"`
	TargetVersionRoot   string                  `json:"targetVersionRoot,omitempty"`
	Files               []InstallerTxFileBackup `json:"files,omitempty"`
	StartedAt           string                  `json:"startedAt"`
	UpdatedAt           string                  `json:"updatedAt"`
}

// InstallerTxRecoveryResult summarizes what RecoverInstallerTx executed.
type InstallerTxRecoveryResult struct {
	Recovered       bool
	OperationID     string
	State           InstallerTxState
	RemovedStage    bool
	RemovedTarget   bool
	RestoredCurrent bool
	RestoredFiles   []string
}

// InstallerTxPath returns the canonical path to state/installer-tx.json.
func (l Layout) InstallerTxPath() string {
	return filepath.Join(l.SharedStateDir(), "installer-tx.json")
}

// InstallerTxLockPath returns the canonical flock path guarding state/installer-tx.json.
func (l Layout) InstallerTxLockPath() string {
	return filepath.Join(l.InstallerStateDir(), "installer-tx.lock")
}

// ReadInstallerTx reads and validates state/installer-tx.json without mutating it.
// Returns (nil, nil) when no transaction journal is present.
func (l Layout) ReadInstallerTx() (*InstallerTxRecord, error) {
	txPath := l.InstallerTxPath()
	if err := ensureNoSymlinkPath(l.SharedStateDir(), "installer tx state directory"); err != nil {
		return nil, err
	}
	if err := ensureNoSymlinkPath(txPath, "installer tx journal"); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(txPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read installer tx journal: %w", err)
	}
	var record InstallerTxRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return nil, fmt.Errorf("decode installer tx journal: %w", err)
	}
	if err := l.validateInstallerTxRecord(&record); err != nil {
		return nil, err
	}
	return &record, nil
}

// BeginInstallerTx durably creates state/installer-tx.json under flock.
// It fails if an unrecovered transaction journal already exists.
func (l Layout) BeginInstallerTx(record InstallerTxRecord) error {
	lease, err := l.acquireInstallerTxLock("begin-installer-tx")
	if err != nil {
		return err
	}
	defer lease.Release()
	existing, err := l.ReadInstallerTx()
	if err != nil {
		return err
	}
	if existing != nil {
		return fmt.Errorf("unrecovered installer transaction %q exists in state %q", existing.OperationID, existing.State)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if record.Schema == "" {
		record.Schema = InstallerTxSchema
	}
	if record.StartedAt == "" {
		record.StartedAt = now
	}
	record.UpdatedAt = now
	return l.writeInstallerTxLocked(record)
}

// WriteInstallerTx atomically writes state/installer-tx.json under flock using
// temp file + fsync + rename + parent directory fsync.
func (l Layout) WriteInstallerTx(record InstallerTxRecord) error {
	lease, err := l.acquireInstallerTxLock("write-installer-tx")
	if err != nil {
		return err
	}
	defer lease.Release()
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if record.Schema == "" {
		record.Schema = InstallerTxSchema
	}
	if record.StartedAt == "" {
		record.StartedAt = now
	}
	record.UpdatedAt = now
	return l.writeInstallerTxLocked(record)
}

// TransitionInstallerTx atomically updates the state of the active transaction
// journal under flock.
func (l Layout) TransitionInstallerTx(state InstallerTxState) (InstallerTxRecord, error) {
	if !isValidInstallerTxState(state) {
		return InstallerTxRecord{}, fmt.Errorf("unsupported installer tx state %q", state)
	}
	lease, err := l.acquireInstallerTxLock("transition-installer-tx")
	if err != nil {
		return InstallerTxRecord{}, err
	}
	defer lease.Release()
	record, err := l.ReadInstallerTx()
	if err != nil {
		return InstallerTxRecord{}, err
	}
	if record == nil {
		return InstallerTxRecord{}, fmt.Errorf("no active installer transaction journal")
	}
	record.State = state
	record.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := l.writeInstallerTxLocked(*record); err != nil {
		return InstallerTxRecord{}, err
	}
	return *record, nil
}

// ClearInstallerTx removes state/installer-tx.json and fsyncs the state dir under flock.
func (l Layout) ClearInstallerTx() error {
	lease, err := l.acquireInstallerTxLock("clear-installer-tx")
	if err != nil {
		return err
	}
	defer lease.Release()
	return l.clearInstallerTxLocked()
}

// RecoverInstallerTx recovers an interrupted transaction recorded in
// state/installer-tx.json under flock. Recovery is strictly idempotent:
// running it multiple times yields a consistent filesystem state and cleans
// the journal only after every recovery mutation and directory fsync succeed.
func (l Layout) RecoverInstallerTx() (*InstallerTxRecoveryResult, error) {
	lease, err := l.acquireInstallerTxLock("recover-installer-tx")
	if err != nil {
		return nil, err
	}
	defer lease.Release()

	record, err := l.ReadInstallerTx()
	if err != nil {
		return nil, err
	}
	if record == nil {
		return &InstallerTxRecoveryResult{Recovered: false}, nil
	}

	result := &InstallerTxRecoveryResult{
		Recovered:   true,
		OperationID: record.OperationID,
		State:       record.State,
	}

	switch record.State {
	case InstallerTxStateStaging:
		removed, err := l.removeOwnedVersionDir(record.StageRoot, "staging")
		if err != nil {
			return nil, err
		}
		result.RemovedStage = removed

	case InstallerTxStateActivating:
		if !record.InitialInstall && record.PreviousVersionRoot == "" {
			return nil, fmt.Errorf("refusing to recover activating transaction %q without previousVersionRoot", record.OperationID)
		}
		restoredCurrent, err := l.restoreCurrentLink(record.PreviousVersionRoot, record.InitialInstall)
		if err != nil {
			return nil, err
		}
		result.RestoredCurrent = restoredCurrent
		restoredFiles, err := l.restoreTxFiles(record.Files)
		if err != nil {
			return nil, err
		}
		result.RestoredFiles = restoredFiles
		if record.StageRoot != "" && !sameCleanPath(record.StageRoot, record.PreviousVersionRoot) {
			removed, err := l.removeOwnedVersionDir(record.StageRoot, "staging")
			if err != nil {
				return nil, err
			}
			result.RemovedStage = removed
		}

	case InstallerTxStateCommitted:
		activeTarget, err := l.resolvedCurrentTarget()
		if err != nil {
			return nil, err
		}
		if record.StageRoot != "" &&
			!sameCleanPath(record.StageRoot, record.TargetVersionRoot) &&
			(activeTarget == "" || !sameCleanPath(record.StageRoot, activeTarget)) {
			removed, err := l.removeOwnedVersionDir(record.StageRoot, "stale staging")
			if err != nil {
				return nil, err
			}
			result.RemovedStage = removed
		}

	case InstallerTxStateRollingBack:
		if !record.InitialInstall && record.PreviousVersionRoot == "" {
			return nil, fmt.Errorf("refusing to recover rolling-back transaction %q without previousVersionRoot", record.OperationID)
		}
		restoredCurrent, err := l.restoreCurrentLink(record.PreviousVersionRoot, record.InitialInstall)
		if err != nil {
			return nil, err
		}
		result.RestoredCurrent = restoredCurrent
		restoredFiles, err := l.restoreTxFiles(record.Files)
		if err != nil {
			return nil, err
		}
		result.RestoredFiles = restoredFiles
		if !record.ReusedTarget && record.TargetVersionRoot != "" && !sameCleanPath(record.TargetVersionRoot, record.PreviousVersionRoot) {
			removed, err := l.removeOwnedVersionDir(record.TargetVersionRoot, "rolled-back target")
			if err != nil {
				return nil, err
			}
			result.RemovedTarget = removed
		}
		if record.StageRoot != "" &&
			!sameCleanPath(record.StageRoot, record.PreviousVersionRoot) &&
			!sameCleanPath(record.StageRoot, record.TargetVersionRoot) {
			removed, err := l.removeOwnedVersionDir(record.StageRoot, "rolled-back staging")
			if err != nil {
				return nil, err
			}
			result.RemovedStage = removed
		}

	default:
		return nil, fmt.Errorf("unsupported installer tx state %q", record.State)
	}

	// Only clear the journal after every recovery step and directory fsync succeeded.
	if err := l.clearInstallerTxLocked(); err != nil {
		return nil, err
	}
	// Clean backup files best-effort only after the journal is durably removed
	// so any crash before journal removal preserves full idempotency.
	for _, file := range record.Files {
		if file.BackupPath != "" {
			if err := ensureNoSymlinkPath(file.BackupPath, "tx backup file"); err == nil {
				_ = os.Remove(file.BackupPath)
			}
		}
	}
	return result, nil
}

func (l Layout) acquireInstallerTxLock(operation string) (*operationlock.Lease, error) {
	if strings.TrimSpace(l.Root) == "" {
		return nil, fmt.Errorf("install root is required for installer tx journal")
	}
	if err := ensureNoSymlinkPath(l.InstallerStateDir(), "installer tx lock directory"); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(l.InstallerStateDir(), 0o700); err != nil {
		return nil, fmt.Errorf("create installer tx lock directory: %w", err)
	}
	return operationlock.Acquire(l.InstallerTxLockPath(), operation)
}

func (l Layout) writeInstallerTxLocked(record InstallerTxRecord) error {
	if err := l.validateInstallerTxRecord(&record); err != nil {
		return err
	}
	stateDir := l.SharedStateDir()
	if err := ensureNoSymlinkPath(stateDir, "installer tx state directory"); err != nil {
		return err
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return fmt.Errorf("create installer tx state directory: %w", err)
	}
	txPath := l.InstallerTxPath()
	if err := ensureNoSymlinkPath(txPath, "installer tx journal"); err != nil {
		return err
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return fmt.Errorf("encode installer tx journal: %w", err)
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(stateDir, ".installer-tx-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp installer tx journal: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp installer tx journal: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp installer tx journal: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fsync temp installer tx journal: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp installer tx journal: %w", err)
	}
	if err := os.Rename(tmpPath, txPath); err != nil {
		return fmt.Errorf("commit installer tx journal: %w", err)
	}
	cleanup = false
	if err := syncDirectory(stateDir); err != nil {
		return fmt.Errorf("fsync installer tx state directory: %w", err)
	}
	return nil
}

func (l Layout) clearInstallerTxLocked() error {
	stateDir := l.SharedStateDir()
	txPath := l.InstallerTxPath()
	if err := ensureNoSymlinkPath(stateDir, "installer tx state directory"); err != nil {
		return err
	}
	if err := ensureNoSymlinkPath(txPath, "installer tx journal"); err != nil {
		return err
	}
	err := os.Remove(txPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("remove installer tx journal: %w", err)
	}
	if err := syncDirectory(stateDir); err != nil {
		return fmt.Errorf("fsync installer tx state directory after clear: %w", err)
	}
	return nil
}

func (l Layout) validateInstallerTxRecord(record *InstallerTxRecord) error {
	if record.Schema != InstallerTxSchema {
		return fmt.Errorf("unsupported installer tx schema %q", record.Schema)
	}
	if strings.TrimSpace(record.OperationID) == "" {
		return fmt.Errorf("installer tx journal requires operationId")
	}
	if !isValidInstallerTxState(record.State) {
		return fmt.Errorf("unsupported installer tx state %q", record.State)
	}
	if !record.InitialInstall &&
		(record.State == InstallerTxStateActivating || record.State == InstallerTxStateRollingBack) &&
		strings.TrimSpace(record.PreviousVersionRoot) == "" {
		return fmt.Errorf("installer tx journal requires previousVersionRoot for non-initial state %q", record.State)
	}
	if record.StageRoot != "" {
		if err := l.validateContainedVersionPath(record.StageRoot, "stageRoot"); err != nil {
			return err
		}
	}
	if record.PreviousVersionRoot != "" {
		if err := l.validateContainedVersionPath(record.PreviousVersionRoot, "previousVersionRoot"); err != nil {
			return err
		}
	}
	if record.TargetVersionRoot != "" {
		if err := l.validateContainedVersionPath(record.TargetVersionRoot, "targetVersionRoot"); err != nil {
			return err
		}
	}
	for i, file := range record.Files {
		if file.Path == "" {
			return fmt.Errorf("installer tx file[%d] path is empty", i)
		}
		if err := l.validateContainedPath(file.Path, fmt.Sprintf("files[%d].path", i)); err != nil {
			return err
		}
		if file.Existed && file.BackupPath == "" {
			return fmt.Errorf("installer tx file[%d] requires backupPath when existed is true", i)
		}
		if file.BackupPath != "" {
			if err := l.validateContainedPath(file.BackupPath, fmt.Sprintf("files[%d].backupPath", i)); err != nil {
				return err
			}
		}
	}
	return nil
}

func isValidInstallerTxState(state InstallerTxState) bool {
	switch state {
	case InstallerTxStateStaging, InstallerTxStateActivating, InstallerTxStateCommitted, InstallerTxStateRollingBack:
		return true
	default:
		return false
	}
}

func (l Layout) validateContainedPath(candidate, field string) error {
	clean := filepath.Clean(candidate)
	if !filepath.IsAbs(clean) {
		return fmt.Errorf("installer tx %s must be an absolute path", field)
	}
	canonicalRoot, err := resolveWithExistingParent(l.Root)
	if err != nil {
		return fmt.Errorf("resolve install root for %s: %w", field, err)
	}
	canonicalCandidate, err := resolveWithExistingParent(clean)
	if err != nil {
		return fmt.Errorf("resolve installer tx %s: %w", field, err)
	}
	rel, err := filepath.Rel(canonicalRoot, canonicalCandidate)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("installer tx %s escapes install root", field)
	}
	return nil
}

func (l Layout) validateContainedVersionPath(candidate, field string) error {
	if err := l.validateContainedPath(candidate, field); err != nil {
		return err
	}
	canonicalVersions, err := resolveWithExistingParent(l.VersionsDir())
	if err != nil {
		return fmt.Errorf("resolve versions directory for %s: %w", field, err)
	}
	canonicalCandidate, err := resolveWithExistingParent(filepath.Clean(candidate))
	if err != nil {
		return fmt.Errorf("resolve installer tx %s: %w", field, err)
	}
	rel, err := filepath.Rel(canonicalVersions, canonicalCandidate)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return fmt.Errorf("installer tx %s must reside under versions directory", field)
	}
	return nil
}

func resolveWithExistingParent(p string) (string, error) {
	clean := filepath.Clean(p)
	var tail []string
	cur := clean
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func ensureNoSymlinkPath(path, label string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("inspect %s: %w", label, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s must not be a symbolic link", label)
	}
	return nil
}

func (l Layout) removeOwnedVersionDir(path, label string) (bool, error) {
	if path == "" {
		return false, nil
	}
	if err := l.validateContainedVersionPath(path, label); err != nil {
		return false, err
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("inspect %s directory: %w", label, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false, fmt.Errorf("%s path is not a real directory", label)
	}
	if err := os.RemoveAll(path); err != nil {
		return false, fmt.Errorf("remove %s directory: %w", label, err)
	}
	if err := syncDirectory(filepath.Dir(path)); err != nil {
		return false, fmt.Errorf("fsync parent after removing %s directory: %w", label, err)
	}
	return true, nil
}

func (l Layout) resolvedCurrentTarget() (string, error) {
	currentPath := l.PlatformRoot()
	info, err := os.Lstat(currentPath)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return "", fmt.Errorf("current platform path is not a symbolic link")
	}
	target, err := os.Readlink(currentPath)
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(target) {
		target = filepath.Join(filepath.Dir(currentPath), target)
	}
	return filepath.Clean(target), nil
}

func (l Layout) restoreCurrentLink(previousVersionRoot string, allowRemoveCurrent bool) (bool, error) {
	currentPath := l.PlatformRoot()
	info, statErr := os.Lstat(currentPath)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return false, fmt.Errorf("inspect current platform link: %w", statErr)
	}
	if statErr == nil && info.Mode()&os.ModeSymlink == 0 {
		return false, fmt.Errorf("current platform path is not a symbolic link")
	}
	if previousVersionRoot == "" {
		if !allowRemoveCurrent {
			return false, fmt.Errorf("refusing to remove current platform link without explicit initialInstall marker")
		}
		if errors.Is(statErr, os.ErrNotExist) {
			return false, nil
		}
		if err := os.Remove(currentPath); err != nil {
			return false, fmt.Errorf("remove current platform link: %w", err)
		}
		if err := syncDirectory(l.Root); err != nil {
			return false, fmt.Errorf("fsync install root after removing current link: %w", err)
		}
		return true, nil
	}
	if err := l.validateContainedVersionPath(previousVersionRoot, "previousVersionRoot"); err != nil {
		return false, err
	}
	relative, err := filepath.Rel(l.Root, previousVersionRoot)
	if err != nil {
		return false, err
	}
	if statErr == nil {
		if existingTarget, readErr := os.Readlink(currentPath); readErr == nil && filepath.Clean(existingTarget) == filepath.Clean(relative) {
			return false, nil
		}
	}
	nextLink, err := l.prepareCurrentLink(previousVersionRoot)
	if err != nil {
		return false, fmt.Errorf("prepare restored current link: %w", err)
	}
	if err := os.Rename(nextLink, currentPath); err != nil {
		_ = os.Remove(nextLink)
		return false, fmt.Errorf("restore current platform link: %w", err)
	}
	if err := syncDirectory(l.Root); err != nil {
		return false, fmt.Errorf("fsync install root after restoring current link: %w", err)
	}
	return true, nil
}

func (l Layout) restoreTxFiles(files []InstallerTxFileBackup) ([]string, error) {
	var restored []string
	for _, entry := range files {
		if err := ensureNoSymlinkPath(entry.Path, "tx target file"); err != nil {
			return restored, err
		}
		parent := filepath.Dir(entry.Path)
		if !entry.Existed {
			if err := os.Remove(entry.Path); err == nil {
				if syncErr := syncDirectory(parent); syncErr != nil {
					return restored, fmt.Errorf("fsync directory after removing %s: %w", filepath.Base(entry.Path), syncErr)
				}
				restored = append(restored, entry.Path)
			} else if !errors.Is(err, os.ErrNotExist) {
				return restored, fmt.Errorf("remove newly created tx file %s: %w", filepath.Base(entry.Path), err)
			}
			continue
		}
		if err := ensureNoSymlinkPath(entry.BackupPath, "tx backup file"); err != nil {
			return restored, err
		}
		if _, err := os.Stat(entry.BackupPath); errors.Is(err, os.ErrNotExist) {
			// Backup missing: only treat as already restored if destination content
			// matches ExpectedSHA256. Mere path existence is not proof of restoration.
			if entry.ExpectedSHA256 != "" {
				if dstData, readErr := os.ReadFile(entry.Path); readErr == nil {
					sum := sha256.Sum256(dstData)
					if hex.EncodeToString(sum[:]) == strings.ToLower(entry.ExpectedSHA256) {
						continue
					}
					return restored, fmt.Errorf("missing tx backup file for %s and destination hash mismatch", filepath.Base(entry.Path))
				}
			}
			return restored, fmt.Errorf("missing tx backup file for %s", filepath.Base(entry.Path))
		} else if err != nil {
			return restored, fmt.Errorf("stat tx backup file for %s: %w", filepath.Base(entry.Path), err)
		}
		if err := os.MkdirAll(parent, 0o700); err != nil {
			return restored, err
		}
		if err := copyFileAtomicSync(entry.BackupPath, entry.Path); err != nil {
			return restored, fmt.Errorf("restore tx file %s: %w", filepath.Base(entry.Path), err)
		}
		restored = append(restored, entry.Path)
	}
	return restored, nil
}

// BackupTxFile captures a durable backup and SHA-256 hash of targetPath under
// backupDir before mutating metadata/config/lock files inside an installer transaction.
func (l Layout) BackupTxFile(operationID, targetPath string) (InstallerTxFileBackup, error) {
	if err := l.validateContainedPath(targetPath, "backup target"); err != nil {
		return InstallerTxFileBackup{}, err
	}
	data, err := os.ReadFile(targetPath)
	if errors.Is(err, os.ErrNotExist) {
		return InstallerTxFileBackup{Path: filepath.Clean(targetPath), Existed: false}, nil
	}
	if err != nil {
		return InstallerTxFileBackup{}, fmt.Errorf("read tx backup source %s: %w", filepath.Base(targetPath), err)
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	backupDir := filepath.Join(l.InstallerStateDir(), "tx-backups", sanitizeTxOpID(operationID))
	if err := ensureNoSymlinkPath(backupDir, "tx backup directory"); err != nil {
		return InstallerTxFileBackup{}, err
	}
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return InstallerTxFileBackup{}, fmt.Errorf("create tx backup directory: %w", err)
	}
	backupPath := filepath.Join(backupDir, digest[:16]+"-"+filepath.Base(targetPath))
	if err := writeFileAtomicSync(backupPath, data, 0o600); err != nil {
		return InstallerTxFileBackup{}, fmt.Errorf("write tx backup %s: %w", filepath.Base(targetPath), err)
	}
	return InstallerTxFileBackup{
		Path:           filepath.Clean(targetPath),
		BackupPath:     backupPath,
		Existed:        true,
		ExpectedSHA256: digest,
	}, nil
}

func sanitizeTxOpID(op string) string {
	var b strings.Builder
	for _, r := range op {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "op"
	}
	return b.String()
}

func writeFileAtomicSync(path string, data []byte, mode os.FileMode) error {
	parent := filepath.Dir(path)
	tmp, err := os.CreateTemp(parent, ".tx-backup-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return syncDirectory(parent)
}

func copyFileAtomicSync(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	parent := filepath.Dir(dst)
	tmp, err := os.CreateTemp(parent, ".tx-restore-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(info.Mode().Perm()); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return err
	}
	cleanup = false
	return syncDirectory(parent)
}

func sameCleanPath(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	ca, errA := resolveWithExistingParent(a)
	cb, errB := resolveWithExistingParent(b)
	if errA == nil && errB == nil {
		return ca == cb
	}
	return filepath.Clean(a) == filepath.Clean(b)
}
