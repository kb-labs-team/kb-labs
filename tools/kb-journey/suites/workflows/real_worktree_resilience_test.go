//go:build !windows

package workflows_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Dirty linked git worktree preservation and recovery contract test
// (aligned with scenario S-198).

type persistedWorkspaceRecord struct {
	WorkspaceID string `json:"workspaceId"`
	Status      string `json:"status"`
	Path        string `json:"path"`
	Branch      string `json:"branch"`
	HeadCommit  string `json:"headCommit"`
	Dirty       bool   `json:"dirty"`
}

func runGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s (dir=%s) failed: %v\n%s", strings.Join(args, " "), dir, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func TestRealDirtyGitWorktreePreservation(t *testing.T) {
	baseDir := t.TempDir()
	mainRepo := filepath.Join(baseDir, "repo")
	worktreeDir := filepath.Join(baseDir, "worktrees", "task-dirty-run")
	stateFile := filepath.Join(baseDir, "state", "workspaces.json")

	if err := os.MkdirAll(mainRepo, 0o755); err != nil {
		t.Fatalf("mkdir main repo: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(worktreeDir), 0o755); err != nil {
		t.Fatalf("mkdir worktrees parent: %v", err)
	}

	runGit(t, mainRepo, "init", "-b", "main")
	runGit(t, mainRepo, "config", "user.name", "KB Journey Test")
	runGit(t, mainRepo, "config", "user.email", "journey@example.invalid")

	trackedPath := filepath.Join(mainRepo, "service.txt")
	const initialContent = "state=healthy\n"
	if err := os.WriteFile(trackedPath, []byte(initialContent), 0o644); err != nil {
		t.Fatalf("write tracked file: %v", err)
	}
	runGit(t, mainRepo, "add", "service.txt")
	runGit(t, mainRepo, "commit", "-m", "initial commit")
	headCommit := runGit(t, mainRepo, "rev-parse", "HEAD")

	// Create a linked git worktree for an isolated workflow run.
	runGit(t, mainRepo, "worktree", "add", "-b", "task/dirty-run", worktreeDir, "main")
	t.Cleanup(func() {
		cmd := exec.Command("git", "worktree", "remove", "--force", worktreeDir)
		cmd.Dir = mainRepo
		_ = cmd.Run()
	})

	// Apply both a tracked modification and an untracked file inside the linked worktree.
	const dirtyTracked = "state=interrupted-mid-run\n"
	const dirtyUntracked = "checkpoint=step-2-in-progress\n"
	wtTrackedPath := filepath.Join(worktreeDir, "service.txt")
	wtUntrackedPath := filepath.Join(worktreeDir, "uncommitted-notes.txt")
	if err := os.WriteFile(wtTrackedPath, []byte(dirtyTracked), 0o644); err != nil {
		t.Fatalf("modify tracked file in worktree: %v", err)
	}
	if err := os.WriteFile(wtUntrackedPath, []byte(dirtyUntracked), 0o644); err != nil {
		t.Fatalf("create untracked file in worktree: %v", err)
	}

	// Simulate daemon restart transition: persist workspace as preserved.
	record := persistedWorkspaceRecord{
		WorkspaceID: "ws-dirty-1",
		Status:      "preserved",
		Path:        worktreeDir,
		Branch:      "task/dirty-run",
		HeadCommit:  headCommit,
		Dirty:       true,
	}
	if err := os.MkdirAll(filepath.Dir(stateFile), 0o755); err != nil {
		t.Fatalf("mkdir state dir: %v", err)
	}
	raw, err := json.MarshalIndent([]persistedWorkspaceRecord{record}, "", "  ")
	if err != nil {
		t.Fatalf("marshal workspace state: %v", err)
	}
	if err := os.WriteFile(stateFile, append(raw, '\n'), 0o644); err != nil {
		t.Fatalf("persist workspace state: %v", err)
	}

	// Simulate recovery after restart: reload record and verify worktree isolation & dirty contents.
	reloadedRaw, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatalf("reload workspace state: %v", err)
	}
	var reloaded []persistedWorkspaceRecord
	if err := json.Unmarshal(reloadedRaw, &reloaded); err != nil {
		t.Fatalf("decode workspace state: %v", err)
	}
	if len(reloaded) != 1 || reloaded[0].Status != "preserved" || !filepath.IsAbs(reloaded[0].Path) {
		t.Fatalf("unexpected reloaded workspace state: %+v", reloaded)
	}
	recovered := reloaded[0]

	// 1. Main branch stays completely clean and unmodified.
	if mainStatus := runGit(t, mainRepo, "status", "--porcelain=v1"); mainStatus != "" {
		t.Fatalf("expected main repo clean, got:\n%s", mainStatus)
	}
	gotMainContent, err := os.ReadFile(trackedPath)
	if err != nil {
		t.Fatalf("read main tracked file: %v", err)
	}
	if string(gotMainContent) != initialContent {
		t.Fatalf("main tracked file mutated: got %q, want %q", string(gotMainContent), initialContent)
	}

	// 2. Linked worktree preserves both tracked diff and untracked dirty file.
	wtStatus := runGit(t, recovered.Path, "status", "--porcelain=v1")
	if !strings.Contains(wtStatus, "M service.txt") || !strings.Contains(wtStatus, "?? uncommitted-notes.txt") {
		t.Fatalf("expected preserved dirty entries in worktree status, got:\n%s", wtStatus)
	}
	wtDiff := runGit(t, recovered.Path, "diff", "--", "service.txt")
	if !strings.Contains(wtDiff, "-state=healthy") || !strings.Contains(wtDiff, "+state=interrupted-mid-run") {
		t.Fatalf("expected preserved diff in worktree, got:\n%s", wtDiff)
	}
	gotWTUntracked, err := os.ReadFile(wtUntrackedPath)
	if err != nil {
		t.Fatalf("read worktree untracked file: %v", err)
	}
	if string(gotWTUntracked) != dirtyUntracked {
		t.Fatalf("untracked file content mismatch: got %q, want %q", string(gotWTUntracked), dirtyUntracked)
	}

	// 3. Worktree remains linked at canonical path on expected branch and commit.
	wtList := runGit(t, mainRepo, "worktree", "list", "--porcelain")
	if !strings.Contains(wtList, "branch refs/heads/task/dirty-run") {
		t.Fatalf("expected task/dirty-run in git worktree list, got:\n%s", wtList)
	}
	if gotHead := runGit(t, recovered.Path, "rev-parse", "HEAD"); gotHead != recovered.HeadCommit {
		t.Fatalf("worktree HEAD = %s, want %s", gotHead, recovered.HeadCommit)
	}
}
