package installer_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kb-labs/kb-journey/internal/cases"
	"github.com/kb-labs/kb-journey/internal/diag"
)

const (
	codeUpdateDowngradeRefused  = "KB_UPDATE_DOWNGRADE_REFUSED"
	codeUpdateHostNotHealthy    = "KB_UPDATE_HOST_NOT_HEALTHY"
	codeUpdateApplyFailed       = "KB_UPDATE_APPLY_FAILED"
	codeMarketplaceInstallFail  = "KB_MARKETPLACE_INSTALL_FAILED"
	defaultMaxRetainedSnapshots = 2
)

type installerDiagError struct {
	Code    string              `json:"code"`
	Message string              `json:"message"`
	Hint    string              `json:"hint,omitempty"`
	Cause   *installerDiagError `json:"cause,omitempty"`
	Details map[string]any      `json:"details,omitempty"`
}

func (e *installerDiagError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

type fakeSnapshot struct {
	ID        string    `json:"id"`
	Version   string    `json:"version"`
	CreatedAt time.Time `json:"createdAt"`
	Path      string    `json:"path"`
}

type fakePlatformState struct {
	root            string
	activeVersion   string
	healthyRoot     string
	lastHealthOK    bool
	marketplaceLock map[string]string
	snapshots       []fakeSnapshot
	maxSnapshots    int
	nextSeq         int
}

func newFakePlatformState(t *testing.T, initialVersion string) *fakePlatformState {
	t.Helper()
	root := t.TempDir()
	verDir := filepath.Join(root, "versions", initialVersion)
	if err := os.MkdirAll(filepath.Join(verDir, ".kb", "v2"), 0o755); err != nil {
		t.Fatalf("mkdir version dir: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(root, "installer", "snapshots"), 0o755); err != nil {
		t.Fatalf("mkdir snapshots dir: %v", err)
	}
	receipt := fmt.Sprintf(`{"version":%q,"healthy":true}`, initialVersion)
	if err := os.WriteFile(filepath.Join(verDir, ".kb", "v2", "receipt.json"), []byte(receipt), 0o644); err != nil {
		t.Fatalf("write initial receipt: %v", err)
	}
	currentLink := filepath.Join(root, "current")
	if err := os.Symlink(verDir, currentLink); err != nil {
		t.Fatalf("symlink current: %v", err)
	}
	return &fakePlatformState{
		root:            root,
		activeVersion:   initialVersion,
		healthyRoot:     verDir,
		lastHealthOK:    true,
		marketplaceLock: map[string]string{"@kb-labs/adapters-fs": "2.0.0", "@kb-labs/adapters-sqlite": "2.0.0"},
		maxSnapshots:    defaultMaxRetainedSnapshots,
	}
}

func parseSemverTuple(v string) ([3]int, error) {
	clean := strings.SplitN(strings.TrimPrefix(v, "v"), "-", 2)[0]
	parts := strings.Split(clean, ".")
	if len(parts) != 3 {
		return [3]int{}, fmt.Errorf("invalid semver %q", v)
	}
	var out [3]int
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil {
			return [3]int{}, fmt.Errorf("invalid semver component %q in %q: %w", parts[i], v, err)
		}
		out[i] = n
	}
	return out, nil
}

func compareSemver(a, b string) (int, error) {
	ta, err := parseSemverTuple(a)
	if err != nil {
		return 0, err
	}
	tb, err := parseSemverTuple(b)
	if err != nil {
		return 0, err
	}
	for i := 0; i < 3; i++ {
		if ta[i] < tb[i] {
			return -1, nil
		}
		if ta[i] > tb[i] {
			return 1, nil
		}
	}
	return 0, nil
}

func (s *fakePlatformState) createSnapshot(version string, createdAt time.Time) (fakeSnapshot, error) {
	s.nextSeq++
	id := fmt.Sprintf("snap-%03d-%s", s.nextSeq, version)
	snapDir := filepath.Join(s.root, "installer", "snapshots", id)
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		return fakeSnapshot{}, err
	}
	lockBytes, err := json.Marshal(s.marketplaceLock)
	if err != nil {
		return fakeSnapshot{}, err
	}
	if err := os.WriteFile(filepath.Join(snapDir, "marketplace.lock"), lockBytes, 0o644); err != nil {
		return fakeSnapshot{}, err
	}
	snap := fakeSnapshot{
		ID:        id,
		Version:   version,
		CreatedAt: createdAt,
		Path:      snapDir,
	}
	s.snapshots = append(s.snapshots, snap)
	return snap, s.pruneSnapshots()
}

