package config

import (
	"strings"
	"testing"
)

func TestResolvePresetMergesBuiltInAndUserPreset(t *testing.T) {
	cfg := &DevkitConfig{
		Presets: map[string]Preset{
			"custom-cli": {
				Extends:  "node-cli",
				Language: "typescript",
				PackageJSON: PackageJSONRules{
					RequiredDevDeps: map[string]string{
						"tsx": "^4.0.0",
					},
				},
				Structure: StructureRules{
					RequiredFiles: []string{"src/index.ts", "README.md", "bin/devkit.ts"},
				},
			},
		},
	}

	got, err := ResolvePreset("custom-cli", cfg)
	if err != nil {
		t.Fatalf("ResolvePreset error: %v", err)
	}

	if got.Language != "typescript" {
		t.Fatalf("Language = %q, want typescript", got.Language)
	}
	if got.PackageJSON.RequiredDevDeps["tsx"] != "^4.0.0" {
		t.Fatalf("tsx version = %q, want ^4.0.0", got.PackageJSON.RequiredDevDeps["tsx"])
	}
	if got.PackageJSON.RequiredDevDeps["typescript"] != "^5" {
		t.Fatalf("typescript version = %q, want inherited generic default", got.PackageJSON.RequiredDevDeps["typescript"])
	}
	if len(got.Structure.RequiredFiles) != 3 {
		t.Fatalf("RequiredFiles = %#v, want child override", got.Structure.RequiredFiles)
	}
}

func TestResolvePresetDetectsCyclesAndUnknownPresets(t *testing.T) {
	cfg := &DevkitConfig{
		Presets: map[string]Preset{
			"a": {Extends: "b"},
			"b": {Extends: "a"},
		},
	}

	if _, err := ResolvePreset("a", cfg); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("ResolvePreset cycle error = %v, want cycle error", err)
	}

	if _, err := ResolvePreset("missing", &DevkitConfig{}); err == nil || !strings.Contains(err.Error(), "unknown preset") {
		t.Fatalf("ResolvePreset unknown error = %v, want unknown preset error", err)
	}
}

// case: S-475.1
func TestParseYAMLAndResolvePresetMergesNeutralBoundariesAndFastFlag(t *testing.T) {
	yamlData := []byte(`schemaVersion: 2
presets:
  base-zone:
    language: typescript
    dependencies:
      allowed_deps: ["@acme/sdk"]
      forbidden_deps: ["antd"]
      allowed_imports: ["@acme/sdk/public"]
      forbidden_imports: ["node:*"]
      isolate_peers: true
  child-zone:
    extends: base-zone
    dependencies:
      allowed_deps: ["@acme/sdk", "@acme/core"]
custom_checks:
  - name: static-lint
    run: node scripts/lint.mjs
    fast: true
    scope: workspace
  - name: built-lint
    run: node scripts/built-lint.mjs
    fast: true
    requires_build: ["@acme/core"]
    scope: workspace
`)
	cfg, err := parseYAMLBytes(yamlData)
	if err != nil {
		t.Fatalf("parseYAMLBytes: %v", err)
	}
	resolved, err := ResolvePreset("child-zone", cfg)
	if err != nil {
		t.Fatalf("ResolvePreset: %v", err)
	}
	if len(resolved.Deps.AllowedDeps) != 2 || resolved.Deps.AllowedDeps[1] != "@acme/core" {
		t.Fatalf("AllowedDeps = %#v, want child override [@acme/sdk @acme/core]", resolved.Deps.AllowedDeps)
	}
	if len(resolved.Deps.ForbiddenDeps) != 1 || resolved.Deps.ForbiddenDeps[0] != "antd" {
		t.Fatalf("ForbiddenDeps = %#v, want inherited [antd]", resolved.Deps.ForbiddenDeps)
	}
	if len(resolved.Deps.AllowedImports) != 1 || resolved.Deps.AllowedImports[0] != "@acme/sdk/public" {
		t.Fatalf("AllowedImports = %#v, want inherited [@acme/sdk/public]", resolved.Deps.AllowedImports)
	}
	if len(resolved.Deps.ForbiddenImports) != 1 || resolved.Deps.ForbiddenImports[0] != "node:*" {
		t.Fatalf("ForbiddenImports = %#v, want inherited [node:*]", resolved.Deps.ForbiddenImports)
	}
	if !resolved.Deps.IsolatePeers {
		t.Fatalf("IsolatePeers = false, want inherited true")
	}
	if len(cfg.Custom) != 2 || !cfg.Custom[0].IsFast() || cfg.Custom[1].IsFast() {
		t.Fatalf("Custom checks IsFast = (%v, %v), want (true, false when requires_build is set)",
			cfg.Custom[0].IsFast(), cfg.Custom[1].IsFast())
	}
}
