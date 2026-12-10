package cmd

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// case: S-334.2
func TestAgentGuidanceSyncCLI(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	writeRunFixture(t, filepath.Join(root, "devkit.yaml"), `schemaVersion: 2
workspace:
  discovery: ["packages/*"]
sync:
  sources:
    agent-guidance:
      type: agent-guidance
      path: .agents/skill-sync.json
  targets:
    - source: agent-guidance
      to: .
`)
	writeRunFixture(t, filepath.Join(root, "AGENTS.md"), "# Shared\n")
	writeRunFixture(t, filepath.Join(root, ".agents/skill-sync.json"), `{"claude":{}}`)
	binary := filepath.Join(t.TempDir(), "kb-devkit")
	build := exec.Command("go", "build", "-o", binary, ".")
	build.Dir = ".."
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build kb-devkit: %v\n%s", err, output)
	}

	run := func(args ...string) (string, error) {
		t.Helper()
		command := exec.Command(binary, append([]string{"sync", "--source", "agent-guidance"}, args...)...)
		command.Dir = root
		command.Env = append(os.Environ(), "HOME="+root, "NO_COLOR=1", "TERM=dumb")
		output, err := command.CombinedOutput()
		return string(output), err
	}
	destination := filepath.Join(root, "CLAUDE.md")
	if output, err := run("--check", "--verbose"); err == nil || !strings.Contains(output, destination) {
		t.Fatalf("expected a nonzero check with the missing path, got %v\n%s", err, output)
	}
	if _, err := os.Stat(destination); !os.IsNotExist(err) {
		t.Fatalf("drift check must leave the missing output untouched, got %v", err)
	}
	output, err := run("--check", "--json")
	if err == nil {
		t.Fatalf("expected a nonzero JSON check, got %s", output)
	}
	var response struct {
		Data struct {
			Drifted []string `json:"drifted"`
		} `json:"data"`
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(output), &response); err != nil {
		t.Fatalf("decode sync response: %v\n%s", err, output)
	}
	if response.Error.Code != "KB_RUNTIME_COMMAND_FAILED" || len(response.Data.Drifted) != 1 || response.Data.Drifted[0] != destination {
		t.Fatalf("expected diagnostic with the missing file, got %s", output)
	}
	if output, err := run(); err != nil {
		t.Fatalf("apply sync: %v\n%s", err, output)
	}
	if content, err := os.ReadFile(destination); err != nil || !strings.Contains(string(content), "@AGENTS.md") {
		t.Fatalf("expected generated AGENTS import, got %q (%v)", content, err)
	}
	if output, err := run("--check"); err != nil {
		t.Fatalf("check synchronized workspace: %v\n%s", err, output)
	}
}