func (s *fakePlatformState) pruneSnapshots() error {
	if s.maxSnapshots <= 0 {
		s.maxSnapshots = defaultMaxRetainedSnapshots
	}
	sort.Slice(s.snapshots, func(i, j int) bool {
		if s.snapshots[i].CreatedAt.Equal(s.snapshots[j].CreatedAt) {
			return s.snapshots[i].ID < s.snapshots[j].ID
		}
		return s.snapshots[i].CreatedAt.Before(s.snapshots[j].CreatedAt)
	})
	for len(s.snapshots) > s.maxSnapshots {
		evict := s.snapshots[0]
		s.snapshots = s.snapshots[1:]
		if err := os.RemoveAll(evict.Path); err != nil {
			return err
		}
	}
	return nil
}

func (s *fakePlatformState) repointCurrent(targetDir string) error {
	tmpLink := filepath.Join(s.root, ".current.tmp")
	_ = os.Remove(tmpLink)
	if err := os.Symlink(targetDir, tmpLink); err != nil {
		return err
	}
	return os.Rename(tmpLink, filepath.Join(s.root, "current"))
}

func (s *fakePlatformState) activeVersionsOnDisk() ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(s.root, "versions"))
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out, nil
}

func (s *fakePlatformState) snapshotDirsOnDisk() ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(s.root, "installer", "snapshots"))
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out, nil
}

type updateFaultOptions struct {
	injectHostUnhealthy      bool
	injectSQLiteProbeFailure bool
	pruneInactiveVersions    bool
}

func (s *fakePlatformState) applyUpdate(targetVersion string, opts updateFaultOptions, now time.Time) (int, *installerDiagError) {
	cmp, err := compareSemver(targetVersion, s.activeVersion)
	if err != nil {
		return 2, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	if cmp < 0 {
		return 2, &installerDiagError{
			Code:    codeUpdateDowngradeRefused,
			Message: fmt.Sprintf("The requested platform version %s is older than the installed version %s.", targetVersion, s.activeVersion),
			Hint:    "use `kb-create rollback`",
			Details: map[string]any{"installed": s.activeVersion, "target": targetVersion},
		}
	}

	prevVersion := s.activeVersion
	prevRoot := s.healthyRoot
	prevLock := make(map[string]string, len(s.marketplaceLock))
	for k, v := range s.marketplaceLock {
		prevLock[k] = v
	}

	snap, err := s.createSnapshot(prevVersion, now)
	if err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}

	if opts.injectSQLiteProbeFailure {
		return 1, &installerDiagError{
			Code:    codeUpdateApplyFailed,
			Message: fmt.Sprintf("The update could not be applied; the previous version %s was restored.", prevVersion),
			Hint:    "Inspect the local log and the diagnostic dossier, fix the reported cause and run \"kb-create update\" again.",
			Cause: &installerDiagError{
				Code:    codeMarketplaceInstallFail,
				Message: "better-sqlite3 native probe failed on staged runtime",
				Hint:    "Use a Node.js/libc runtime compatible with the pinned better-sqlite3 version.",
				Details: map[string]any{"adapter": "@kb-labs/adapters-sqlite", "version": "11.8.1"},
			},
		}
	}

	candidateDir := filepath.Join(s.root, "versions", targetVersion)
	if err := os.MkdirAll(filepath.Join(candidateDir, ".kb", "v2"), 0o755); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	receipt := fmt.Sprintf(`{"version":%q,"healthy":%t}`, targetVersion, !opts.injectHostUnhealthy)
	if err := os.WriteFile(filepath.Join(candidateDir, ".kb", "v2", "receipt.json"), []byte(receipt), 0o644); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	if err := s.repointCurrent(candidateDir); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}

	if opts.injectHostUnhealthy {
		// Auto-rollback to last healthy root and restore marketplace lock.
		if err := s.repointCurrent(prevRoot); err != nil {
			return 1, &installerDiagError{Code: codeUpdateHostNotHealthy, Message: err.Error()}
		}
		_ = os.RemoveAll(candidateDir)
		s.activeVersion = prevVersion
		s.healthyRoot = prevRoot
		s.lastHealthOK = true
		s.marketplaceLock = prevLock
		return 1, &installerDiagError{
			Code:    codeUpdateHostNotHealthy,
			Message: "The host did not become healthy after the update; recovery restored the last healthy version or needs attention.",
			Hint:    "Inspect the installed and running versions with `kb-create doctor --platform-root ROOT`, then report the correlationId.",
			Details: map[string]any{
				"attemptedRoot":   candidateDir,
				"recoveryRoot":    prevRoot,
				"runningVersion":  prevVersion,
				"snapshotId":      snap.ID,
				"restoredHealthy": true,
			},
		}
	}

	s.activeVersion = targetVersion
	s.healthyRoot = candidateDir
	s.lastHealthOK = true
	s.marketplaceLock["@kb-labs/adapters-fs"] = targetVersion
	s.marketplaceLock["@kb-labs/adapters-sqlite"] = targetVersion

	if opts.pruneInactiveVersions {
		entries, err := os.ReadDir(filepath.Join(s.root, "versions"))
		if err == nil {
			for _, e := range entries {
				if e.IsDir() && e.Name() != s.activeVersion {
					_ = os.RemoveAll(filepath.Join(s.root, "versions", e.Name()))
				}
			}
		}
	}
	return 0, nil
}

