//go:build !windows

package installer_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testValidSHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestParsePreservedPluginLockEntry(t *testing.T) {
	validByKey := `{
		"schema": "kb.marketplace/3",
		"plugins": {
			"@kb-labs/agents": {
				"version": "1.2.3",
				"package": "@kb-labs/agents",
				"source": "marketplace",
				"marketplaceSource": "npm",
				"marketplaceSourceUrl": "https://registry.example.test",
				"artifactSha256": "` + testValidSHA256 + `",
				"integrity": "sha512-abc123==",
				"enabled": true
			}
		}
	}`
	entry, err := parsePreservedPluginLockEntry([]byte(validByKey), "@kb-labs/agents")
	if err != nil {
		t.Fatalf("expected valid lock entry by key, got error: %v", err)
	}
	if entry.ArtifactSHA256 != testValidSHA256 || entry.MarketplaceSourceURL != "https://registry.example.test" {
		t.Fatalf("unexpected parsed entry: %+v", entry)
	}

	validByPackage := `{
		"schema": "kb.marketplace/3",
		"plugins": {
			"agents": {
				"version": "1.2.3",
				"package": "@kb-labs/agents",
				"source": "marketplace",
				"marketplaceSource": "npm",
				"marketplaceSourceUrl": "https://registry.example.test",
				"artifactSha256": "` + testValidSHA256 + `",
				"integrity": "sha512-xyz==",
				"enabled": true
			}
		}
	}`
	entry, err = parsePreservedPluginLockEntry([]byte(validByPackage), "@kb-labs/agents")
	if err != nil {
		t.Fatalf("expected valid lock entry by package field, got error: %v", err)
	}
	if entry.Key != "agents" {
		t.Fatalf("expected key %q, got %q", "agents", entry.Key)
	}

	cases := []struct {
		name string
		json string
		want string
	}{
		{
			name: "missing plugin",
			json: `{"schema":"kb.marketplace/3","plugins":{}}`,
			want: "not found",
		},
		{
			name: "wrong source",
			json: `{"plugins":{"@kb-labs/agents":{"source":"platform","marketplaceSource":"npm","marketplaceSourceUrl":"https://r","artifactSha256":"` + testValidSHA256 + `","integrity":"sha512-a"}}}`,
			want: `source="platform"`,
		},
		{
			name: "wrong marketplaceSource",
			json: `{"plugins":{"@kb-labs/agents":{"source":"marketplace","marketplaceSource":"registry","marketplaceSourceUrl":"https://r","artifactSha256":"` + testValidSHA256 + `","integrity":"sha512-a"}}}`,
			want: `marketplaceSource="registry"`,
		},
		{
			name: "invalid sha256 length",
			json: `{"plugins":{"@kb-labs/agents":{"source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://r","artifactSha256":"abcd","integrity":"sha512-a"}}}`,
			want: "64-char lowercase hex",
		},
		{
			name: "uppercase sha256 rejected",
			json: `{"plugins":{"@kb-labs/agents":{"source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://r","artifactSha256":"` + strings.ToUpper(testValidSHA256) + `","integrity":"sha512-a"}}}`,
			want: "64-char lowercase hex",
		},
		{
			name: "integrity missing sha512 prefix",
			json: `{"plugins":{"@kb-labs/agents":{"source":"marketplace","marketplaceSource":"npm","marketplaceSourceUrl":"https://r","artifactSha256":"` + testValidSHA256 + `","integrity":"sha256-a"}}}`,
			want: "sha512-",
		},
		{
			name: "missing marketplaceSourceUrl",
			json: `{"plugins":{"@kb-labs/agents":{"source":"marketplace","marketplaceSource":"npm","artifactSha256":"` + testValidSHA256 + `","integrity":"sha512-a"}}}`,
			want: "marketplaceSourceUrl",
		},
		{
			name: "malformed json",
			json: `{not-json`,
			want: "decode marketplace.lock",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parsePreservedPluginLockEntry([]byte(tc.json), "@kb-labs/agents")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestAssertPreservedLockEntryUnchanged(t *testing.T) {
	base := preservedPluginLockEntry{
		ArtifactSHA256:       testValidSHA256,
		MarketplaceSourceURL: "https://registry.example.test",
	}
	if err := assertPreservedLockEntryUnchanged(base, base); err != nil {
		t.Fatalf("expected identical entries to pass, got %v", err)
	}
	diffSHA := base
	diffSHA.ArtifactSHA256 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	if err := assertPreservedLockEntryUnchanged(base, diffSHA); err == nil || !strings.Contains(err.Error(), "artifactSha256") {
		t.Fatalf("expected artifactSha256 mismatch error, got %v", err)
	}
	diffURL := base
	diffURL.MarketplaceSourceURL = "https://other.example.test"
	if err := assertPreservedLockEntryUnchanged(base, diffURL); err == nil || !strings.Contains(err.Error(), "marketplaceSourceUrl") {
		t.Fatalf("expected marketplaceSourceUrl mismatch error, got %v", err)
	}
}

func TestAssertMarketplacePackagesContainsPlugin(t *testing.T) {
	if err := assertMarketplacePackagesContainsPlugin([]byte(`{"entries":[{"id":"@kb-labs/agents","package":"@kb-labs/agents"}],"total":1}`), "@kb-labs/agents"); err != nil {
		t.Fatalf("expected match by id, got %v", err)
	}
	if err := assertMarketplacePackagesContainsPlugin([]byte(`{"entries":[{"id":"agents","package":"@kb-labs/agents"}],"total":1}`), "@kb-labs/agents"); err != nil {
		t.Fatalf("expected match by package, got %v", err)
	}
	if err := assertMarketplacePackagesContainsPlugin([]byte(`{"entries":[{"id":"@kb-labs/commit"}],"total":1}`), "@kb-labs/agents"); err == nil || !strings.Contains(err.Error(), "@kb-labs/commit") {
		t.Fatalf("expected missing plugin error listing present IDs, got %v", err)
	}
	if err := assertMarketplacePackagesContainsPlugin([]byte(`not-json`), "@kb-labs/agents"); err == nil {
		t.Fatal("expected error on invalid JSON")
	}
}

func TestResolveProjectIDFromList(t *testing.T) {
	projDir := t.TempDir()
	otherDir := t.TempDir()

	id, err := resolveProjectIDFromList([]byte(`[{"id":"proj-other","root":"`+otherDir+`"},{"id":"proj-target","path":"`+projDir+`"}]`), projDir)
	if err != nil || id != "proj-target" {
		t.Fatalf("expected proj-target from array, got id=%q err=%v", id, err)
	}
	id, err = resolveProjectIDFromList([]byte(`{"data":[{"id":"proj-wrapped","root":"`+projDir+`"}]}`), projDir)
	if err != nil || id != "proj-wrapped" {
		t.Fatalf("expected proj-wrapped from data wrapper, got id=%q err=%v", id, err)
	}
	id, err = resolveProjectIDFromList([]byte(`[{"id":"proj-only"}]`), projDir)
	if err != nil || id != "proj-only" {
		t.Fatalf("expected single-project fallback proj-only, got id=%q err=%v", id, err)
	}
	if _, err := resolveProjectIDFromList([]byte(`[{"id":"p1","root":"`+otherDir+`"},{"id":"p2"}]`), projDir); err == nil {
		t.Fatal("expected error when multiple projects exist and none match")
	}
	if _, err := resolveProjectIDFromList([]byte(`[]`), projDir); err == nil {
		t.Fatal("expected error on empty projects list")
	}
}

func TestAssertStudioRegistryContainsPlugin(t *testing.T) {
	envelope := `{"ok":true,"data":{"schema":"kb.studio/2","schemaVersion":2,"plugins":[{"pluginId":"@kb-labs/commit"},{"pluginId":"@kb-labs/agents"}]}}`
	if err := assertStudioRegistryContainsPlugin([]byte(envelope), "@kb-labs/agents"); err != nil {
		t.Fatalf("expected plugin found in data.plugins, got %v", err)
	}
	missing := `{"ok":true,"data":{"schema":"kb.studio/2","schemaVersion":2,"plugins":[{"pluginId":"@kb-labs/commit"}]}}`
	if err := assertStudioRegistryContainsPlugin([]byte(missing), "@kb-labs/agents"); err == nil || !strings.Contains(err.Error(), "@kb-labs/commit") {
		t.Fatalf("expected missing error listing @kb-labs/commit, got %v", err)
	}
	bare := `{"plugins":[{"pluginId":"@kb-labs/agents"}]}`
	if err := assertStudioRegistryContainsPlugin([]byte(bare), "@kb-labs/agents"); err != nil {
		t.Fatalf("expected plugin found in bare plugins array, got %v", err)
	}
}

func TestAssertPluginRouteAvailable(t *testing.T) {
	if err := assertPluginRouteAvailable(200, []byte(`<html>agents</html>`)); err != nil {
		t.Fatalf("expected 200 OK route to pass, got %v", err)
	}
	if err := assertPluginRouteAvailable(404, []byte(`not found`)); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("expected 404 error, got %v", err)
	}
	if err := assertPluginRouteAvailable(200, []byte(`<div>Plugin route unavailable</div>`)); err == nil || !strings.Contains(err.Error(), "Plugin route unavailable") {
		t.Fatalf("expected unavailable route error, got %v", err)
	}
}

func TestScanHostLogIntegrityMismatches(t *testing.T) {
	clean := strings.Join([]string{
		`{"level":30,"msg":"host ready"}`,
		`{"level":30,"msg":"plugin mounted","pluginId":"@kb-labs/agents"}`,
		"",
	}, "\n")
	findings, err := scanHostLogIntegrityMismatches(strings.NewReader(clean))
	if err != nil {
		t.Fatalf("unexpected scan error: %v", err)
	}
	if len(findings) != 0 {
		t.Fatalf("expected zero findings for clean log, got %v", findings)
	}

	// Include a very long line (>64 KiB) to ensure bufio.Reader handles it cleanly.
	longPadding := strings.Repeat("x", 70*1024)
	dirty := strings.Join([]string{
		`{"level":30,"msg":"ok","pad":"` + longPadding + `"}`,
		`{"level":50,"code":"INTEGRITY_MISMATCH","msg":"hash mismatch for @kb-labs/agents"}`,
		`{"level":40,"msg":"wrapped INTEGRITY_MISMATCH diagnostic"}`,
	}, "\n")
	findings, err = scanHostLogIntegrityMismatches(strings.NewReader(dirty))
	if err != nil {
		t.Fatalf("unexpected scan error on dirty log: %v", err)
	}
	if len(findings) != 2 {
		t.Fatalf("expected 2 findings, got %d: %v", len(findings), findings)
	}
	if !strings.HasPrefix(findings[0], "line 2:") || !strings.HasPrefix(findings[1], "line 3:") {
		t.Fatalf("unexpected line numbers in findings: %v", findings)
	}

	logFile := filepath.Join(t.TempDir(), "host.jsonl")
	if err := os.WriteFile(logFile, []byte(dirty), 0o600); err != nil {
		t.Fatal(err)
	}
	fileFindings, err := scanHostLogFileIntegrityMismatches(logFile)
	if err != nil || len(fileFindings) != 2 {
		t.Fatalf("expected 2 findings from file, got len=%d err=%v", len(fileFindings), err)
	}
}
