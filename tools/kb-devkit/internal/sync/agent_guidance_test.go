package sync

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
)

const guidanceConfig = `{"claude":{"sample":{"paths":["docs/**"]}},"claudeInstructionDirs":["infra/devkit"]}`
const canonicalSkill = "---\nname: sample\ndescription: Sample skill.\nargument-hint: query\nuser-invocable: false\ndisable-model-invocation: true\nallowed-tools: [Read, Grep]\n---\n\n# Sample\n"

func setupGuidanceRoot(t *testing.T, cfg string) string {
	t.Helper()
	root := t.TempDir()
	writeSyncFile(t, filepath.Join(root, ".agents", "skill-sync.json"), cfg)
	writeSyncFile(t, filepath.Join(root, ".agents", "skills", "sample", "SKILL.md"), canonicalSkill)
	writeSyncFile(t, filepath.Join(root, "AGENTS.md"), "shared rules")
	writeSyncFile(t, filepath.Join(root, "infra", "devkit", "AGENTS.md"), "scoped rules")
	return root
}

func guidanceSource() config.SyncSource {
	return config.SyncSource{Type: "agent-guidance", Path: ".agents/skill-sync.json"}
}

func guidanceTarget() config.SyncTarget {
	return config.SyncTarget{Source: "guidance", To: "."}
}

// case: S-334.1
func TestApplyAgentGuidanceGeneratesAdaptersAndIsIdempotent(t *testing.T) {
	root := setupGuidanceRoot(t, guidanceConfig)
	s := &Syncer{root: root}
	result, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{})
	if err != nil {
		t.Fatalf("applyAgentGuidance: %v", err)
	}
	if len(result.Created) != 3 {
		t.Fatalf("created = %#v, want root shim, scoped shim, skill wrapper", result.Created)
	}
	rootShim, err := os.ReadFile(filepath.Join(root, "CLAUDE.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rootShim), "@AGENTS.md") {
		t.Fatalf("root CLAUDE.md = %q", rootShim)
	}
	wrapper, err := os.ReadFile(filepath.Join(root, ".claude", "skills", "sample", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"name: sample", "description: Sample skill.", "argument-hint: query", "user-invocable: false", "disable-model-invocation: true", "allowed-tools:", "- Read", "- Grep", "paths:", "docs/**", "../../../.agents/skills/sample/SKILL.md", "$ARGUMENTS"} {
		if !strings.Contains(string(wrapper), want) {
			t.Errorf("skill wrapper missing %q:\n%s", want, wrapper)
		}
	}
	second, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{})
	if err != nil {
		t.Fatalf("second apply: %v", err)
	}
	if len(second.Created)+len(second.Updated) != 0 {
		t.Fatalf("second apply changed current outputs: %+v", second)
	}
}

// case: S-334.2
func TestApplyAgentGuidanceCheckReportsDriftWithoutWriting(t *testing.T) {
	root := setupGuidanceRoot(t, guidanceConfig)
	s := &Syncer{root: root}
	result, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{Check: true})
	if err != nil {
		t.Fatalf("check: %v", err)
	}
	if len(result.Drifted) != 3 {
		t.Fatalf("drifted = %#v, want 3 missing outputs", result.Drifted)
	}
	if _, err := os.Stat(filepath.Join(root, "CLAUDE.md")); !os.IsNotExist(err) {
		t.Fatalf("check wrote root CLAUDE.md; stat error = %v", err)
	}
	if _, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{}); err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(root, ".claude", "skills", "sample", "SKILL.md")
	previous, err := os.ReadFile(wrapper)
	if err != nil {
		t.Fatal(err)
	}
	writeSyncFile(t, wrapper, strings.ReplaceAll(string(previous), "\n", "\r\n"))
	result, err = s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{Check: true})
	if err != nil || len(result.Drifted) != 0 {
		t.Fatalf("check with CRLF output = %#v, %v", result.Drifted, err)
	}
	writeSyncFile(t, filepath.Join(root, ".agents", "skills", "sample", "SKILL.md"), strings.Replace(canonicalSkill, "Sample skill.", "Updated guidance.", 1))
	result, err = s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{Check: true})
	if err != nil || len(result.Drifted) != 1 || result.Drifted[0] != wrapper {
		t.Fatalf("check after description edit = %#v, %v", result.Drifted, err)
	}
}

func TestApplyAgentGuidanceRejectsUnownedOutputsBeforeWriting(t *testing.T) {
	root := setupGuidanceRoot(t, guidanceConfig)
	writeSyncFile(t, filepath.Join(root, ".claude", "skills", "sample", "SKILL.md"), "handwritten")
	s := &Syncer{root: root}
	if _, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{}); err == nil || !strings.Contains(err.Error(), "unowned") {
		t.Fatalf("apply error = %v, want unowned output refusal", err)
	}
	if _, err := os.Stat(filepath.Join(root, "CLAUDE.md")); !os.IsNotExist(err) {
		t.Fatalf("partial root CLAUDE.md write; stat error = %v", err)
	}
}