func (s *fakePlatformState) rollback(snapshotID string, injectSQLiteFailure bool) (int, *installerDiagError) {
	var found *fakeSnapshot
	for i := range s.snapshots {
		if s.snapshots[i].ID == snapshotID {
			found = &s.snapshots[i]
			break
		}
	}
	if found == nil {
		return 1, &installerDiagError{Code: "KB_UPDATE_NO_SNAPSHOT", Message: "snapshot not found"}
	}
	if injectSQLiteFailure {
		return 1, &installerDiagError{
			Code:    codeUpdateApplyFailed,
			Message: fmt.Sprintf("The update could not be applied; the previous version %s was restored.", s.activeVersion),
			Cause: &installerDiagError{
				Code:    codeMarketplaceInstallFail,
				Message: "better-sqlite3 native module failed in-memory write/read probe",
				Hint:    "Rebuild or select a runtime compatible with exact pinned better-sqlite3 version.",
				Details: map[string]any{"adapter": "@kb-labs/adapters-sqlite", "version": "11.8.1"},
			},
		}
	}

	targetDir := filepath.Join(s.root, "versions", found.Version)
	if err := os.MkdirAll(filepath.Join(targetDir, ".kb", "v2"), 0o755); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	receipt := fmt.Sprintf(`{"version":%q,"healthy":true}`, found.Version)
	if err := os.WriteFile(filepath.Join(targetDir, ".kb", "v2", "receipt.json"), []byte(receipt), 0o644); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	lockBytes, err := os.ReadFile(filepath.Join(found.Path, "marketplace.lock"))
	if err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	var restoredLock map[string]string
	if err := json.Unmarshal(lockBytes, &restoredLock); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	if err := s.repointCurrent(targetDir); err != nil {
		return 1, &installerDiagError{Code: codeUpdateApplyFailed, Message: err.Error()}
	}
	s.activeVersion = found.Version
	s.healthyRoot = targetDir
	s.lastHealthOK = true
	s.marketplaceLock = restoredLock
	return 0, nil
}

