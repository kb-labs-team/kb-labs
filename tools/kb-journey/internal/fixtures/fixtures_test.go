package fixtures_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

var sha256HexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

func repoRootFromTest(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	// internal/fixtures/fixtures_test.go -> tools/kb-journey -> tools -> repoRoot
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", ".."))
}

func TestLoadContractsFromRepo(t *testing.T) {
	root := repoRootFromTest(t)

	c, err := fixtures.LoadContracts(root)
	if err != nil {
		t.Fatalf("LoadContracts(%q): %v", root, err)
	}

	// Cross-check directly against live repo contract files (no hardcoded literals).
	var rawPkg struct {
		Version string `json:"version"`
	}
	cliBytes, err := os.ReadFile(filepath.Join(root, "cli", "bin", "package.json"))
	if err != nil {
		t.Fatalf("read cli/bin/package.json: %v", err)
	}
	if err := json.Unmarshal(cliBytes, &rawPkg); err != nil {
		t.Fatalf("decode cli/bin/package.json: %v", err)
	}
	if c.PlatformVersion != rawPkg.Version {
		t.Fatalf("PlatformVersion = %q, want %q", c.PlatformVersion, rawPkg.Version)
	}

	coreBytes, err := os.ReadFile(filepath.Join(root, "core", "platform", "package.json"))
	if err != nil {
		t.Fatalf("read core/platform/package.json: %v", err)
	}
	rawPkg.Version = ""
	if err := json.Unmarshal(coreBytes, &rawPkg); err != nil {
		t.Fatalf("decode core/platform/package.json: %v", err)
	}
	if c.CorePlatformVersion != rawPkg.Version {
		t.Fatalf("CorePlatformVersion = %q, want %q", c.CorePlatformVersion, rawPkg.Version)
	}

	var rawLayout struct {
		CurrentLink          string                `json:"currentLink"`
		VersionRoots         struct{ Path string } `json:"versionRoots"`
		SharedStateDirectory string                `json:"sharedStateDirectory"`
		KBHomeDirectory      string                `json:"kbHomeDirectory"`
	}
	layoutBytes, err := os.ReadFile(filepath.Join(root, "tools", "kb-create", "v2", "contracts", "platform-layout.json"))
	if err != nil {
		t.Fatalf("read platform-layout.json: %v", err)
	}
	if err := json.Unmarshal(layoutBytes, &rawLayout); err != nil {
		t.Fatalf("decode platform-layout.json: %v", err)
	}

	if c.Layout.CurrentLink != rawLayout.CurrentLink {
		t.Fatalf("Layout.CurrentLink = %q, want %q", c.Layout.CurrentLink, rawLayout.CurrentLink)
	}
	if c.Layout.VersionRootsPath != rawLayout.VersionRoots.Path {
		t.Fatalf("Layout.VersionRootsPath = %q, want %q", c.Layout.VersionRootsPath, rawLayout.VersionRoots.Path)
	}
	if c.Layout.SharedStateDir != rawLayout.SharedStateDirectory {
		t.Fatalf("Layout.SharedStateDir = %q, want %q", c.Layout.SharedStateDir, rawLayout.SharedStateDirectory)
	}
	if c.Layout.KBHomeDir != rawLayout.KBHomeDirectory {
		t.Fatalf("Layout.KBHomeDir = %q, want %q", c.Layout.KBHomeDir, rawLayout.KBHomeDirectory)
	}
}

