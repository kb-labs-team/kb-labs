package versionroot

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

const txCrashEnv = "KB_TEST_INSTALLER_TX_CRASH_MODE"

func setupTxTestLayout(t *testing.T) (Layout, string, string, string) {
	t.Helper()
	installRoot := t.TempDir()
	layout, err := New(installRoot)
	if err != nil {
		t.Fatal(err)
	}
	versionsDir := layout.VersionsDir()
	prevRoot := filepath.Join(versionsDir, "1.0.0")
	stageRoot := filepath.Join(versionsDir, "stage-2.0.0")
	targetRoot := filepath.Join(versionsDir, "2.0.0")
	for _, dir := range []string{prevRoot, layout.SharedStateDir()} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	relPrev, err := filepath.Rel(layout.Root, prevRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(relPrev, layout.PlatformRoot()); err != nil {
		t.Fatal(err)
	}
	return layout, prevRoot, stageRoot, targetRoot
}

func runCrashSubprocess(t *testing.T, mode string, env map[string]string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestInstallerTxCrashHelper$")
	cmd.Env = append(os.Environ(), txCrashEnv+"="+mode)
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	err := cmd.Run()
	if err == nil {
		t.Fatalf("expected subprocess crash for mode %s, got nil", mode)
	}
}

func TestInstallerTxCrashHelper(t *testing.T) {
	mode := os.Getenv(txCrashEnv)
	if mode == "" {
		return
	}
	if runtime.GOOS == "windows" {
		t.Skip("SIGKILL test requires POSIX")
	}
	layout, err := New(os.Getenv("KB_TX_ROOT"))
	if err != nil {
		t.Fatal(err)
	}
	prevRoot := os.Getenv("KB_TX_PREV")
	stageRoot := os.Getenv("KB_TX_STAGE")
	targetRoot := os.Getenv("KB_TX_TARGET")
	configPath := os.Getenv("KB_TX_CONFIG")
	backupPath := os.Getenv("KB_TX_BACKUP")

	record := InstallerTxRecord{
		OperationID:         "op-crash-" + mode,
		State:               InstallerTxState(mode),
		StageRoot:           stageRoot,
		PreviousVersionRoot: prevRoot,
		TargetVersionRoot:   targetRoot,
	}
	if configPath != "" && backupPath != "" {
		record.Files = []InstallerTxFileBackup{{Path: configPath, BackupPath: backupPath, Existed: true}}
	}
	if err := layout.BeginInstallerTx(record); err != nil {
		t.Fatal(err)
	}
	// Simulate half-finished mutation right before hard SIGKILL.
	switch InstallerTxState(mode) {
	case InstallerTxStateStaging:
		_ = os.MkdirAll(stageRoot, 0o700)
		_ = os.WriteFile(filepath.Join(stageRoot, "partial.txt"), []byte("incomplete"), 0o600)
	case InstallerTxStateActivating:
		_ = os.MkdirAll(stageRoot, 0o700)
		_ = os.WriteFile(configPath, []byte(`{"version":"2.0.0-partial"}`), 0o600)
		_ = os.Remove(layout.PlatformRoot())
		relTarget, _ := filepath.Rel(layout.Root, stageRoot)
		_ = os.Symlink(relTarget, layout.PlatformRoot())
	case InstallerTxStateCommitted:
		_ = os.MkdirAll(targetRoot, 0o700)
		_ = os.MkdirAll(stageRoot, 0o700)
		_ = os.WriteFile(filepath.Join(targetRoot, "marker.txt"), []byte("committed-2.0.0"), 0o600)
		_ = os.Remove(layout.PlatformRoot())
		relTarget, _ := filepath.Rel(layout.Root, targetRoot)
		_ = os.Symlink(relTarget, layout.PlatformRoot())
	case InstallerTxStateRollingBack:
		_ = os.MkdirAll(targetRoot, 0o700)
		_ = os.MkdirAll(stageRoot, 0o700)
		_ = os.WriteFile(configPath, []byte(`{"version":"2.0.0-bad"}`), 0o600)
		_ = os.Remove(layout.PlatformRoot())
		relTarget, _ := filepath.Rel(layout.Root, targetRoot)
		_ = os.Symlink(relTarget, layout.PlatformRoot())
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
}

// case: S-468.10
func TestInstallerTxSIGKILLRecoveryAllFourStatesAndIdempotency(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("SIGKILL test requires POSIX")
	}
	states := []InstallerTxState{
		InstallerTxStateStaging,
		InstallerTxStateActivating,
		InstallerTxStateCommitted,
		InstallerTxStateRollingBack,
	}
	for _, state := range states {
		t.Run(string(state), func(t *testing.T) {
			layout, prevRoot, stageRoot, targetRoot := setupTxTestLayout(t)
			configPath := filepath.Join(layout.SharedStateDir(), "kb.config.jsonc")
			backupPath := filepath.Join(layout.SharedStateDir(), "kb.config.jsonc.bak")
			if err := os.WriteFile(configPath, []byte(`{"version":"1.0.0"}`), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(backupPath, []byte(`{"version":"1.0.0"}`), 0o600); err != nil {
				t.Fatal(err)
			}

			runCrashSubprocess(t, string(state), map[string]string{
				"KB_TX_ROOT":   layout.Root,
				"KB_TX_PREV":   prevRoot,
				"KB_TX_STAGE":  stageRoot,
				"KB_TX_TARGET": targetRoot,
				"KB_TX_CONFIG": configPath,
				"KB_TX_BACKUP": backupPath,
			})

			// Journal must survive SIGKILL.
			rec, err := layout.ReadInstallerTx()
			if err != nil || rec == nil || rec.State != state {
				t.Fatalf("expected persisted journal in state %s, got rec=%#v err=%v", state, rec, err)
			}

			res, err := layout.RecoverInstallerTx()
			if err != nil {
				t.Fatalf("RecoverInstallerTx failed: %v", err)
			}
			if !res.Recovered || res.State != state {
				t.Fatalf("unexpected recovery result: %#v", res)
			}

			// Verify journal is cleared after successful recovery + fsync.
			after, err := layout.ReadInstallerTx()
			if err != nil || after != nil {
				t.Fatalf("expected journal cleared, got %#v err=%v", after, err)
			}

			switch state {
			case InstallerTxStateStaging:
				if _, err := os.Stat(stageRoot); !os.IsNotExist(err) {
					t.Fatalf("staging dir should be removed, err=%v", err)
				}
			case InstallerTxStateActivating:
				link, err := os.Readlink(layout.PlatformRoot())
				if err != nil || !strings.HasSuffix(link, "1.0.0") {
					t.Fatalf("current link = %q, err=%v; want 1.0.0", link, err)
				}
				got, err := os.ReadFile(configPath)
				if err != nil || string(got) != `{"version":"1.0.0"}` {
					t.Fatalf("config = %q, err=%v", got, err)
				}
			case InstallerTxStateCommitted:
				link, err := os.Readlink(layout.PlatformRoot())
				if err != nil || !strings.HasSuffix(link, "2.0.0") {
					t.Fatalf("committed current link = %q, err=%v; want 2.0.0", link, err)
				}
				if _, err := os.Stat(filepath.Join(targetRoot, "marker.txt")); err != nil {
					t.Fatalf("committed marker missing: %v", err)
				}
				if _, err := os.Stat(stageRoot); !os.IsNotExist(err) {
					t.Fatalf("stale staging dir should be removed, err=%v", err)
				}
			case InstallerTxStateRollingBack:
				link, err := os.Readlink(layout.PlatformRoot())
				if err != nil || !strings.HasSuffix(link, "1.0.0") {
					t.Fatalf("rolled-back current link = %q, err=%v; want 1.0.0", link, err)
				}
				got, err := os.ReadFile(configPath)
				if err != nil || string(got) != `{"version":"1.0.0"}` {
					t.Fatalf("rolled-back config = %q, err=%v", got, err)
				}
				if _, err := os.Stat(targetRoot); !os.IsNotExist(err) {
					t.Fatalf("rolled-back target should be removed, err=%v", err)
				}
			}

			// Double recovery must be strictly idempotent.
			res2, err := layout.RecoverInstallerTx()
			if err != nil || res2.Recovered {
				t.Fatalf("second RecoverInstallerTx = %#v, err=%v; want Recovered=false", res2, err)
			}
		})
	}
}

// case: S-468.10
func TestInstallerTxRejectsSymlinkAndRootEscapes(t *testing.T) {
	layout, prevRoot, _, _ := setupTxTestLayout(t)
	outside := t.TempDir()

	// StageRoot escaping install root / versions dir must fail closed.
	if err := layout.BeginInstallerTx(InstallerTxRecord{
		OperationID: "escape-stage",
		State:       InstallerTxStateStaging,
		StageRoot:   outside,
	}); err == nil {
		t.Fatal("expected error for stageRoot escaping install root")
	}

	// File backup escaping install root must fail closed.
	if err := layout.BeginInstallerTx(InstallerTxRecord{
		OperationID:         "escape-file",
		State:               InstallerTxStateActivating,
		PreviousVersionRoot: prevRoot,
		Files:               []InstallerTxFileBackup{{Path: filepath.Join(outside, "evil"), Existed: false}},
	}); err == nil {
		t.Fatal("expected error for file path escaping install root")
	}

	// Symlinked installer-tx.json must be rejected.
	target := filepath.Join(outside, "fake-tx.json")
	if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, layout.InstallerTxPath()); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.ReadInstallerTx(); err == nil {
		t.Fatal("expected error for symlinked installer-tx.json")
	}
	if _, err := layout.RecoverInstallerTx(); err == nil {
		t.Fatal("expected error recovering symlinked installer-tx.json")
	}
}

// case: S-468.10
func TestInstallerTxRefusesRemovingCurrentWithoutInitialInstallMarker(t *testing.T) {
	layout, prevRoot, _, _ := setupTxTestLayout(t)
	// Write a non-initial activating record with empty previousVersionRoot directly
	// to simulate a torn/corrupt journal from an interrupted update.
	if err := os.MkdirAll(layout.SharedStateDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	raw := []byte(`{"schema":"` + InstallerTxSchema + `","operationId":"op-empty-prev","state":"activating","startedAt":"2026-12-30T00:00:00Z","updatedAt":"2026-12-30T00:00:00Z"}`)
	if err := os.WriteFile(layout.InstallerTxPath(), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.RecoverInstallerTx(); err == nil {
		t.Fatal("expected RecoverInstallerTx to refuse activating record without previousVersionRoot")
	}
	got, err := os.Readlink(layout.PlatformRoot())
	if err != nil {
		t.Fatalf("current symlink must remain intact: %v", err)
	}
	wantRel, _ := filepath.Rel(layout.Root, prevRoot)
	if filepath.Clean(got) != filepath.Clean(wantRel) {
		t.Fatalf("current symlink changed from %s to %s", wantRel, got)
	}
}

// case: S-468.10
func TestInstallerTxMissingBackupValidatesExpectedSHA256(t *testing.T) {
	layout, prevRoot, _, _ := setupTxTestLayout(t)
	metaFile := filepath.Join(layout.InstallerStateDir(), "layout.json")
	if err := os.MkdirAll(filepath.Dir(metaFile), 0o700); err != nil {
		t.Fatal(err)
	}
	origBytes := []byte(`{"version":"1"}`)
	if err := os.WriteFile(metaFile, origBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := layout.BackupTxFile("op-hash-check", metaFile)
	if err != nil {
		t.Fatal(err)
	}
	// Remove backup file to simulate post-restore crash before journal clear.
	if err := os.Remove(backup.BackupPath); err != nil {
		t.Fatal(err)
	}
	// Wrong content in destination must FAIL recovery.
	if err := os.WriteFile(metaFile, []byte(`{"version":"CORRUPT"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := layout.BeginInstallerTx(InstallerTxRecord{
		OperationID:         "op-hash-check",
		State:               InstallerTxStateActivating,
		PreviousVersionRoot: prevRoot,
		Files:               []InstallerTxFileBackup{backup},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.RecoverInstallerTx(); err == nil {
		t.Fatal("expected error when backup is missing and destination SHA-256 mismatches")
	}
	// Matching content in destination must SUCCEED idempotently.
	if err := os.WriteFile(metaFile, origBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := layout.RecoverInstallerTx(); err != nil {
		t.Fatalf("expected recovery to succeed when destination matches expectedSha256: %v", err)
	}
}

// case: S-468.10
func TestInstallerTxRollingBackPreservesReusedTargetVersionRoot(t *testing.T) {
	layout, prevRoot, _, reusedRoot := setupTxTestLayout(t)
	if err := os.MkdirAll(reusedRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(reusedRoot, "marker.txt")
	if err := os.WriteFile(marker, []byte("intact-reused-version"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := layout.BeginInstallerTx(InstallerTxRecord{
		OperationID:         "op-reused-rollback",
		State:               InstallerTxStateRollingBack,
		PreviousVersionRoot: prevRoot,
		TargetVersionRoot:   reusedRoot,
		ReusedTarget:        true,
	}); err != nil {
		t.Fatal(err)
	}
	result, err := layout.RecoverInstallerTx()
	if err != nil {
		t.Fatalf("recover rolling-back reused target: %v", err)
	}
	if result.RemovedTarget {
		t.Fatal("ReusedTarget=true rollback recovery must never delete reused intact version root")
	}
	got, err := os.ReadFile(marker)
	if err != nil || string(got) != "intact-reused-version" {
		t.Fatalf("reused target marker lost: got=%q err=%v", string(got), err)
	}
}
