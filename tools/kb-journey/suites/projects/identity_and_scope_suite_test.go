package projects

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHomeRedactionBoundariesAndCatalogFormatting(t *testing.T) {
	cases := []struct {
		path string
		home string
		want string
	}{
		{"/tmp/home/project", "/tmp/home", "~/project"},
		{"/tmp/home", "/tmp/home", "~"},
		{"/tmp/home-other/project", "/tmp/home", "/tmp/home-other/project"},
		{"/tmp/home:8080", "/tmp/home", "~:8080"},
	}
	for _, tc := range cases {
		if got := redactHomePath(tc.path, tc.home); got != tc.want {
			t.Fatalf("redactHomePath(%q, %q)=%q, want %q", tc.path, tc.home, got, tc.want)
		}
	}

	catalog, err := loadErrorCatalog("")
	if err != nil {
		t.Fatalf("loadErrorCatalog failed: %v", err)
	}
	if err := assertHumanUnknownProjectOutput(1, "◆  Error\n│\n│  The project ~/moved is not in the registry (the folder may have moved). [KB_PROJECT_UNKNOWN]\n│  Hint: Register it with \"kb project add ~/moved\".\n│\n└  ✗", "~/moved", catalog); err != nil {
		t.Fatalf("expected exact catalogue human output to pass, got %v", err)
	}
}

func TestMissingLLMCredentialsAndCorruptRegistryHelpers(t *testing.T) {
	goodRes := cliResult{
		exitCode: 1,
		stdout:   `{"ok":false,"error":{"code":"KB_ADAPTER_CREDENTIALS_MISSING","message":"missing key","hint":"set key","correlationId":"corr-1","retryable":false,"details":{"slot":"llm"}}}`,
	}
	if err := assertMissingLLMCredentialsError(goodRes); err != nil {
		t.Fatalf("expected valid missing-LLM envelope to pass, got %v", err)
	}

	nestedDetails := cliResult{
		exitCode: 1,
		stdout:   `{"ok":false,"error":{"code":"KB_ADAPTER_CREDENTIALS_MISSING","message":"missing key","hint":"set key","correlationId":"corr-1","retryable":false,"details":{"nested":{"a":1}}}}`,
	}
	if err := assertMissingLLMCredentialsError(nestedDetails); err == nil || !strings.Contains(err.Error(), "not flat") {
		t.Fatalf("expected nested details rejection, got %v", err)
	}

	rows := []any{
		map[string]any{"id": "prj_0000000000000000", "path": "/tmp/a"},
		map[string]any{"id": "prj_target", "path": "/tmp/b"},
	}
	idx, corruptID, recPath := corruptRecordID(rows, "prj_target")
	if idx != 1 || corruptID != "prj_0000000000000001" || recPath != "/tmp/b" {
		t.Fatalf("unexpected corruptRecordID result: idx=%d id=%q path=%q", idx, corruptID, recPath)
	}

	dir := t.TempDir()
	md := filepath.Join(dir, "README.md")
	if err := os.WriteFile(md, []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := findTrackedTextFile(dir, []byte("foo.bin\x00README.md\x00")); got != md {
		t.Fatalf("findTrackedTextFile=%q, want %q", got, md)
	}

	suite := NewIdentityAndScopeSuite(Config{})
	if got := len(suite.Steps()); got != 4 {
		t.Fatalf("expected 4 projects steps, got %d", got)
	}
}

func TestProjectsNormalizeConfigPrefersInjectedEnv(t *testing.T) {
	t.Setenv("KB_PLATFORM_ROOT", "/proc/platform")
	t.Setenv("KB_HOME", "/proc/kb-home")
	t.Setenv("KB_GATEWAY_URL", "http://127.0.0.1:1111")
	cfg := normalizeConfig(Config{
		Env: map[string]string{
			"KB_PLATFORM_ROOT": "/injected/platform",
			"KB_HOME":          "/injected/kb-home",
			"KB_GATEWAY_URL":   "http://127.0.0.1:2222",
		},
	})
	if cfg.PlatformRoot != "/injected/platform" || cfg.KBHome != "/injected/kb-home" || cfg.BaseURL != "http://127.0.0.1:2222" {
		t.Fatalf("expected injected env to take precedence, got PlatformRoot=%q KBHome=%q BaseURL=%q", cfg.PlatformRoot, cfg.KBHome, cfg.BaseURL)
	}
}