func TestLoadContractsOptionalCorePlatformAndValidation(t *testing.T) {
	syntheticRoot := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(syntheticRoot, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", full, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", full, err)
		}
	}

	mustWrite("tools/kb-create/v2/contracts/platform-layout.json", `{
		"schema": "kb.create.platform-layout/v2",
		"currentLink": "active",
		"versionRoots": { "path": "releases" },
		"sharedStateDirectory": "shared",
		"kbHomeDirectory": "kbhome"
	}`)
	mustWrite("cli/bin/package.json", `{"version": "9.8.7"}`)

	// core/platform/package.json is intentionally absent.
	c, err := fixtures.LoadContracts(syntheticRoot)
	if err != nil {
		t.Fatalf("LoadContracts without core/platform: %v", err)
	}
	if c.PlatformVersion != "9.8.7" {
		t.Fatalf("PlatformVersion = %q, want 9.8.7", c.PlatformVersion)
	}
	if c.CorePlatformVersion != "" {
		t.Fatalf("CorePlatformVersion = %q, want empty", c.CorePlatformVersion)
	}
	if c.Layout.CurrentLink != "active" || c.Layout.VersionRootsPath != "releases" ||
		c.Layout.SharedStateDir != "shared" || c.Layout.KBHomeDir != "kbhome" {
		t.Fatalf("unexpected layout: %+v", c.Layout)
	}

	if _, err := fixtures.LoadContracts(""); err == nil {
		t.Fatal("expected error for empty repoRoot")
	}
}

func TestWriteForeignRepo(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "sample-app")
	if err := fixtures.WriteForeignRepo(dir); err != nil {
		t.Fatalf("WriteForeignRepo: %v", err)
	}

	for _, forbidden := range []string{".kb", "devkit.yaml"} {
		if _, err := os.Stat(filepath.Join(dir, forbidden)); !os.IsNotExist(err) {
			t.Fatalf("foreign repo must not contain %s (err=%v)", forbidden, err)
		}
	}

	pkgBytes, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		t.Fatalf("read package.json: %v", err)
	}
	var pkg map[string]any
	if err := json.Unmarshal(pkgBytes, &pkg); err != nil {
		t.Fatalf("invalid package.json: %v", err)
	}
	if pkg["name"] != "sample-app" {
		t.Fatalf("package.json name = %v, want sample-app", pkg["name"])
	}

	idxBytes, err := os.ReadFile(filepath.Join(dir, "src", "index.ts"))
	if err != nil {
		t.Fatalf("read src/index.ts: %v", err)
	}
	if len(strings.TrimSpace(string(idxBytes))) == 0 {
		t.Fatal("src/index.ts must not be empty")
	}
}

