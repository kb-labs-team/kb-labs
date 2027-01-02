package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/spec"
)

func TestCLIListValidateAndSnapshot(t *testing.T) {
	var stdout, stderr bytes.Buffer
	// 1. list --json
	status := executeForTest([]string{"list", "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("list failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"smoke"`) || !strings.Contains(stdout.String(), `"PC-001.1"`) {
		t.Fatalf("unexpected list output: %s", stdout.String())
	}

	// 2. snapshot create + restore round-trip
	work := t.TempDir()
	src := filepath.Join(work, "src")
	_ = os.MkdirAll(src, 0o755)
	_ = os.WriteFile(filepath.Join(src, "config.json"), []byte(`{"ok":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(src, "host.pid"), []byte("123"), 0o600)
	archive := filepath.Join(work, "snap.tar.zst")
	dest := filepath.Join(work, "dest")

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "create", "--root", src, "--out", archive, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot create failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"snapshot", "restore", "--src", archive, "--root", dest, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("snapshot restore failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if _, err := os.Stat(filepath.Join(dest, "config.json")); err != nil {
		t.Fatalf("expected config.json restored: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "host.pid")); !os.IsNotExist(err) {
		t.Fatalf("expected host.pid stripped")
	}

	// 3. run --playwright-json + validate --case-run
	pwPath := filepath.Join(work, "pw.json")
	pwJSON := `{"suites":[{"title":"s","specs":[{"title":"S-016.1 ok","ok":true,"tests":[{"status":"expected","results":[{"status":"passed"}]}]}]}]}`
	_ = os.WriteFile(pwPath, []byte(pwJSON), 0o600)
	reportDir := filepath.Join(work, "reports")

	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"run", "--playwright-json", pwPath, "--run-id", "cli-pw-1", "--report-dir", reportDir, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("run --playwright-json failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	caseRunPath := filepath.Join(reportDir, "case-run.json")
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--case-run", caseRunPath, "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	var env struct {
		Ok bool `json:"ok"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &env); err != nil || !env.Ok {
		t.Fatalf("expected ok JSON envelope from validate, got: %s (err=%v)", stdout.String(), err)
	}

	// 4. validate --spec on starter steps directory and reject forbidden YAML key
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--spec", filepath.Join("..", "..", "steps"), "--json"}, &stdout, &stderr)
	if status.Code() != 0 {
		t.Fatalf("validate --spec steps failed: status=%v stderr=%s stdout=%s", status, stderr.String(), stdout.String())
	}
	if !strings.Contains(stdout.String(), `"auth-login"`) || !strings.Contains(stdout.String(), `"install-plugin"`) || !strings.Contains(stdout.String(), `"create-foreign-repo"`) {
		t.Fatalf("unexpected validate --spec output: %s", stdout.String())
	}

	badSpec := filepath.Join(work, "bad.journey.yaml")
	_ = os.WriteFile(badSpec, []byte("schema: kb.journey-spec/v1\nname: bad\nscenarios:\n  - id: s1\n    name: s1\n    cases: [S-001.1]\n    steps:\n      - name: s\n        if: true\n        cli: {command: kb, args: [status]}\n"), 0o600)
	stdout.Reset()
	stderr.Reset()
	status = executeForTest([]string{"validate", "--spec", badSpec, "--json"}, &stdout, &stderr)
	if status.Code() == 0 {
		t.Fatalf("expected validate --spec to reject forbidden `if` key, got ok: %s", stdout.String())
	}
}

func TestBuiltinSuitesWiringAndEnvPrecedence(t *testing.T) {
	work := t.TempDir()
	installRoot := filepath.Join(work, "platform")
	workspaceRoot := filepath.Join(work, "workspace")
	customCLI := filepath.Join(work, "custom-kb")
	customProj := filepath.Join(work, "custom-proj")
	for _, d := range []string{installRoot, workspaceRoot, customProj} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(customCLI, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	// Process env fallback should be overridden by hostEnv.
	t.Setenv("KB_JOURNEY_CLI_PATH", "/should/be/overridden")
	t.Setenv("KB_JOURNEY_PROJECT_DIR", "/should/be/overridden-proj")

	hostEnv := map[string]string{
		"KB_JOURNEY_CLI_PATH":    customCLI,
		"KB_JOURNEY_PROJECT_DIR": customProj,
		"KB_GATEWAY_URL":         "http://127.0.0.1:4555",
	}
	cfg := resolveBuiltinSuiteConfig(installRoot, workspaceRoot, "", "http://127.0.0.1:4554", nil, hostEnv)
	if cfg.InstallRoot != installRoot {
		t.Errorf("InstallRoot = %q, want %q", cfg.InstallRoot, installRoot)
	}
	if cfg.WorkspaceRoot != workspaceRoot {
		t.Errorf("WorkspaceRoot = %q, want %q", cfg.WorkspaceRoot, workspaceRoot)
	}
	if cfg.BaseURL != "http://127.0.0.1:4554" {
		t.Errorf("BaseURL = %q, want managedBaseURL %q", cfg.BaseURL, "http://127.0.0.1:4554")
	}
	if cfg.CLIBin != customCLI {
		t.Errorf("CLIBin = %q, want %q", cfg.CLIBin, customCLI)
	}
	if cfg.ProjectDir != customProj {
		t.Errorf("ProjectDir = %q, want %q", cfg.ProjectDir, customProj)
	}

	suites := builtinSuites(cfg)
	wantSuites := []string{
		"smoke",
		"workflows-cli",
		"workflows-activity",
		"workflows-resilience",
		"activity",
		"project-mcp",
		"projects-identity-scope",
		"installer-explore-corepack",
		"installer-p0-core",
	}
	for _, name := range wantSuites {
		if suites[name] == nil {
			t.Errorf("missing registered builtin suite %q", name)
		}
	}

	// When hostEnv and process env omit project dir, workspaceRoot is used.
	t.Setenv("KB_JOURNEY_PROJECT_DIR", "")
	t.Setenv("KB_PROJECT_ROOT", "")
	fallbackCfg := resolveBuiltinSuiteConfig(installRoot, workspaceRoot, "http://127.0.0.1:4999", "http://127.0.0.1:4554", nil, nil)
	if fallbackCfg.ProjectDir != workspaceRoot {
		t.Errorf("fallback ProjectDir = %q, want %q", fallbackCfg.ProjectDir, workspaceRoot)
	}
	if fallbackCfg.BaseURL != "http://127.0.0.1:4999" {
		t.Errorf("explicit BaseURL = %q, want %q", fallbackCfg.BaseURL, "http://127.0.0.1:4999")
	}
}

func TestSpecRequiresTrustedRegistry(t *testing.T) {
	stepsDir := filepath.Join("..", "..", "steps")
	cases := []struct {
		specPath string
		want     bool
	}{
		{filepath.Join("..", "..", "suites", "plugins", "marketplace-rbac-and-registry.journey.yaml"), true},
		{filepath.Join("..", "..", "suites", "plugins", "plugin-commit.journey.yaml"), false},
		{filepath.Join("..", "..", "suites", "plugins", "plugin-analytics.journey.yaml"), false},
	}
	for _, tc := range cases {
		loaded, _, err := spec.LoadAndValidateSpec(tc.specPath, stepsDir)
		if err != nil {
			t.Fatalf("LoadAndValidateSpec(%s): %v", tc.specPath, err)
		}
		if got := specRequiresTrustedRegistry(loaded); got != tc.want {
			t.Errorf("specRequiresTrustedRegistry(%s) = %v, want %v", tc.specPath, got, tc.want)
		}
	}
}

func TestBuiltinSuiteAllowsCandidateNpmOnly(t *testing.T) {
	cases := []struct {
		suite string
		want  bool
	}{
		{"installer-p0-core", true},
		{"projects-identity-scope", true},
		{"workflows-resilience", true},
		{"installer-explore-corepack", false},
		{"smoke", false},
		{"activity", false},
		{"marketplace-rbac-and-registry", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := builtinSuiteAllowsCandidateNpmOnly(tc.suite); got != tc.want {
			t.Errorf("builtinSuiteAllowsCandidateNpmOnly(%q) = %v, want %v", tc.suite, got, tc.want)
		}
	}
}

func TestStripCanonicalProdRegistryFromReleaseIndexResealsDigest(t *testing.T) {
	sources := `[{"kind":"registry","url":"https://api.kblabs.ru/api/v1/registry"},{"kind":"npm","url":"http://127.0.0.1:4873"}]`
	sealed, err := catalog.Seal(catalog.Catalog{
		Schema:   catalog.Schema,
		Channels: map[contracts.Channel]string{contracts.ChannelCanary: "2.124.0-canary.1"},
		Platforms: []catalog.PlatformBundle{
			{
				ID:          "platform",
				Version:     "2.124.0-canary.1",
				Package:     "@kb-labs/platform",
				SHA256:      strings.Repeat("a", 64),
				Tarball:     "http://127.0.0.1:4873/@kb-labs/platform/-/platform-2.124.0-canary.1.tgz",
				Host:        &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
				Profiles:    map[string]contracts.ServiceGraph{"default": {}},
				AdapterRefs: []catalog.AdapterRef{},
				Config: []catalog.ConfigRequirement{
					{ID: "marketplace.sources", Path: "/marketplace/sources", Default: sources},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("catalog.Seal: %v", err)
	}
	raw, err := json.Marshal(sealed)
	if err != nil {
		t.Fatalf("marshal sealed catalog: %v", err)
	}
	stripped, changed := stripCanonicalProdRegistryFromReleaseIndex(raw)
	if !changed {
		t.Fatal("expected stripCanonicalProdRegistryFromReleaseIndex to report changed=true")
	}
	if strings.Contains(string(stripped), "api.kblabs.ru") {
		t.Fatalf("expected canonical prod registry stripped, got: %s", string(stripped))
	}
	if !strings.Contains(string(stripped), "http://127.0.0.1:4873") {
		t.Fatalf("expected loopback npm source preserved, got: %s", string(stripped))
	}
	var got catalog.Catalog
	if err := json.Unmarshal(stripped, &got); err != nil {
		t.Fatalf("unmarshal stripped catalog: %v", err)
	}
	resealed, err := catalog.Seal(got)
	if err != nil {
		t.Fatalf("catalog.Seal stripped catalog: %v", err)
	}
	if got.Digest == "" || got.Digest == sealed.Digest {
		t.Fatalf("expected new digest after stripping, old=%q new=%q", sealed.Digest, got.Digest)
	}
	if got.Digest != resealed.Digest {
		t.Fatalf("digest mismatch: got %q, want %q", got.Digest, resealed.Digest)
	}
}