func TestApplyAgentGuidanceRejectsSymlinkedOutputPath(t *testing.T) {
	root := setupGuidanceRoot(t, guidanceConfig)
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, ".claude", "skills")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	s := &Syncer{root: root}
	if _, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{}); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("apply error = %v, want symlink refusal", err)
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatalf("outside dir changed: entries=%v err=%v", entries, err)
	}
}

// case: S-334.4
func TestApplyAgentGuidanceCopiesCanonicalDevkitAssetWithHashAdoption(t *testing.T) {
	root := setupGuidanceRoot(t, `{"claude":{}}`)
	destRel := "infra/devkit/assets/claude/skills/sample/SKILL.md"
	destination := filepath.Join(root, filepath.FromSlash(destRel))
	old := []byte("---\nname: sample\ndescription: Old text\n---\n\n# Old\n")
	writeSyncFile(t, destination, string(old))
	digest := fmt.Sprintf("%x", sha256.Sum256(old))
	writeSyncFile(t, filepath.Join(root, ".agents", "skill-sync.json"), fmt.Sprintf(`{"claude":{},"claudeAssetSkills":["sample"],"adopt":{"%s":"%s"}}`, destRel, digest))
	s := &Syncer{root: root}
	if _, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{}); err != nil {
		t.Fatalf("apply with exact adoption hash: %v", err)
	}
	content, err := os.ReadFile(destination)
	if err != nil || !isAgentGuidanceOwned(content) || !strings.Contains(string(content), "description: Sample skill.") {
		t.Fatalf("asset was not synchronized and marked: %q, %v", content, err)
	}
}

// case: S-334.4
func TestApplyAgentGuidanceRejectsChangedAdoptionTarget(t *testing.T) {
	root := setupGuidanceRoot(t, `{"claude":{}}`)
	destRel := "infra/devkit/assets/claude/skills/sample/SKILL.md"
	destination := filepath.Join(root, filepath.FromSlash(destRel))
	old := []byte("managed elsewhere")
	writeSyncFile(t, destination, string(old))
	digest := fmt.Sprintf("%x", sha256.Sum256(old))
	writeSyncFile(t, filepath.Join(root, ".agents", "skill-sync.json"), fmt.Sprintf(`{"claude":{},"claudeAssetSkills":["sample"],"adopt":{"%s":"%s"}}`, destRel, digest))
	writeSyncFile(t, destination, string(append(old, []byte(" changed")...)))
	if _, err := (&Syncer{root: root}).applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{}); err == nil || !strings.Contains(err.Error(), "unowned") {
		t.Fatalf("apply error = %v, want changed adoption target refusal", err)
	}
}

// case: S-334.3
func TestApplyAgentGuidanceRemovesOnlyOwnedStaleSkillWrappers(t *testing.T) {
	root := setupGuidanceRoot(t, `{"claude":{}}`)
	stalePath := filepath.Join(root, ".claude", "skills", "old", "SKILL.md")
	writeSyncFile(t, stalePath, "---\nname: old\ndescription: old skill\n---\n<!-- generated by kb-devkit sync --source agent-guidance; do not edit -->\nold wrapper\n")
	personalPath := filepath.Join(root, ".claude", "skills", "personal", "SKILL.md")
	writeSyncFile(t, personalPath, "handwritten skill")
	manualPreamblePath := filepath.Join(root, ".claude", "skills", "manual-preamble", "SKILL.md")
	writeSyncFile(t, manualPreamblePath, "local notes\n<!-- generated by kb-devkit sync --source agent-guidance; do not edit -->\nold wrapper")
	s := &Syncer{root: root}
	check, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{Check: true})
	if err != nil || len(check.Drifted) != 2 || check.Drifted[1] != stalePath {
		t.Fatalf("check should report the missing shim and stale wrapper: %#v, %v", check.Drifted, err)
	}
	preview, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{DryRun: true})
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	if len(preview.Removed) != 1 || preview.Removed[0] != stalePath {
		t.Fatalf("dry-run removed = %#v", preview.Removed)
	}
	if _, err := os.Stat(stalePath); err != nil {
		t.Fatalf("dry run removed stale file: %v", err)
	}
	result, err := s.applyAgentGuidance(guidanceSource(), guidanceTarget(), Options{})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(result.Removed) != 1 {
		t.Fatalf("removed = %#v", result.Removed)
	}
	if _, err := os.Stat(personalPath); err != nil {
		t.Fatalf("personal skill was removed: %v", err)
	}
	if _, err := os.Stat(manualPreamblePath); err != nil {
		t.Fatalf("unowned preamble skill was removed: %v", err)
	}
}