func TestWritePluginFixture(t *testing.T) {
	enabled := true
	dir := t.TempDir()
	crons := []fixtures.CronSpec{
		{
			ID:       "daily-sync",
			Schedule: "0 3 * * *",
			Job:      fixtures.CronJobSpec{Type: "sync", Payload: map[string]any{"full": false}},
			Describe: "Daily sync job",
			Enabled:  &enabled,
			Timezone: "UTC",
		},
	}

	if err := fixtures.WritePluginFixture(dir, "@acme/sample-plugin", "0.1.0", crons); err != nil {
		t.Fatalf("WritePluginFixture: %v", err)
	}

	var pkg struct {
		Name    string `json:"name"`
		Version string `json:"version"`
		KB      struct {
			Manifest string `json:"manifest"`
		} `json:"kb"`
	}
	pkgBytes, err := os.ReadFile(filepath.Join(dir, "package.json"))
	if err != nil {
		t.Fatalf("read package.json: %v", err)
	}
	if err := json.Unmarshal(pkgBytes, &pkg); err != nil {
		t.Fatalf("decode package.json: %v", err)
	}
	if pkg.Name != "@acme/sample-plugin" || pkg.Version != "0.1.0" || pkg.KB.Manifest != "./manifest.json" {
		t.Fatalf("unexpected package.json: %+v", pkg)
	}

	var manifest struct {
		Schema  string `json:"schema"`
		ID      string `json:"id"`
		Version string `json:"version"`
		Cron    *struct {
			Schedules []fixtures.CronSpec `json:"schedules"`
		} `json:"cron"`
	}
	manifestBytes, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatalf("read manifest.json: %v", err)
	}
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatalf("decode manifest.json: %v", err)
	}
	if manifest.Schema != "kb.plugin/3" || manifest.ID != "@acme/sample-plugin" || manifest.Version != "0.1.0" {
		t.Fatalf("unexpected manifest header: %+v", manifest)
	}
	if manifest.Cron == nil || len(manifest.Cron.Schedules) != 1 || manifest.Cron.Schedules[0].ID != "daily-sync" {
		t.Fatalf("unexpected manifest cron: %+v", manifest.Cron)
	}

	// Without crons, the cron block should be omitted cleanly.
	noCronDir := t.TempDir()
	if err := fixtures.WritePluginFixture(noCronDir, "@acme/plain-plugin", "0.2.0", nil); err != nil {
		t.Fatalf("WritePluginFixture (no crons): %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(noCronDir, "manifest.json"))
	if err != nil {
		t.Fatalf("read plain manifest.json: %v", err)
	}
	var plain map[string]any
	if err := json.Unmarshal(raw, &plain); err != nil {
		t.Fatalf("decode plain manifest.json: %v", err)
	}
	if _, hasCron := plain["cron"]; hasCron {
		t.Fatalf("expected cron field to be omitted when no crons are passed: %v", plain)
	}

	// Invalid cron declaration must fail fast.
	if err := fixtures.WritePluginFixture(t.TempDir(), "@acme/bad", "0.1.0", []fixtures.CronSpec{{ID: "x"}}); err == nil {
		t.Fatal("expected error for incomplete cron spec")
	}
}

func TestWriteProjectsRegistry(t *testing.T) {
	kbHome := filepath.Join(t.TempDir(), "kb-home")
	projDir := filepath.Join(t.TempDir(), "my-project")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatalf("mkdir projDir: %v", err)
	}
	canonProj, err := filepath.EvalSymlinks(projDir)
	if err != nil {
		t.Fatalf("EvalSymlinks: %v", err)
	}
	expectedID, err := fixtures.DeriveProjectID(canonProj)
	if err != nil {
		t.Fatalf("DeriveProjectID: %v", err)
	}
	if !strings.HasPrefix(expectedID, "prj_") || len(expectedID) != len("prj_")+16 {
		t.Fatalf("unexpected project ID format: %q", expectedID)
	}

	lastUsed := "2026-01-02T03:04:05Z"
	err = fixtures.WriteProjectsRegistry(kbHome, []fixtures.ProjectEntry{
		{
			Path:           projDir,
			LastUsedAt:     &lastUsed,
			RegistrationID: "123e4567-e89b-12d3-a456-426614174000",
		},
	})
	if err != nil {
		t.Fatalf("WriteProjectsRegistry: %v", err)
	}

	regBytes, err := os.ReadFile(filepath.Join(kbHome, "projects.json"))
	if err != nil {
		t.Fatalf("read projects.json: %v", err)
	}
	var reg struct {
		SchemaVersion int `json:"schemaVersion"`
		Projects      []struct {
			ID             string  `json:"id"`
			Path           string  `json:"path"`
			Name           string  `json:"name"`
			Status         string  `json:"status"`
			AddedAt        string  `json:"addedAt"`
			LastUsedAt     *string `json:"lastUsedAt"`
			RegistrationID string  `json:"registrationId"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(regBytes, &reg); err != nil {
		t.Fatalf("decode projects.json: %v", err)
	}
	if reg.SchemaVersion != 1 || len(reg.Projects) != 1 {
		t.Fatalf("unexpected registry header: %+v", reg)
	}
	got := reg.Projects[0]
	if got.ID != expectedID || got.Path != canonProj || got.Name != "my-project" ||
		got.Status != "active" || got.AddedAt == "" || got.LastUsedAt == nil || *got.LastUsedAt != lastUsed {
		t.Fatalf("unexpected registry record: %+v", got)
	}

	// Duplicate path/ID must be rejected.
	if err := fixtures.WriteProjectsRegistry(kbHome, []fixtures.ProjectEntry{
		{Path: projDir, Name: "first"},
		{Path: projDir, Name: "second"},
	}); err == nil {
		t.Fatal("expected error for duplicate project ID")
	}
	// Mismatched explicit ID must be rejected.
	if err := fixtures.WriteProjectsRegistry(kbHome, []fixtures.ProjectEntry{
		{ID: "prj_0000000000000000", Path: projDir},
	}); err == nil {
		t.Fatal("expected error for mismatched project ID")
	}
}

func TestWriteReleaseIndexFixture(t *testing.T) {
	c, err := fixtures.LoadContracts(repoRootFromTest(t))
	if err != nil {
		t.Fatalf("LoadContracts: %v", err)
	}

	outDir := t.TempDir()
	indexPath, err := fixtures.WriteReleaseIndexFixture(outDir, c, fixtures.ReleaseIndexOpts{})
	if err != nil {
		t.Fatalf("WriteReleaseIndexFixture: %v", err)
	}

	data, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read release index: %v", err)
	}
	var cat catalog.Catalog
	if err := json.Unmarshal(data, &cat); err != nil {
		t.Fatalf("decode release index: %v", err)
	}
	if cat.Schema != catalog.Schema {
		t.Fatalf("Schema = %q, want %q", cat.Schema, catalog.Schema)
	}
	if !sha256HexRe.MatchString(cat.Digest) {
		t.Fatalf("Digest = %q, want lowercase 64-hex SHA-256", cat.Digest)
	}
	if cat.Channels[contracts.ChannelStable] != c.PlatformVersion {
		t.Fatalf("Channels[stable] = %q, want %q", cat.Channels[contracts.ChannelStable], c.PlatformVersion)
	}
	if len(cat.Platforms) != 1 || cat.Platforms[0].Version != c.PlatformVersion {
		t.Fatalf("unexpected Platforms: %+v (want version %q)", cat.Platforms, c.PlatformVersion)
	}

	// Re-sealing the decoded catalog must reproduce the exact same digest.
	resealed, err := catalog.Seal(cat)
	if err != nil {
		t.Fatalf("catalog.Seal(roundtrip): %v", err)
	}
	if resealed.Digest != cat.Digest {
		t.Fatalf("resealed digest %q != written digest %q", resealed.Digest, cat.Digest)
	}
}

func TestStripVolatileFields(t *testing.T) {
	orig := map[string]any{
		"id":            "run-1",
		"status":        "passed",
		"installedAt":   "2026-01-01T00:00:00Z",
		"createdAt":     "2026-01-01T00:00:01Z",
		"updatedAt":     "2026-01-01T00:00:02Z",
		"startedAt":     "2026-01-01T00:00:03Z",
		"endedAt":       "2026-01-01T00:00:04Z",
		"pid":           float64(12345),
		"correlationId": "corr-abc",
		"requestId":     "req-xyz",
		"durationMs":    float64(42),
		"nested": map[string]any{
			"name":      "gateway",
			"startedAt": "2026-01-01T00:00:03Z",
			"pid":       float64(999),
		},
		"items": []any{
			map[string]any{
				"code":       "OK",
				"durationMs": float64(7),
				"requestId":  "req-1",
			},
			"literal",
		},
		"emptyMap":   map[string]any{},
		"emptySlice": []any{},
	}

	got := fixtures.StripVolatileFields(orig)
	want := map[string]any{
		"id":     "run-1",
		"status": "passed",
		"nested": map[string]any{
			"name": "gateway",
		},
		"items": []any{
			map[string]any{
				"code": "OK",
			},
			"literal",
		},
		"emptyMap":   map[string]any{},
		"emptySlice": []any{},
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("StripVolatileFields mismatch:\n got: %#v\nwant: %#v", got, want)
	}

	// Verify caller input was not mutated.
	if orig["pid"] != float64(12345) || orig["correlationId"] != "corr-abc" {
		t.Fatalf("StripVolatileFields mutated input: %#v", orig)
	}
	nestedOrig := orig["nested"].(map[string]any)
	if nestedOrig["pid"] != float64(999) {
		t.Fatalf("StripVolatileFields mutated nested map: %#v", nestedOrig)
	}
}