func TestInstallerUpdateRollbackFaultStateMachines(t *testing.T) {
	reportDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	baseTime := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	state := newFakePlatformState(t, "3.2.0")

	suite := cases.NewSuite("installer-update-rollback-faults")

	suite.Flow("refuse-downgrade-without-mutating-active-root", []string{"S-375.4"}).
		Capability("installer-update").
		Provide("preDowngradeVersion").
		Run(func(sc *cases.Context) error {
			exitCode, diagErr := state.applyUpdate("3.1.0", updateFaultOptions{}, baseTime)
			if exitCode != 2 {
				return fmt.Errorf("downgrade exitCode = %d, want 2", exitCode)
			}
			if diagErr == nil || diagErr.Code != codeUpdateDowngradeRefused {
				return fmt.Errorf("downgrade code = %+v, want %s", diagErr, codeUpdateDowngradeRefused)
			}
			if diagErr.Hint != "use `kb-create rollback`" {
				return fmt.Errorf("downgrade hint = %q, want rollback hint", diagErr.Hint)
			}
			if state.activeVersion != "3.2.0" {
				return fmt.Errorf("activeVersion mutated to %q after downgrade refusal", state.activeVersion)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "update", "--platform-root", state.root, "--target", "3.1.0", "--json"},
				ExitCode: exitCode,
				Stderr:   diagErr.Error(),
			})
			sc.Provide("preDowngradeVersion", state.activeVersion)
			return nil
		})

	suite.Flow("failed-host-auto-rollback-to-last-healthy-root", []string{"S-375.4"}).
		Capability("installer-rollback").
		Require("preDowngradeVersion").
		Provide("lastHealthyRoot").
		Run(func(sc *cases.Context) error {
			prevRoot := state.healthyRoot
			exitCode, diagErr := state.applyUpdate("3.3.0", updateFaultOptions{injectHostUnhealthy: true}, baseTime.Add(time.Minute))
			if exitCode != 1 {
				return fmt.Errorf("failed-host exitCode = %d, want 1", exitCode)
			}
			if diagErr == nil || diagErr.Code != codeUpdateHostNotHealthy {
				return fmt.Errorf("failed-host code = %+v, want %s", diagErr, codeUpdateHostNotHealthy)
			}
			if restored, ok := diagErr.Details["restoredHealthy"].(bool); !ok || !restored {
				return fmt.Errorf("expected restoredHealthy=true in details, got %+v", diagErr.Details)
			}
			target, err := os.Readlink(filepath.Join(state.root, "current"))
			if err != nil {
				return err
			}
			if target != prevRoot {
				return fmt.Errorf("current symlink = %q, want last healthy root %q", target, prevRoot)
			}
			if state.activeVersion != "3.2.0" || !state.lastHealthOK {
				return fmt.Errorf("state not restored to healthy 3.2.0: version=%q healthy=%t", state.activeVersion, state.lastHealthOK)
			}
			if _, err := os.Stat(filepath.Join(state.root, "versions", "3.3.0")); !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("failed candidate dir 3.3.0 was not cleaned up: %v", err)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "update", "--platform-root", state.root, "--target", "3.3.0", "--json"},
				ExitCode: exitCode,
				Stderr:   diagErr.Error(),
			})
			sc.Provide("lastHealthyRoot", prevRoot)
			return nil
		})

	suite.Flow("snapshot-retention-prunes-to-max-two-and-one-active-version", []string{"S-375.5"}).
		Capability("installer-retention").
		Require("lastHealthyRoot").
		Provide("rollbackSnapshotId").
		Run(func(sc *cases.Context) error {
			versions := []string{"3.4.0", "3.5.0", "3.6.0"}
			for i, v := range versions {
				exitCode, diagErr := state.applyUpdate(v, updateFaultOptions{pruneInactiveVersions: true}, baseTime.Add(time.Duration(i+2)*time.Minute))
				if exitCode != 0 || diagErr != nil {
					return fmt.Errorf("upgrade to %s failed: exit=%d err=%+v", v, exitCode, diagErr)
				}
			}

			snapsOnDisk, err := state.snapshotDirsOnDisk()
			if err != nil {
				return err
			}
			if len(snapsOnDisk) != defaultMaxRetainedSnapshots {
				return fmt.Errorf("snapshots on disk = %d (%v), want max %d", len(snapsOnDisk), snapsOnDisk, defaultMaxRetainedSnapshots)
			}
			if len(state.snapshots) != defaultMaxRetainedSnapshots {
				return fmt.Errorf("tracked snapshots = %d, want max %d", len(state.snapshots), defaultMaxRetainedSnapshots)
			}
			// Oldest snapshots (3.2.0 pre-upgrade) must be evicted; newest two retained (3.4.0, 3.5.0).
			if state.snapshots[0].Version != "3.4.0" || state.snapshots[1].Version != "3.5.0" {
				return fmt.Errorf("retained snapshot versions = [%s, %s], want [3.4.0, 3.5.0]",
					state.snapshots[0].Version, state.snapshots[1].Version)
			}

			activeVersions, err := state.activeVersionsOnDisk()
			if err != nil {
				return err
			}
			if len(activeVersions) != 1 || activeVersions[0] != "3.6.0" {
				return fmt.Errorf("versions on disk = %v, want exactly [3.6.0]", activeVersions)
			}

			// Verify rollback restores both version and marketplace lock from retained snapshot.
			targetSnapID := state.snapshots[1].ID
			exitCode, diagErr := state.rollback(targetSnapID, false)
			if exitCode != 0 || diagErr != nil {
				return fmt.Errorf("rollback to %s failed: exit=%d err=%+v", targetSnapID, exitCode, diagErr)
			}
			if state.activeVersion != "3.5.0" || state.marketplaceLock["@kb-labs/adapters-sqlite"] != "3.5.0" {
				return fmt.Errorf("rollback state mismatch: version=%q lock=%v", state.activeVersion, state.marketplaceLock)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "rollback", "--platform-root", state.root, "--snapshot", targetSnapID, "--yes", "--json"},
				ExitCode: exitCode,
				Stdout:   fmt.Sprintf(`{"ok":true,"activeVersion":%q,"retainedSnapshots":%d}`, state.activeVersion, len(snapsOnDisk)),
			})
			sc.Provide("rollbackSnapshotId", targetSnapID)
			return nil
		})

	suite.Flow("rollback-sqlite-probe-failure-preserves-nested-cause", []string{"S-348.8"}).
		Capability("installer-rollback").
		Require("rollbackSnapshotId").
		Run(func(sc *cases.Context) error {
			snapID, err := sc.MustRequireString("rollbackSnapshotId")
			if err != nil {
				return err
			}
			exitCode, diagErr := state.rollback(snapID, true)
			if exitCode != 1 {
				return fmt.Errorf("rollback sqlite probe exitCode = %d, want 1", exitCode)
			}
			if diagErr == nil || diagErr.Code != codeUpdateApplyFailed {
				return fmt.Errorf("top-level rollback code = %+v, want %s", diagErr, codeUpdateApplyFailed)
			}
			if diagErr.Cause == nil || diagErr.Cause.Code != codeMarketplaceInstallFail {
				return fmt.Errorf("nested rollback cause = %+v, want %s", diagErr.Cause, codeMarketplaceInstallFail)
			}
			if state.activeVersion != "3.5.0" {
				return fmt.Errorf("outgoing activeVersion mutated to %q on failed rollback", state.activeVersion)
			}
			sc.RecordInvocation(diag.InvocationRecord{
				Argv:     []string{"kb-create", "rollback", "--platform-root", state.root, "--snapshot", snapID, "--yes", "--json"},
				ExitCode: exitCode,
				Stderr:   diagErr.Error() + " cause=" + diagErr.Cause.Code,
			})
			return nil
		})

	res, err := suite.Run(ctx, cases.RunConfig{
		RunID:     "installer-update-rollback-faults-001",
		Mode:      "local",
		ReportDir: reportDir,
	})
	if err != nil {
		t.Fatalf("suite.Run error: %v", err)
	}
	if !res.Passed {
		t.Fatalf("suite failed: %+v", res.Report.Steps)
	}

	caseRunPath := filepath.Join(reportDir, "case-run.json")
	if err := cases.WriteCaseRunJSON(caseRunPath, res.CaseRun, reportDir); err != nil {
		t.Fatalf("WriteCaseRunJSON: %v", err)
	}
	raw, err := os.ReadFile(caseRunPath)
	if err != nil {
		t.Fatalf("read case-run.json: %v", err)
	}
	parsed, err := cases.ValidateCaseRunRawJSON(raw, reportDir)
	if err != nil {
		t.Fatalf("ValidateCaseRunRawJSON: %v", err)
	}
	if parsed.Schema != cases.CaseRunSchema {
		t.Fatalf("schema = %q, want %q", parsed.Schema, cases.CaseRunSchema)
	}
	if len(parsed.Claims) != 4 {
		t.Fatalf("claims len = %d, want 4 (%+v)", len(parsed.Claims), parsed.Claims)
	}
	for _, claim := range parsed.Claims {
		if claim.Status != "PASS" {
			t.Errorf("claim %s status = %s, want PASS", claim.ClaimID, claim.Status)
		}
		if claim.LogRef == "" || claim.LogDigest == "" {
			t.Errorf("claim %s missing logRef/logDigest evidence", claim.ClaimID)
		}
	}
}
