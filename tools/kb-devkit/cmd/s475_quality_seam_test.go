package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
)

func buildS475DevkitBinary(t *testing.T) string {
	t.Helper()
	_, sourceFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("could not locate test source")
	}
	moduleDir := filepath.Clean(filepath.Join(filepath.Dir(sourceFile), ".."))
	tempDir := t.TempDir()
	if realTemp, err := filepath.EvalSymlinks(tempDir); err == nil {
		tempDir = realTemp
	}
	binary := filepath.Join(tempDir, "kb-devkit")
	build := exec.Command("go", "build", "-o", binary, ".")
	build.Dir = moduleDir
	build.Env = append(isolatedCheckEnv(t, tempDir), "GOTELEMETRY=off")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build kb-devkit: %v\n%s", err, output)
	}
	return binary
}

func newS475WorkspaceDir(t *testing.T) string {
	t.Helper()
	raw := t.TempDir()
	resolved, err := filepath.EvalSymlinks(raw)
	if err != nil {
		t.Fatalf("eval symlinks %s: %v", raw, err)
	}
	return resolved
}

func runS475Devkit(t *testing.T, binary, workDir string, args ...string) (int, []byte, []byte) {
	t.Helper()
	home := newS475WorkspaceDir(t)
	command := exec.Command(binary, args...)
	command.Dir = workDir
	command.Env = append(isolatedCheckEnv(t, home), "GOTELEMETRY=off")

	var stdoutBuf, stderrBuf bytes.Buffer
	command.Stdout = &stdoutBuf
	command.Stderr = &stderrBuf

	err := command.Run()
	if err == nil {
		return 0, stdoutBuf.Bytes(), stderrBuf.Bytes()
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), stdoutBuf.Bytes(), stderrBuf.Bytes()
	}
	t.Fatalf("execute kb-devkit %v: %v\nstdout: %s\nstderr: %s", args, err, stdoutBuf.String(), stderrBuf.String())
	return -1, nil, nil
}

func writeS475File(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", full, err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", full, err)
	}
}

type s475ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Hint    string `json:"hint"`
}

func assertS475ViolationsError(t *testing.T, label string, code int, envOK bool, errPayload s475ErrorPayload, stdout, stderr []byte) {
	t.Helper()
	if code != 1 {
		t.Fatalf("%s exit = %d, want exact 1\nstdout: %s\nstderr: %s", label, code, string(stdout), string(stderr))
	}
	if envOK {
		t.Fatalf("%s outer ok = true, want false\nstdout: %s\nstderr: %s", label, string(stdout), string(stderr))
	}
	if errPayload.Code != "KB_DEVKIT_STANDARDS_VIOLATIONS" {
		t.Fatalf("%s error.code = %q, want %q\nstdout: %s\nstderr: %s", label, errPayload.Code, "KB_DEVKIT_STANDARDS_VIOLATIONS", string(stdout), string(stderr))
	}
	if strings.TrimSpace(errPayload.Message) == "" {
		t.Fatalf("%s error.message is empty\nstdout: %s\nstderr: %s", label, string(stdout), string(stderr))
	}
	if strings.TrimSpace(errPayload.Hint) == "" {
		t.Fatalf("%s error.hint is empty\nstdout: %s\nstderr: %s", label, string(stdout), string(stderr))
	}
}

