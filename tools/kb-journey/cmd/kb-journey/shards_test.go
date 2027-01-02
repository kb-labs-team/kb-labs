package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/kb-labs/kb-journey/internal/shards"
)

func TestCLIShardsCommands(t *testing.T) {
	shardsPath := filepath.Join("..", "..", "shards.yaml")
	suitesDir := filepath.Join("..", "..", "suites")
	stepsDir := filepath.Join("..", "..", "steps")

	// 1. list-shards --json validates coverage against suites/
	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"list-shards",
		"--shards-file", shardsPath,
		"--suites-dir", suitesDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("list-shards failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var listEnv struct {
		Ok   bool `json:"ok"`
		Data struct {
			Schema string   `json:"schema"`
			Count  int      `json:"count"`
			Names  []string `json:"names"`
		} `json:"data"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &listEnv); err != nil || !listEnv.Ok {
		t.Fatalf("invalid list-shards JSON envelope: %s (err=%v)", stdout.String(), err)
	}
	wantNames := []string{
		"foundation",
		"platform",
		"platform-cli",
		"auth-secured",
		"auth-secured-quotas",
		"marketplace",
		"marketplace-trust",
		"runtime-mcp",
		"runtime-workflows",
		"studio-live-agents",
		"studio-live-ui",
		"studio-live-ui-extended",
		"foreign-repo-smoke",
		"plugin-mind",
		"plugin-commit",
		"plugin-agents",
		"plugin-release",
		"plugin-analytics",
		"plugin-ops",
		"plugin-finops",
		"workspace-harnesses",
	}
	if listEnv.Data.Schema != "kb.journey-shards/v1" || listEnv.Data.Count != len(wantNames) || !reflect.DeepEqual(listEnv.Data.Names, wantNames) {
		t.Fatalf("unexpected list-shards payload: %+v", listEnv.Data)
	}

	// 1b. list-shards --tier plugin filters to plugin shards only
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"list-shards",
		"--shards-file", shardsPath,
		"--suites-dir", suitesDir,
		"--tier", "plugin",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("list-shards --tier plugin failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var pluginEnv struct {
		Ok   bool `json:"ok"`
		Data struct {
			Count int      `json:"count"`
			Names []string `json:"names"`
		} `json:"data"`
	}
	wantPlugins := []string{
		"plugin-mind",
		"plugin-commit",
		"plugin-agents",
		"plugin-release",
		"plugin-analytics",
		"plugin-ops",
		"plugin-finops",
	}
	if err := json.Unmarshal(stdout.Bytes(), &pluginEnv); err != nil || !pluginEnv.Ok || pluginEnv.Data.Count != len(wantPlugins) || !reflect.DeepEqual(pluginEnv.Data.Names, wantPlugins) {
		t.Fatalf("unexpected list-shards --tier plugin payload: %s (err=%v)", stdout.String(), err)
	}

	// 1b2. list-shards --tier harness filters to harness shards only
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"list-shards",
		"--shards-file", shardsPath,
		"--suites-dir", suitesDir,
		"--tier", "harness",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("list-shards --tier harness failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var harnessEnv struct {
		Ok   bool `json:"ok"`
		Data struct {
			Count int      `json:"count"`
			Names []string `json:"names"`
		} `json:"data"`
	}
	wantHarnesses := []string{"workspace-harnesses"}
	if err := json.Unmarshal(stdout.Bytes(), &harnessEnv); err != nil || !harnessEnv.Ok || harnessEnv.Data.Count != len(wantHarnesses) || !reflect.DeepEqual(harnessEnv.Data.Names, wantHarnesses) {
		t.Fatalf("unexpected list-shards --tier harness payload: %s (err=%v)", stdout.String(), err)
	}

	// 1c. invalid --tier fails loudly
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"list-shards", "--shards-file", shardsPath, "--tier", "bogus", "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected list-shards --tier bogus to fail, got ok: %s", stdout.String())
	}

	// 2. validate with --shards-file and full suites coverage
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"validate",
		"--shards-file", shardsPath,
		"--spec", suitesDir,
		"--steps-dir", stepsDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate all shards failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var valAllEnv struct {
		Ok   bool `json:"ok"`
		Data struct {
			ShardCount int `json:"shardCount"`
			Count      int `json:"count"`
		} `json:"data"`
	}
	manifest, err := shards.Load(shardsPath)
	if err != nil {
		t.Fatalf("load shards.yaml: %v", err)
	}
	expectedTotalSpecs := 0
	for _, s := range manifest.Shards {
		expectedTotalSpecs += len(s.Specs)
	}
	if err := json.Unmarshal(stdout.Bytes(), &valAllEnv); err != nil || !valAllEnv.Ok || valAllEnv.Data.ShardCount != len(manifest.Shards) || valAllEnv.Data.Count != expectedTotalSpecs || expectedTotalSpecs < 38 {
		t.Fatalf("unexpected validate-all payload: %s (expected shards=%d specs=%d err=%v)", stdout.String(), len(manifest.Shards), expectedTotalSpecs, err)
	}

	// 3. validate filtered to a single shard
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{
		"validate",
		"--shards-file", shardsPath,
		"--spec", suitesDir,
		"--steps-dir", stepsDir,
		"--shard", "platform",
		"--json",
	}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate --shard platform failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var valShardEnv struct {
		Ok   bool `json:"ok"`
		Data struct {
			Shard string `json:"shard"`
			Count int    `json:"count"`
		} `json:"data"`
	}
	expectedPlatformSpecs := 0
	for _, s := range manifest.Shards {
		if s.Name == "platform" {
			expectedPlatformSpecs = len(s.Specs)
		}
	}
	if err := json.Unmarshal(stdout.Bytes(), &valShardEnv); err != nil || !valShardEnv.Ok || valShardEnv.Data.Shard != "platform" || valShardEnv.Data.Count != expectedPlatformSpecs {
		t.Fatalf("unexpected validate --shard platform payload: %s (expected=%d err=%v)", stdout.String(), expectedPlatformSpecs, err)
	}

	// 4. Unknown shard fails loudly for both validate and run
	for _, sub := range []string{"validate", "run"} {
		stdout.Reset()
		stderr.Reset()
		status = executeForTest([]string{sub, "--shards-file", shardsPath, "--shard", "does-not-exist", "--json"}, &stdout, &stderr)
		if status.Code() == 0 {
			t.Fatalf("expected %s --shard does-not-exist to fail, got ok: %s", sub, stdout.String())
		}
		combined := stdout.String() + stderr.String()
		if !strings.Contains(combined, "does-not-exist") {
			t.Fatalf("expected %s error to mention unknown shard name, got: %s", sub, combined)
		}
	}

	// 5. Missing --shards-file with --shard fails loudly
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--shard", "platform", "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected validate --shard without --shards-file to fail")
	}

	// 6. Conflicting --spec and --shard fails loudly for run
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"run", "--shards-file", shardsPath, "--spec", "foo.journey.yaml", "--shard", "platform", "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected run with both --spec and --shard to fail")
	}

	// 7. Coverage failure detected by validate --shards-file --spec <dir>
	tmp := t.TempDir()
	tmpSuites := filepath.Join(tmp, "suites", "a")
	if err := os.MkdirAll(tmpSuites, 0o755); err != nil {
		t.Fatal(err)
	}
	specContent := "schema: kb.journey-spec/v1\nname: one\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: write\n        fs: {op: write, path: ok.txt, content: hi}\n"
	_ = os.WriteFile(filepath.Join(tmpSuites, "one.journey.yaml"), []byte(specContent), 0o600)
	_ = os.WriteFile(filepath.Join(tmpSuites, "orphan.journey.yaml"), []byte(specContent), 0o600)
	tmpManifest := filepath.Join(tmp, "shards.yaml")
	_ = os.WriteFile(tmpManifest, []byte("schema: kb.journey-shards/v1\nshards:\n  - name: only\n    specs: [suites/a/one.journey.yaml]\n"), 0o600)

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--shards-file", tmpManifest, "--spec", filepath.Join(tmp, "suites"), "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected validate with orphan spec to fail")
	}
}

func TestCLIShardFailureSurfacesSpecErrorAndWritesShardErrorsJSON(t *testing.T) {
	tmp := t.TempDir()
	specPath := filepath.Join(tmp, "suites", "broken.journey.yaml")
	if err := os.MkdirAll(filepath.Dir(specPath), 0o755); err != nil {
		t.Fatal(err)
	}
	specContent := "schema: kb.journey-spec/v1\nname: broken-spec\nvars:\n  missing: \"${{ env.KB_DEFINITELY_MISSING_JOURNEY_VAR }}\"\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: write\n        fs: {action: write, path: ok.txt, content: hi}\n"
	if err := os.WriteFile(specPath, []byte(specContent), 0o600); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(tmp, "shards.yaml")
	if err := os.WriteFile(manifestPath, []byte("schema: kb.journey-shards/v1\nshards:\n  - name: broken\n    specs: [suites/broken.journey.yaml]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reportDir := filepath.Join(tmp, "reports")
	var stdout, stderr bytes.Buffer
	status := executeForTest([]string{
		"run",
		"--shards-file", manifestPath,
		"--shard", "broken",
		"--report-dir", reportDir,
		"--json",
	}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected run --shard broken to fail")
	}
	combined := stdout.String() + stderr.String()
	if !strings.Contains(combined, "KB_DEFINITELY_MISSING_JOURNEY_VAR") {
		t.Fatalf("expected shard failure output to include missing env var error, got: %s", combined)
	}
	raw, err := os.ReadFile(filepath.Join(reportDir, "shard-errors.json"))
	if err != nil {
		t.Fatalf("expected shard-errors.json written: %v", err)
	}
	if !strings.Contains(string(raw), "KB_DEFINITELY_MISSING_JOURNEY_VAR") {
		t.Fatalf("expected shard-errors.json to include missing env var error, got: %s", string(raw))
	}
}