// case: S-475.1
func TestDepsJSONEmitsDeterministicGraphAndDataOnCircularExit1(t *testing.T) {
	binary := buildS475DevkitBinary(t)
	root := newS475WorkspaceDir(t)

	writeS475File(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writeS475File(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  categories:
    core:
      match: ["packages/core"]
      language: typescript
      preset: core-preset
    ui:
      match: ["packages/ui"]
      language: typescript
      preset: ui-preset
    apps:
      match: ["packages/app"]
      language: typescript
      preset: app-preset
presets:
  core-preset:
    language: typescript
    dependencies:
      check_circular: true
      forbidden_deps: ["@acme/ui", "@acme/app"]
  ui-preset:
    language: typescript
    dependencies:
      check_circular: true
      allowed_deps: ["@acme/core"]
      allowed_kb_deps: ["@kb-labs/sdk"]
      forbidden_imports: ["node:*"]
      isolate_peers: true
  app-preset:
    language: typescript
    dependencies:
      check_circular: true
      allowed_deps: ["@acme/core", "@acme/ui"]
`)

	writeS475File(t, root, "packages/core/package.json", `{"name":"@acme/core","dependencies":{"zod":"^3.0.0"}}`)
	writeS475File(t, root, "packages/ui/package.json", `{"name":"@acme/ui","dependencies":{"@acme/core":"workspace:*"}}`)
	writeS475File(t, root, "packages/app/package.json", `{"name":"@acme/app","dependencies":{"@acme/core":"workspace:*","@acme/ui":"workspace:*"}}`)

	cfgFile := filepath.Join(root, "devkit.yaml")

	type parsedGraph struct {
		OK            bool     `json:"ok"`
		WorkspaceRoot string   `json:"workspaceRoot"`
		Categories    []string `json:"categories"`
		Packages      []struct {
			Name          string   `json:"name"`
			Dir           string   `json:"dir"`
			RelPath       string   `json:"relPath"`
			Category      string   `json:"category"`
			Preset        string   `json:"preset"`
			Language      string   `json:"language"`
			InternalDeps  []string `json:"internalDeps"`
			BoundaryRules struct {
				AllowedDeps      []string `json:"allowedDeps"`
				ForbiddenDeps    []string `json:"forbiddenDeps"`
				AllowedImports   []string `json:"allowedImports"`
				ForbiddenImports []string `json:"forbiddenImports"`
				IsolatePeers     bool     `json:"isolatePeers"`
			} `json:"boundaryRules"`
		} `json:"packages"`
		Edges []struct {
			From string `json:"from"`
			To   string `json:"to"`
		} `json:"edges"`
		Circles map[string][]struct {
			Check   string `json:"check"`
			Message string `json:"message"`
		} `json:"circles"`
	}

	formatEdges := func(edges []struct {
		From string `json:"from"`
		To   string `json:"to"`
	}) []string {
		pairs := make([]string, 0, len(edges))
		for _, edge := range edges {
			pairs = append(pairs, edge.From+"->"+edge.To)
		}
		sort.Strings(pairs)
		return pairs
	}

	// 1. Clean graph: deps --json exits 0 with deterministic graph payload and exact edges.
	code, cleanOut, cleanErr := runS475Devkit(t, binary, root, "--config", cfgFile, "deps", "--json")
	if code != 0 {
		t.Fatalf("clean deps --json exit = %d, want 0\nstdout: %s\nstderr: %s", code, string(cleanOut), string(cleanErr))
	}

	var cleanEnv struct {
		OK   bool        `json:"ok"`
		Data parsedGraph `json:"data"`
	}
	if err := json.Unmarshal(cleanOut, &cleanEnv); err != nil {
		t.Fatalf("unmarshal clean deps --json: %v\nstdout: %s\nstderr: %s", err, string(cleanOut), string(cleanErr))
	}
	if !cleanEnv.OK || !cleanEnv.Data.OK {
		t.Fatalf("clean deps --json ok = (%v, %v), want (true, true)\nstdout: %s\nstderr: %s", cleanEnv.OK, cleanEnv.Data.OK, string(cleanOut), string(cleanErr))
	}
	if len(cleanEnv.Data.Categories) != 3 || cleanEnv.Data.Categories[0] != "core" || cleanEnv.Data.Categories[1] != "ui" || cleanEnv.Data.Categories[2] != "apps" {
		t.Fatalf("categories = %#v, want [core ui apps]", cleanEnv.Data.Categories)
	}
	if len(cleanEnv.Data.Packages) != 3 {
		t.Fatalf("packages = %#v, want 3 packages", cleanEnv.Data.Packages)
	}
	if cleanEnv.Data.Packages[0].Name != "@acme/app" || cleanEnv.Data.Packages[1].Name != "@acme/core" || cleanEnv.Data.Packages[2].Name != "@acme/ui" {
		t.Fatalf("packages order = [%s, %s, %s], want [@acme/app, @acme/core, @acme/ui]",
			cleanEnv.Data.Packages[0].Name, cleanEnv.Data.Packages[1].Name, cleanEnv.Data.Packages[2].Name)
	}
	uiPkg := cleanEnv.Data.Packages[2]
	if uiPkg.RelPath != "packages/ui" || !uiPkg.BoundaryRules.IsolatePeers {
		t.Fatalf("uiPkg = %#v, want relPath=packages/ui and isolatePeers=true", uiPkg)
	}
	if len(uiPkg.BoundaryRules.AllowedDeps) != 2 || uiPkg.BoundaryRules.AllowedDeps[0] != "@acme/core" || uiPkg.BoundaryRules.AllowedDeps[1] != "@kb-labs/sdk" {
		t.Fatalf("uiPkg.BoundaryRules.AllowedDeps = %#v, want merged [@acme/core @kb-labs/sdk]", uiPkg.BoundaryRules.AllowedDeps)
	}

	gotCleanEdges := formatEdges(cleanEnv.Data.Edges)
	wantCleanEdges := []string{
		"@acme/app->@acme/core",
		"@acme/app->@acme/ui",
		"@acme/ui->@acme/core",
	}
	if strings.Join(gotCleanEdges, ",") != strings.Join(wantCleanEdges, ",") {
		t.Fatalf("clean edges = %v, want exact %v", gotCleanEdges, wantCleanEdges)
	}
	if cleanEnv.Data.Circles == nil || len(cleanEnv.Data.Circles) != 0 {
		t.Fatalf("circles = %#v, want non-nil empty map", cleanEnv.Data.Circles)
	}

	// 2. Introduce cycle: @acme/ui -> @acme/app and @acme/app -> @acme/ui
	writeS475File(t, root, "packages/ui/package.json", `{"name":"@acme/ui","dependencies":{"@acme/core":"workspace:*","@acme/app":"workspace:*"}}`)

	code, inspectCycleOut, inspectCycleErr := runS475Devkit(t, binary, root, "--config", cfgFile, "deps", "--json")
	if code != 0 {
		t.Fatalf("inspect deps --json on circular workspace exit = %d, want 0\nstdout: %s\nstderr: %s", code, string(inspectCycleOut), string(inspectCycleErr))
	}
	var inspectEnv struct {
		OK   bool        `json:"ok"`
		Data parsedGraph `json:"data"`
	}
	if err := json.Unmarshal(inspectCycleOut, &inspectEnv); err != nil {
		t.Fatalf("unmarshal inspect deps --json: %v\nstdout: %s\nstderr: %s", err, string(inspectCycleOut), string(inspectCycleErr))
	}
	if !inspectEnv.OK || inspectEnv.Data.OK || len(inspectEnv.Data.Circles) != 2 {
		t.Fatalf("inspect deps --json = %#v, want envelope ok=true, data.ok=false, 2 circle entries", inspectEnv)
	}
	if len(inspectEnv.Data.Circles["@acme/app"]) == 0 || len(inspectEnv.Data.Circles["@acme/ui"]) == 0 {
		t.Fatalf("inspect deps --json circle keys = %#v, want entries for @acme/app and @acme/ui", inspectEnv.Data.Circles)
	}
	gotCycleEdges := formatEdges(inspectEnv.Data.Edges)
	wantCycleEdges := []string{
		"@acme/app->@acme/core",
		"@acme/app->@acme/ui",
		"@acme/ui->@acme/app",
		"@acme/ui->@acme/core",
	}
	if strings.Join(gotCycleEdges, ",") != strings.Join(wantCycleEdges, ",") {
		t.Fatalf("cycle edges = %v, want exact %v", gotCycleEdges, wantCycleEdges)
	}

	// 3. With --circular: deps --circular --json exits exact 1 AND still emits full data payload!
	code, circularFailOut, circularFailErr := runS475Devkit(t, binary, root, "--config", cfgFile, "deps", "--circular", "--json")
	var circularFailEnv struct {
		OK    bool             `json:"ok"`
		Data  *parsedGraph     `json:"data"`
		Error s475ErrorPayload `json:"error"`
	}
	if err := json.Unmarshal(circularFailOut, &circularFailEnv); err != nil {
		t.Fatalf("unmarshal deps --circular --json failure: %v\nstdout: %s\nstderr: %s", err, string(circularFailOut), string(circularFailErr))
	}
	assertS475ViolationsError(t, "deps --circular --json", code, circularFailEnv.OK, circularFailEnv.Error, circularFailOut, circularFailErr)
	if circularFailEnv.Data == nil || circularFailEnv.Data.OK || len(circularFailEnv.Data.Packages) != 3 || len(circularFailEnv.Data.Circles) != 2 {
		t.Fatalf("deps --circular --json data = %#v, want data.ok=false with 3 packages and 2 circle entries\nstdout: %s", circularFailEnv.Data, string(circularFailOut))
	}
}

// case: S-475.1
func TestStatsJSONAlwaysEmitsDataOnViolationsExit1(t *testing.T) {
	binary := buildS475DevkitBinary(t)

	type parsedStatsWire struct {
		OK      bool   `json:"ok"`
		Score   int    `json:"score"`
		Grade   string `json:"grade"`
		Summary struct {
			Total         int `json:"total"`
			Healthy       int `json:"healthy"`
			Warning       int `json:"warning"`
			Error         int `json:"error"`
			TotalErrors   int `json:"total_errors"`
			TotalWarnings int `json:"total_warnings"`
		} `json:"summary"`
		ByCategory map[string]struct {
			Total   int    `json:"total"`
			Healthy int    `json:"healthy"`
			Issues  int    `json:"issues"`
			Grade   string `json:"grade"`
		} `json:"by_category"`
		IssuesByType map[string]struct {
			Check    string `json:"check"`
			Errors   int    `json:"errors"`
			Warnings int    `json:"warnings"`
			Packages int    `json:"packages"`
		} `json:"issues_by_type"`
	}

	t.Run("clean_workspace_exits_0_with_exact_counts", func(t *testing.T) {
		root := newS475WorkspaceDir(t)
		writeS475File(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
		writeS475File(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  categories:
    libs:
      match: ["packages/*"]
      language: typescript
      preset: strict-lib
presets:
  strict-lib:
    language: typescript
    structure:
      required_files: ["README.md"]
`)
		writeS475File(t, root, "packages/lib-a/package.json", `{"name":"@acme/lib-a"}`)
		writeS475File(t, root, "packages/lib-a/README.md", "# lib-a\n")
		writeS475File(t, root, "packages/lib-b/package.json", `{"name":"@acme/lib-b"}`)
		writeS475File(t, root, "packages/lib-b/README.md", "# lib-b\n")

		cfgFile := filepath.Join(root, "devkit.yaml")
		code, out, errOut := runS475Devkit(t, binary, root, "--config", cfgFile, "stats", "--json")
		if code != 0 {
			t.Fatalf("clean stats --json exit = %d, want 0\nstdout: %s\nstderr: %s", code, string(out), string(errOut))
		}

		var env struct {
			OK   bool             `json:"ok"`
			Data *parsedStatsWire `json:"data"`
		}
		if err := json.Unmarshal(out, &env); err != nil {
			t.Fatalf("unmarshal clean stats --json: %v\nstdout: %s\nstderr: %s", err, string(out), string(errOut))
		}
		if !env.OK || env.Data == nil || !env.Data.OK {
			t.Fatalf("clean stats --json ok = (%v, %#v), want (true, data.ok=true)\nstdout: %s", env.OK, env.Data, string(out))
		}
		libsCat, ok := env.Data.ByCategory["libs"]
		if !ok || libsCat.Total != 2 || libsCat.Healthy != 2 || libsCat.Issues != 0 {
			t.Fatalf("clean stats by_category[libs] = %#v, want total=2 healthy=2 issues=0", libsCat)
		}
		if env.Data.Summary.Error != 0 || env.Data.Summary.Warning != 0 || env.Data.Summary.TotalErrors != 0 || env.Data.Summary.TotalWarnings != 0 {
			t.Fatalf("clean stats summary = %#v, want zero errors and zero warnings", env.Data.Summary)
		}
	})

	t.Run("unhealthy_workspace_exits_1_with_data_and_error_envelope", func(t *testing.T) {
		root := newS475WorkspaceDir(t)
		writeS475File(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
		writeS475File(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  categories:
    libs:
      match: ["packages/*"]
      language: typescript
      preset: strict-lib
presets:
  strict-lib:
    language: typescript
    structure:
      required_files: ["README.md"]
`)
		writeS475File(t, root, "packages/healthy/package.json", `{"name":"@acme/healthy"}`)
		writeS475File(t, root, "packages/healthy/README.md", "# healthy\n")
		// Missing README.md causes structure error -> data.ok == false and exit 1.
		writeS475File(t, root, "packages/broken/package.json", `{"name":"@acme/broken"}`)

		cfgFile := filepath.Join(root, "devkit.yaml")
		code, out, errOut := runS475Devkit(t, binary, root, "--config", cfgFile, "stats", "--json")

		var env struct {
			OK    bool             `json:"ok"`
			Data  *parsedStatsWire `json:"data"`
			Error s475ErrorPayload `json:"error"`
		}
		if err := json.Unmarshal(out, &env); err != nil {
			t.Fatalf("unmarshal unhealthy stats --json: %v\nstdout: %s\nstderr: %s", err, string(out), string(errOut))
		}
		assertS475ViolationsError(t, "unhealthy stats --json", code, env.OK, env.Error, out, errOut)
		if env.Data == nil || env.Data.OK {
			t.Fatalf("stats --json dropped or misreported data payload on exit 1: %#v\nstdout: %s", env.Data, string(out))
		}
		libsCat := env.Data.ByCategory["libs"]
		if libsCat.Total != 2 || libsCat.Healthy != 1 || libsCat.Issues != 1 {
			t.Fatalf("unhealthy stats by_category[libs] = %#v, want total=2 healthy=1 issues=1", libsCat)
		}
		if env.Data.Summary.Error != 1 || env.Data.Summary.TotalErrors != 1 || env.Data.Summary.TotalWarnings != 0 {
			t.Fatalf("unhealthy stats summary = %#v, want error=1 total_errors=1 total_warnings=0", env.Data.Summary)
		}
		structIssues := env.Data.IssuesByType["structure"]
		if structIssues.Errors != 1 || structIssues.Packages != 1 {
			t.Fatalf("unhealthy stats issues_by_type[structure] = %#v, want errors=1 packages=1", structIssues)
		}
	})
}

// case: S-475.1
func TestCheckFastAndPackageOnlySkipSlowAndRequiresBuildCustomChecks(t *testing.T) {
	binary := buildS475DevkitBinary(t)

	t.Run("package_only_and_fast_custom_checks_with_isolate_peers", func(t *testing.T) {
		root := newS475WorkspaceDir(t)

		writeS475File(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
		writeS475File(t, root, "devkit.yaml", `schemaVersion: 2
workspace:
  categories:
    features:
      match: ["packages/*"]
      language: typescript
      preset: feature-preset
presets:
  feature-preset:
    language: typescript
    dependencies:
      isolate_peers: true
custom_checks:
  - name: fast-ws-check
    fast: true
    scope: workspace
    on: [check]
    run: >-
      touch fast-ws.ran; printf '{"issues":[]}' > "$KB_DEVKIT_CHECK_RESULT_FILE"
  - name: fast-pkg-check
    fast: true
    scope: package
    on: [check]
    run: >-
      touch "fast-pkg-${KB_DEVKIT_PACKAGE_REL##*/}.ran"; printf '{"issues":[]}' > "$KB_DEVKIT_CHECK_RESULT_FILE"
  - name: requires-build-marked-fast
    fast: true
    requires_build: ["@acme/pkg-a"]
    scope: workspace
    on: [check]
    run: >-
      touch requires-build.ran; printf '{"issues":[{"check":"requires-build-marked-fast","severity":"error","message":"should not run in fast mode"}]}' > "$KB_DEVKIT_CHECK_RESULT_FILE"
  - name: heavy-slow-suite
    scope: workspace
    on: [check]
    run: >-
      touch heavy.ran; printf '{"issues":[{"check":"heavy-slow-suite","severity":"error","message":"should not run in fast mode"}]}' > "$KB_DEVKIT_CHECK_RESULT_FILE"
`)
		// pkg-a is clean; pkg-b violates isolate_peers by depending on sibling pkg-a!
		writeS475File(t, root, "packages/pkg-a/package.json", `{"name":"@acme/pkg-a"}`)
		writeS475File(t, root, "packages/pkg-b/package.json", `{"name":"@acme/pkg-b","dependencies":{"@acme/pkg-a":"workspace:*"}}`)

		cfgFile := filepath.Join(root, "devkit.yaml")

		// 1. Run check --fast --package @acme/pkg-a --package-only --json and decode full clean JSON!
		code, pkgOnlyOut, pkgOnlyErr := runS475Devkit(t, binary, root, "--config", cfgFile, "check", "--fast", "--package", "@acme/pkg-a", "--package-only", "--json")
		if code != 0 {
			t.Fatalf("check --fast --package @acme/pkg-a --package-only --json exit = %d, want 0\nstdout: %s\nstderr: %s", code, string(pkgOnlyOut), string(pkgOnlyErr))
		}

		var pkgOnlyEnv struct {
			OK   bool             `json:"ok"`
			Data *checkJSONResult `json:"data"`
		}
		if err := json.Unmarshal(pkgOnlyOut, &pkgOnlyEnv); err != nil {
			t.Fatalf("unmarshal --package-only JSON: %v\nstdout: %s\nstderr: %s", err, string(pkgOnlyOut), string(pkgOnlyErr))
		}
		if !pkgOnlyEnv.OK || pkgOnlyEnv.Data == nil || !pkgOnlyEnv.Data.OK {
			t.Fatalf("--package-only ok = (%v, %#v), want (true, data.ok=true)", pkgOnlyEnv.OK, pkgOnlyEnv.Data)
		}
		if len(pkgOnlyEnv.Data.Packages) != 1 {
			t.Fatalf("--package-only evaluated packages = %#v, want ONLY @acme/pkg-a", pkgOnlyEnv.Data.Packages)
		}
		pkgARes, hasPkgA := pkgOnlyEnv.Data.Packages["@acme/pkg-a"]
		if !hasPkgA || !pkgARes.OK || len(pkgARes.Issues) != 0 {
			t.Fatalf("--package-only @acme/pkg-a result = %#v, want ok=true with 0 issues", pkgARes)
		}
		if _, hasBrokenSibling := pkgOnlyEnv.Data.Packages["@acme/pkg-b"]; hasBrokenSibling {
			t.Fatalf("--package-only unexpectedly evaluated broken sibling @acme/pkg-b")
		}

		if _, err := os.Stat(filepath.Join(root, "fast-pkg-pkg-a.ran")); err != nil {
			t.Fatalf("expected fast-pkg-check to run on pkg-a: %v", err)
		}
		for _, skippedMarker := range []string{"fast-ws.ran", "fast-pkg-pkg-b.ran", "requires-build.ran", "heavy.ran"} {
			if _, err := os.Stat(filepath.Join(root, skippedMarker)); !os.IsNotExist(err) {
				t.Fatalf("unexpected marker %s created during --fast --package-only", skippedMarker)
			}
		}

		// 2. Run workspace-wide check --fast --json: runs fast-ws-check + fast-pkg-check on BOTH packages + isolate_peers on pkg-b.
		code, fastAllOut, fastAllErr := runS475Devkit(t, binary, root, "--config", cfgFile, "check", "--fast", "--json")
		var fastFailEnv struct {
			OK    bool             `json:"ok"`
			Data  *checkJSONResult `json:"data"`
			Error s475ErrorPayload `json:"error"`
		}
		if err := json.Unmarshal(fastAllOut, &fastFailEnv); err != nil {
			t.Fatalf("unmarshal check --fast --json: %v\nstdout: %s\nstderr: %s", err, string(fastAllOut), string(fastAllErr))
		}
		assertS475ViolationsError(t, "check --fast --json", code, fastFailEnv.OK, fastFailEnv.Error, fastAllOut, fastAllErr)

		for _, requiredMarker := range []string{"fast-ws.ran", "fast-pkg-pkg-a.ran", "fast-pkg-pkg-b.ran"} {
			if _, err := os.Stat(filepath.Join(root, requiredMarker)); err != nil {
				t.Fatalf("expected %s to run in workspace --fast mode: %v", requiredMarker, err)
			}
		}
		for _, skippedMarker := range []string{"requires-build.ran", "heavy.ran"} {
			if _, err := os.Stat(filepath.Join(root, skippedMarker)); !os.IsNotExist(err) {
				t.Fatalf("unexpected marker %s created during --fast", skippedMarker)
			}
		}

		if fastFailEnv.Data == nil || fastFailEnv.Data.OK {
			t.Fatalf("check --fast --json data = %#v, want non-nil with data.ok=false", fastFailEnv.Data)
		}
		cleanPkgA, ok := fastFailEnv.Data.Packages["@acme/pkg-a"]
		if !ok || !cleanPkgA.OK || len(cleanPkgA.Issues) != 0 {
			t.Fatalf("expected @acme/pkg-a clean in workspace --fast, got %#v", cleanPkgA)
		}
		pkgBRes, ok := fastFailEnv.Data.Packages["@acme/pkg-b"]
		if !ok || pkgBRes.OK || len(pkgBRes.Issues) != 1 {
			t.Fatalf("expected exactly 1 isolate_peers issue on @acme/pkg-b, got %#v", pkgBRes)
		}
		issue := pkgBRes.Issues[0]
		if issue.Check != "deps" || issue.Severity != "error" || !strings.Contains(issue.Message, "@acme/pkg-a") || !strings.Contains(issue.Message, "isolate_peers") {
			t.Fatalf("unexpected isolate_peers issue payload on @acme/pkg-b: %#v", issue)
		}
	})

	t.Run("independent_legacy_only_and_neutral_only_and_structure_rules_in_fast_mode", func(t *testing.T) {
		cases := []struct {
			name            string
			devkitYAML      string
			files           map[string]string
			failingPkg      string
			wantCheck       string
			wantSeverity    string
			wantMsgSnippets []string
		}{
			{
				name: "legacy_only_allowed_kb_deps",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    core:
      match: ["packages/core"]
      language: typescript
      preset: base-preset
    sdk:
      match: ["packages/sdk"]
      language: typescript
      preset: base-preset
    plugins:
      match: ["packages/plugin"]
      language: typescript
      preset: legacy-plugin
presets:
  base-preset:
    language: typescript
  legacy-plugin:
    language: typescript
    dependencies:
      allowed_kb_deps: ["@kb-labs/sdk"]
`,
				files: map[string]string{
					"packages/core/package.json":   `{"name":"@kb-labs/core"}`,
					"packages/sdk/package.json":    `{"name":"@kb-labs/sdk"}`,
					"packages/plugin/package.json": `{"name":"@kb-labs/plugin-demo","dependencies":{"@kb-labs/core":"workspace:*"}}`,
				},
				failingPkg:      "@kb-labs/plugin-demo",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"@kb-labs/core", "allowlist"},
			},
			{
				name: "legacy_only_forbidden_kb_imports",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    internal:
      match: ["packages/internal"]
      language: typescript
      preset: base-preset
    plugins:
      match: ["packages/plugin"]
      language: typescript
      preset: legacy-plugin
presets:
  base-preset:
    language: typescript
  legacy-plugin:
    language: typescript
    dependencies:
      forbidden_kb_imports: ["@kb-labs/internal-secret"]
`,
				files: map[string]string{
					"packages/internal/package.json": `{"name":"@kb-labs/internal-secret"}`,
					"packages/internal/src/index.ts": "export const SECRET = 1;\n",
					"packages/plugin/package.json":   `{"name":"@kb-labs/plugin-demo","dependencies":{"@kb-labs/internal-secret":"workspace:*"}}`,
					"packages/plugin/src/index.ts":   "import { SECRET } from \"@kb-labs/internal-secret\";\nexport const v = SECRET;\n",
				},
				failingPkg:      "@kb-labs/plugin-demo",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"@kb-labs/internal-secret", "forbidden"},
			},
			{
				name: "neutral_only_allowed_deps",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    core:
      match: ["packages/core", "packages/extra"]
      language: typescript
      preset: base-preset
    feature:
      match: ["packages/feature"]
      language: typescript
      preset: feature-preset
presets:
  base-preset:
    language: typescript
  feature-preset:
    language: typescript
    dependencies:
      allowed_deps: ["@acme/core"]
`,
				files: map[string]string{
					"packages/core/package.json":    `{"name":"@acme/core"}`,
					"packages/extra/package.json":   `{"name":"@acme/extra"}`,
					"packages/feature/package.json": `{"name":"@acme/feature","dependencies":{"@acme/extra":"workspace:*"}}`,
				},
				failingPkg:      "@acme/feature",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"@acme/extra", "is not in allowed_deps"},
			},
			{
				name: "neutral_only_forbidden_deps",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    legacy:
      match: ["packages/legacy"]
      language: typescript
      preset: base-preset
    feature:
      match: ["packages/feature"]
      language: typescript
      preset: feature-preset
presets:
  base-preset:
    language: typescript
  feature-preset:
    language: typescript
    dependencies:
      forbidden_deps: ["@acme/legacy"]
`,
				files: map[string]string{
					"packages/legacy/package.json":  `{"name":"@acme/legacy"}`,
					"packages/feature/package.json": `{"name":"@acme/feature","dependencies":{"@acme/legacy":"workspace:*"}}`,
				},
				failingPkg:      "@acme/feature",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"forbidden dependency", "@acme/legacy"},
			},
			{
				name: "neutral_only_allowed_imports",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    core:
      match: ["packages/core", "packages/extra"]
      language: typescript
      preset: base-preset
    feature:
      match: ["packages/feature"]
      language: typescript
      preset: feature-preset
presets:
  base-preset:
    language: typescript
  feature-preset:
    language: typescript
    dependencies:
      allowed_imports: ["@acme/core", "./*"]
`,
				files: map[string]string{
					"packages/core/package.json":     `{"name":"@acme/core"}`,
					"packages/extra/package.json":    `{"name":"@acme/extra"}`,
					"packages/feature/package.json":  `{"name":"@acme/feature","dependencies":{"@acme/core":"workspace:*","@acme/extra":"workspace:*"}}`,
					"packages/feature/src/index.ts":  "import { x } from \"@acme/extra\";\nexport const y = x;\n",
				},
				failingPkg:      "@acme/feature",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"@acme/extra", "is not in allowed_imports"},
			},
			{
				name: "neutral_only_forbidden_imports",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    ui:
      match: ["packages/ui"]
      language: typescript
      preset: ui-preset
presets:
  ui-preset:
    language: typescript
    dependencies:
      forbidden_imports: ["node:*"]
`,
				files: map[string]string{
					"packages/ui/package.json": `{"name":"@acme/ui"}`,
					"packages/ui/src/index.ts": "import { readFileSync } from \"node:fs\";\nexport const r = readFileSync;\n",
				},
				failingPkg:      "@acme/ui",
				wantCheck:       "deps",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"forbidden import", "node:fs"},
			},
			{
				name: "structure_required_files_in_fast_mode",
				devkitYAML: `schemaVersion: 2
workspace:
  categories:
    libs:
      match: ["packages/lib"]
      language: typescript
      preset: strict-lib
presets:
  strict-lib:
    language: typescript
    structure:
      required_files: ["README.md"]
`,
				files: map[string]string{
					"packages/lib/package.json": `{"name":"@acme/lib"}`,
				},
				failingPkg:      "@acme/lib",
				wantCheck:       "structure",
				wantSeverity:    "error",
				wantMsgSnippets: []string{"README.md"},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				root := newS475WorkspaceDir(t)
				writeS475File(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
				writeS475File(t, root, "devkit.yaml", tc.devkitYAML)
				for rel, content := range tc.files {
					writeS475File(t, root, rel, content)
				}

				cfgFile := filepath.Join(root, "devkit.yaml")
				code, out, errOut := runS475Devkit(t, binary, root, "--config", cfgFile, "check", "--fast", "--json")

				var env struct {
					OK    bool             `json:"ok"`
					Data  *checkJSONResult `json:"data"`
					Error s475ErrorPayload `json:"error"`
				}
				if err := json.Unmarshal(out, &env); err != nil {
					t.Fatalf("unmarshal %s: %v\nstdout: %s\nstderr: %s", tc.name, err, string(out), string(errOut))
				}
				assertS475ViolationsError(t, tc.name, code, env.OK, env.Error, out, errOut)
				if env.Data == nil || env.Data.OK {
					t.Fatalf("%s data = %#v, want data.ok=false", tc.name, env.Data)
				}
				pkgRes, ok := env.Data.Packages[tc.failingPkg]
				if !ok || pkgRes.OK || len(pkgRes.Issues) == 0 {
					t.Fatalf("%s expected violation on %s, got %#v\nstdout: %s", tc.name, tc.failingPkg, pkgRes, string(out))
				}
				matched := false
				for _, iss := range pkgRes.Issues {
					if iss.Check != tc.wantCheck || string(iss.Severity) != tc.wantSeverity {
						continue
					}
					allSnippets := true
					for _, snip := range tc.wantMsgSnippets {
						if !strings.Contains(strings.ToLower(iss.Message), strings.ToLower(snip)) {
							allSnippets = false
							break
						}
					}
					if allSnippets {
						matched = true
						break
					}
				}
				if !matched {
					t.Fatalf("%s issues on %s = %#v, want check=%q severity=%q containing %v",
						tc.name, tc.failingPkg, pkgRes.Issues, tc.wantCheck, tc.wantSeverity, tc.wantMsgSnippets)
				}
			})
		}
	})
}
