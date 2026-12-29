package checks

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

func newBoundaryPreset() config.Preset {
	return config.Preset{
		Deps: config.DepsRules{
			AllowedKbDeps: []string{
				"@kb-labs/sdk",
				"@kb-labs/sdk/*",
				"@kb-labs/devkit",
			},
			ForbiddenKbDeps: []string{
				"@kb-labs/core-*",
				"@kb-labs/adapters-*",
			},
		},
	}
}

func TestDepsRuleBoundary_ForbidsCorePlatformDependency(t *testing.T) {
	pkg := tempPackage(t, `{
	  "name": "@kb-labs/adapters-foo",
	  "devDependencies": {"@kb-labs/core-platform": "workspace:*"}
	}`)
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 1 {
		t.Fatalf("issues = %d, want 1; got %#v", len(issues), issues)
	}
	if !strings.Contains(issues[0].Message, "@kb-labs/core-platform") {
		t.Fatalf("issue message = %q, want core-platform mention", issues[0].Message)
	}
}

func TestDepsRuleBoundary_AllowsSdkDependency(t *testing.T) {
	pkg := tempPackage(t, `{
	  "name": "@kb-labs/adapters-foo",
	  "devDependencies": {"@kb-labs/sdk": "workspace:*", "@kb-labs/devkit": "workspace:*"}
	}`)
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 0 {
		t.Fatalf("issues = %#v, want none", issues)
	}
}

func TestDepsRuleBoundary_ForbidsSourceImport(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{
	  "name": "@kb-labs/adapters-foo",
	  "devDependencies": {"@kb-labs/sdk": "workspace:*", "@kb-labs/core-platform": "workspace:*"}
	}`), 0o644); err != nil {
		t.Fatalf("write pkg: %v", err)
	}
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	srcContent := `import { ILogger } from '@kb-labs/core-platform';
import { defineAdapterManifest } from '@kb-labs/sdk/adapters';
export const x = 1;
`
	if err := os.WriteFile(filepath.Join(srcDir, "index.ts"), []byte(srcContent), 0o644); err != nil {
		t.Fatalf("write src: %v", err)
	}
	pkg := workspace.Package{Name: "@kb-labs/adapters-foo", Dir: dir}
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 2 {
		t.Fatalf("issues = %d, want dependency and import boundary findings; got %#v", len(issues), issues)
	}
	if !strings.Contains(issues[0].Message, "@kb-labs/core-platform") {
		t.Fatalf("issue = %q, want core-platform mention", issues[0].Message)
	}
}

func TestDepsRuleBoundary_IgnoresImportsInCommentsAndStrings(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{
  "name": "@kb-labs/adapters-foo",
  "devDependencies": {"@kb-labs/sdk": "workspace:*"}
}`), 0o644); err != nil {
		t.Fatalf("write pkg: %v", err)
	}
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	srcContent := `/**
 * import { createAdapter } from '@kb-labs/adapters-blob-storage';
 */
const example = "import { createAdapter } from '@kb-labs/adapters-fs';";
import { defineAdapterManifest } from '@kb-labs/sdk/adapters';
export const x = 1;
`
	if err := os.WriteFile(filepath.Join(srcDir, "index.ts"), []byte(srcContent), 0o644); err != nil {
		t.Fatalf("write src: %v", err)
	}
	pkg := workspace.Package{Name: "@kb-labs/adapters-foo", Dir: dir}
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 0 {
		t.Fatalf("issues = %#v, want none", issues)
	}
}

func TestDepsRuleBoundary_AllowlistFlagsUnknownKbDep(t *testing.T) {
	pkg := tempPackage(t, `{
	  "name": "@kb-labs/adapters-foo",
	  "devDependencies": {"@kb-labs/shared-cli-ui": "workspace:*"}
	}`)
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 1 {
		t.Fatalf("issues = %d, want 1; got %#v", len(issues), issues)
	}
	if !strings.Contains(issues[0].Message, "shared-cli-ui") {
		t.Fatalf("issue = %q, want shared-cli-ui mention", issues[0].Message)
	}
}

func TestDepsRuleBoundary_AllowsSelfAndNestedSdkPaths(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{
	  "name": "@kb-labs/adapters-foo",
	  "devDependencies": {"@kb-labs/sdk": "workspace:*"}
	}`), 0o644); err != nil {
		t.Fatalf("write pkg: %v", err)
	}
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	srcContent := `import { IPCTransport } from '@kb-labs/sdk/adapters/infra';
import { defineAdapterManifest } from '@kb-labs/sdk/adapters';
import { local } from '@kb-labs/adapters-foo/internal';
`
	if err := os.WriteFile(filepath.Join(srcDir, "index.ts"), []byte(srcContent), 0o644); err != nil {
		t.Fatalf("write src: %v", err)
	}
	pkg := workspace.Package{Name: "@kb-labs/adapters-foo", Dir: dir}
	issues := (&DepsRule{}).Check(pkg, newBoundaryPreset())
	if len(issues) != 0 {
		t.Fatalf("issues = %#v, want none", issues)
	}
}

func TestDepsRuleRequiresWorkspaceImportsToBeDeclaredOutsideSrc(t *testing.T) {
	pkg := tempPackage(t, `{"name":"@kb-labs/e2e-platform"}`)
	pkg.PnpmMember = true
	writePkgFile(t, pkg.Dir, "scripts/check.mjs", `await import('@kb-labs/core-platform');`)

	rule := &DepsRule{}
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 1 || !strings.Contains(issues[0].Message, `@kb-labs/core-platform`) {
		t.Fatalf("issues = %#v, want undeclared import from scripts/check.mjs", issues)
	}
	if issues[0].File != filepath.Join(pkg.Dir, "scripts/check.mjs") {
		t.Fatalf("issue file = %q, want the importing file", issues[0].File)
	}
}

func TestDepsRuleAcceptsOptionalWorkspaceDependency(t *testing.T) {
	pkg := tempPackage(t, `{"name":"@kb-labs/core-runtime","optionalDependencies":{"@kb-labs/gateway-core":"workspace:*"}}`)
	pkg.PnpmMember = true
	writePkgFile(t, pkg.Dir, "src/loader.ts", `await import('@kb-labs/gateway-core');`)

	rule := &DepsRule{}
	rule.SetWorkspace(&workspace.Workspace{Packages: []workspace.Package{
		{Name: pkg.Name, Dir: pkg.Dir, PnpmMember: true},
		{Name: "@kb-labs/gateway-core", PnpmMember: true},
	}})
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 0 {
		t.Fatalf("issues = %#v, optional workspace dependency is declared", issues)
	}
}

func TestDepsRuleRejectsWorkspaceDependencyWithoutPnpmMember(t *testing.T) {
	root := t.TempDir()
	writePkgFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writePkgFile(t, root, "packages/consumer/package.json", `{"name":"@kb-labs/consumer","dependencies":{"@kb-labs/absent":"workspace:*"}}`)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{
		Name: "packages", Category: config.CategoryConfig{Match: []string{"packages/*"}},
	}}}}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	var pkg workspace.Package
	for _, candidate := range ws.Packages {
		if candidate.Name == "@kb-labs/consumer" {
			pkg = candidate
		}
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 1 || !strings.Contains(issues[0].Message, `@kb-labs/absent`) {
		t.Fatalf("issues = %#v, want missing pnpm member @kb-labs/absent", issues)
	}
	if issues[0].File != filepath.Join(pkg.Dir, "package.json") {
		t.Fatalf("issue file = %q, want the declaring manifest", issues[0].File)
	}
}

func TestDepsRuleRejectsRelativeImportIntoWorkspacePackage(t *testing.T) {
	root := t.TempDir()
	writePkgFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writePkgFile(t, root, "packages/e2e/package.json", `{"name":"@kb-labs/e2e"}`)
	writePkgFile(t, root, "packages/core/package.json", `{"name":"@kb-labs/core"}`)
	writePkgFile(t, root, "packages/core/src/index.js", `export const value = true;`)
	writePkgFile(t, root, "packages/e2e/test/case.test.mjs", `import { value } from '../../core/src/index.js';`)

	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{
		Name: "packages", Category: config.CategoryConfig{Match: []string{"packages/*"}},
	}}}}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	var pkg workspace.Package
	for _, candidate := range ws.Packages {
		if candidate.Name == "@kb-labs/e2e" {
			pkg = candidate
		}
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 1 || !strings.Contains(issues[0].Message, "@kb-labs/core") {
		t.Fatalf("issues = %#v, want cross-package relative import", issues)
	}
}

func TestDepsRuleResolvesDottedExtensionlessRelativeImport(t *testing.T) {
	root := t.TempDir()
	writePkgFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writePkgFile(t, root, "packages/core/package.json", `{"name":"@kb-labs/core"}`)
	writePkgFile(t, root, "packages/core/src/foo.schema.ts", `export const schema = {};`)
	writePkgFile(t, root, "packages/app/package.json", `{"name":"@kb-labs/app"}`)
	writePkgFile(t, root, "packages/app/src/index.ts", `import { schema } from '../../core/src/foo.schema';`)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{
		Name: "packages", Category: config.CategoryConfig{Match: []string{"packages/*"}},
	}}}}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	var pkg workspace.Package
	for _, candidate := range ws.Packages {
		if candidate.Name == "@kb-labs/app" {
			pkg = candidate
		}
	}
	if pkg.Name == "" {
		t.Fatal("workspace package @kb-labs/app was not discovered")
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 1 || !strings.Contains(issues[0].Message, "@kb-labs/core") {
		t.Fatalf("issues = %#v, want cross-package relative import for dotted basename", issues)
	}
}

func TestDepsRuleIgnoresRelativeImportIntoNonPnpmFixturePackage(t *testing.T) {
	root := t.TempDir()
	writePkgFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writePkgFile(t, root, "packages/e2e/package.json", `{"name":"@kb-labs/e2e"}`)
	writePkgFile(t, root, "fixtures/update-adapter/package.json", `{"name":"@kb-labs/fixture-adapter"}`)
	writePkgFile(t, root, "fixtures/update-adapter/manifest.js", `export const manifest = {};`)
	writePkgFile(t, root, "packages/e2e/test/case.test.mjs", `import { manifest } from '../../../fixtures/update-adapter/manifest.js';`)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{
		Name: "packages", Category: config.CategoryConfig{Match: []string{"packages/*"}},
	}, {
		Name: "fixture", Category: config.CategoryConfig{Match: []string{"fixtures/*"}},
	}}}}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	var pkg workspace.Package
	for _, candidate := range ws.Packages {
		if candidate.Name == "@kb-labs/e2e" {
			pkg = candidate
		}
	}
	if pkg.Name == "" {
		t.Fatal("workspace package @kb-labs/e2e was not discovered")
	}
	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 0 {
		t.Fatalf("issues = %#v, non-pnpm packed fixture paths are data, not workspace package imports", issues)
	}
}

func TestDepsRuleDoesNotAttributeNestedNonWorkspacePackageImports(t *testing.T) {
	root := t.TempDir()
	writePkgFile(t, root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n")
	writePkgFile(t, root, "packages/e2e/package.json", `{"name":"@kb-labs/e2e"}`)
	writePkgFile(t, root, "packages/e2e/fixtures/plugin/package.json", `{"name":"@kb-labs/e2e-plugin-fixture"}`)
	writePkgFile(t, root, "packages/e2e/fixtures/plugin/src/index.js", `import '@kb-labs/core-platform';`)
	cfg := &config.DevkitConfig{Workspace: config.WorkspaceConfig{Categories: []config.NamedCategory{{
		Name: "packages", Category: config.CategoryConfig{Match: []string{"packages/*"}},
	}}}}
	ws, err := workspace.New(root, cfg)
	if err != nil {
		t.Fatalf("discover workspace: %v", err)
	}
	var pkg workspace.Package
	for _, candidate := range ws.Packages {
		if candidate.Name == "@kb-labs/e2e" {
			pkg = candidate
		}
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	if issues := rule.Check(pkg, config.Preset{}); len(issues) != 0 {
		t.Fatalf("issues = %#v, nested non-workspace fixture must not be attributed to parent", issues)
	}
}

func TestDepsRuleBoundary_RestrictsFactoryConstructionSubpathToAllowedPreset(t *testing.T) {
	base := newBoundaryPreset()
	base.Deps.ForbiddenKbImports = []string{"@kb-labs/plugin-execution-factory/construct"}
	allowed := base
	allowed.Deps.AllowedKbImports = []string{"@kb-labs/plugin-execution-factory/construct"}

	for _, test := range []struct {
		name          string
		preset        config.Preset
		want          int
		wantForbidden bool
	}{
		{name: "plane denied", preset: base, want: 2, wantForbidden: true},
		{name: "runtime allowed", preset: allowed, want: 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"name":"@kb-labs/sample","devDependencies":{"@kb-labs/plugin-execution-factory":"workspace:*"}}`), 0o644); err != nil {
				t.Fatalf("write package: %v", err)
			}
			srcDir := filepath.Join(dir, "src")
			if err := os.MkdirAll(srcDir, 0o755); err != nil {
				t.Fatalf("mkdir src: %v", err)
			}
			if err := os.WriteFile(filepath.Join(srcDir, "index.ts"), []byte(`import { createExecutionBackend } from '@kb-labs/plugin-execution-factory/construct';`), 0o644); err != nil {
				t.Fatalf("write src: %v", err)
			}
			pkg := workspace.Package{Name: "@kb-labs/sample", Dir: dir}
			issues := (&DepsRule{}).Check(pkg, test.preset)
			if len(issues) != test.want {
				t.Fatalf("issues = %#v, want %d", issues, test.want)
			}
			if test.wantForbidden {
				found := false
				for _, issue := range issues {
					if issue.Message == `forbidden import "@kb-labs/plugin-execution-factory/construct"` {
						found = true
					}
				}
				if !found {
					t.Fatalf("issues = %#v, want the constructor-boundary refusal", issues)
				}
			}
		})
	}
}

func TestMatchPatternHandlesGlobAndPrefix(t *testing.T) {
	cases := []struct {
		s, pattern string
		want       bool
	}{
		{"@kb-labs/core-platform", "@kb-labs/core-*", true},
		{"@kb-labs/core-runtime", "@kb-labs/core-*", true},
		{"@kb-labs/sdk", "@kb-labs/sdk", true},
		{"@kb-labs/sdk/adapters", "@kb-labs/sdk", true},
		{"@kb-labs/sdk/adapters/infra", "@kb-labs/sdk/*", true},
		{"@kb-labs/sdk", "@kb-labs/sdk/*", true},
		{"@kb-labs/shared-cli", "@kb-labs/core-*", false},
		{"@kb-labs/adapters-x", "@kb-labs/sdk", false},
	}
	for _, c := range cases {
		got := matchPattern(c.s, c.pattern)
		if got != c.want {
			t.Errorf("matchPattern(%q, %q) = %v, want %v", c.s, c.pattern, got, c.want)
		}
	}
}

// audit: F-ARCH-02
func TestResolveRelativeImportEmittedExtensions(t *testing.T) {
	root := t.TempDir()
	from := filepath.Join(root, "test", "case.ts")
	for _, pair := range [][2]string{{".js", ".ts"}, {".js", ".tsx"}, {".jsx", ".ts"}, {".jsx", ".tsx"}, {".mjs", ".mts"}, {".cjs", ".cts"}} {
		name := strings.TrimPrefix(pair[1], ".") + "/module"
		writePkgFile(t, root, name+pair[1], "export {}")
		got, ok := resolveRelativeImport(from, "../"+name+pair[0])
		if !ok || got != filepath.Join(root, name+pair[1]) {
			t.Errorf("%s to %s: got %q, resolved=%v", pair[0], pair[1], got, ok)
		}
	}
	if path, ok := resolveRelativeImport(from, "../ts/module.mjs"); ok {
		t.Fatalf("an ESM-only .mjs reference should not resolve to %q", path)
	}
	writePkgFile(t, root, "actual.js", "export {}")
	writePkgFile(t, root, "actual.ts", "export {}")
	if got, ok := resolveRelativeImport(from, "../actual.js"); !ok || got != filepath.Join(root, "actual.js") {
		t.Errorf("exact match should take precedence, got %q", got)
	}
}

// case: S-475.1
func TestDepsRuleNeutralBoundaries_EnforcesNonKbPackageScopes(t *testing.T) {
	root := t.TempDir()
	coreDir := filepath.Join(root, "packages", "core")
	sdkDir := filepath.Join(root, "packages", "sdk")
	utilsDir := filepath.Join(root, "packages", "plain-utils")
	appDir := filepath.Join(root, "packages", "app")

	writePkgFile(t, coreDir, "package.json", `{"name":"@acme/core"}`)
	writePkgFile(t, sdkDir, "package.json", `{"name":"@acme/sdk"}`)
	writePkgFile(t, utilsDir, "package.json", `{"name":"plain-utils"}`)
	writePkgFile(t, appDir, "package.json", `{
	  "name": "@acme/app",
	  "dependencies": {
	    "zod": "^3.0.0",
	    "@acme/sdk": "workspace:*",
	    "plain-utils": "workspace:*",
	    "@acme/core": "workspace:*"
	  }
	}`)
	writePkgFile(t, appDir, "src/index.ts", `
import { z } from 'zod';
import { createClient } from '@acme/sdk/client';
import { slug } from 'plain-utils/strings';
import { secret } from '@acme/core/runtime';
export const ready = [z, createClient, slug, secret];
`)

	ws := &workspace.Workspace{
		Root: root,
		Packages: []workspace.Package{
			{Name: "@acme/core", Dir: coreDir, Category: "core"},
			{Name: "@acme/sdk", Dir: sdkDir, Category: "sdk"},
			{Name: "plain-utils", Dir: utilsDir, Category: "shared"},
			{Name: "@acme/app", Dir: appDir, Category: "apps"},
		},
	}
	preset := config.Preset{
		Deps: config.DepsRules{
			AllowedDeps: []string{"@acme/sdk", "plain-utils"},
		},
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	issues := rule.Check(ws.Packages[3], preset)
	if len(issues) != 2 {
		t.Fatalf("issues = %#v, want 2 (1 package.json dep + 1 source import for @acme/core)", issues)
	}
	for _, issue := range issues {
		if strings.Contains(issue.Message, "@kb-labs/sdk") {
			t.Fatalf("neutral boundary message leaked @kb-labs/sdk: %q", issue.Message)
		}
		if !strings.Contains(issue.Message, "@acme/core") {
			t.Fatalf("issue message = %q, want @acme/core mention", issue.Message)
		}
	}
}

// case: S-475.1
func TestDepsRuleNeutralBoundaries_ForbidsExternalDepsAndImports(t *testing.T) {
	root := t.TempDir()
	sdkDir := filepath.Join(root, "packages", "sdk")
	uiDir := filepath.Join(root, "packages", "ui")

	writePkgFile(t, sdkDir, "package.json", `{"name":"@acme/sdk"}`)
	writePkgFile(t, uiDir, "package.json", `{
	  "name": "@acme/ui",
	  "dependencies": {
	    "react": "^18.0.0",
	    "antd": "^5.0.0",
	    "@acme/sdk": "workspace:*"
	  }
	}`)
	writePkgFile(t, uiDir, "src/view.tsx", `
import React from 'react';
import fs from 'node:fs';
import Button from 'antd/es/button';
import { pub } from '@acme/sdk/public';
import { internalOnly } from '@acme/sdk/internal';
export const v = [React, fs, Button, pub, internalOnly];
`)

	ws := &workspace.Workspace{
		Root: root,
		Packages: []workspace.Package{
			{Name: "@acme/sdk", Dir: sdkDir, Category: "sdk"},
			{Name: "@acme/ui", Dir: uiDir, Category: "ui"},
		},
	}
	preset := config.Preset{
		Deps: config.DepsRules{
			AllowedDeps:      []string{"@acme/sdk"},
			ForbiddenDeps:    []string{"antd"},
			AllowedImports:   []string{"@acme/sdk/public"},
			ForbiddenImports: []string{"node:*", "antd", "@acme/sdk/internal"},
		},
	}
	rule := &DepsRule{}
	rule.SetWorkspace(ws)
	issues := rule.Check(ws.Packages[1], preset)
	if len(issues) != 4 {
		t.Fatalf("issues = %#v, want 4 (antd dep + node:fs import + antd/es/button import + @acme/sdk/internal import)", issues)
	}
	for _, issue := range issues {
		if strings.Contains(issue.Message, "@kb-labs/sdk") {
			t.Fatalf("neutral boundary message leaked @kb-labs/sdk: %q", issue.Message)
		}
	}
}

// case: S-475.1
func TestDepsRuleNeutralBoundaries_IsolatePeersBlocksSameCategorySiblings(t *testing.T) {
	root := t.TempDir()
	sdkDir := filepath.Join(root, "packages", "sdk")
	featADir := filepath.Join(root, "packages", "feature-a")
	featBDir := filepath.Join(root, "packages", "feature-b")

	writePkgFile(t, sdkDir, "package.json", `{"name":"@acme/sdk"}`)
	writePkgFile(t, featBDir, "package.json", `{"name":"@acme/feature-b"}`)
	writePkgFile(t, featADir, "package.json", `{
	  "name": "@acme/feature-a",
	  "dependencies": {
	    "@acme/sdk": "workspace:*",
	    "@acme/feature-b": "workspace:*"
	  }
	}`)
	writePkgFile(t, featADir, "src/index.ts", `
import { sdk } from '@acme/sdk';
import { b } from '@acme/feature-b/api';
export const a = [sdk, b];
`)

	ws := &workspace.Workspace{
		Root: root,
		Packages: []workspace.Package{
			{Name: "@acme/sdk", Dir: sdkDir, Category: "sdk"},
			{Name: "@acme/feature-a", Dir: featADir, Category: "features"},
			{Name: "@acme/feature-b", Dir: featBDir, Category: "features"},
		},
	}

	rule := &DepsRule{}
	rule.SetWorkspace(ws)

	// 1. IsolatePeers without explicit allowlist rejects sibling dependency + import.
	isolatedPreset := config.Preset{
		Deps: config.DepsRules{
			IsolatePeers: true,
		},
	}
	issues := rule.Check(ws.Packages[1], isolatedPreset)
	if len(issues) != 2 {
		t.Fatalf("isolated issues = %#v, want 2 (peer dep + peer import)", issues)
	}
	for _, issue := range issues {
		if !strings.Contains(issue.Message, "isolate_peers") || !strings.Contains(issue.Message, "features") {
			t.Fatalf("issue message = %q, want isolate_peers and category mention", issue.Message)
		}
	}

	// 2. Explicit AllowedDeps exception overrides IsolatePeers for permitted peer.
	exemptPreset := config.Preset{
		Deps: config.DepsRules{
			IsolatePeers: true,
			AllowedDeps:  []string{"@acme/sdk", "@acme/feature-b"},
		},
	}
	if exemptIssues := rule.Check(ws.Packages[1], exemptPreset); len(exemptIssues) != 0 {
		t.Fatalf("exempt issues = %#v, want 0 when peer is explicitly allowed", exemptIssues)
	}
}

// case: S-475.1
func TestDepsRuleNeutralBoundaries_AllowedImportsAndLegacyCompatibility(t *testing.T) {
	root := t.TempDir()
	sdkDir := filepath.Join(root, "packages", "sdk")
	appDir := filepath.Join(root, "packages", "app")

	writePkgFile(t, sdkDir, "package.json", `{"name":"@acme/sdk"}`)
	writePkgFile(t, appDir, "package.json", `{
	  "name": "@acme/app",
	  "dependencies": {
	    "@acme/sdk": "workspace:*",
	    "@kb-labs/core-platform": "workspace:*"
	  }
	}`)
	writePkgFile(t, appDir, "src/index.ts", `
import { pub } from '@acme/sdk/public';
import { priv } from '@acme/sdk/private';
export const x = [pub, priv];
`)

	ws := &workspace.Workspace{
		Root: root,
		Packages: []workspace.Package{
			{Name: "@acme/sdk", Dir: sdkDir, Category: "sdk"},
			{Name: "@acme/app", Dir: appDir, Category: "apps"},
		},
	}

	rule := &DepsRule{}
	rule.SetWorkspace(ws)

	// AllowedImports constrains internal workspace subpaths when set alone.
	importPreset := config.Preset{
		Deps: config.DepsRules{
			AllowedImports: []string{"@acme/sdk/public"},
		},
	}
	importIssues := rule.Check(ws.Packages[1], importPreset)
	if len(importIssues) != 1 || importIssues[0].Message != `import "@acme/sdk/private" is not in allowed_imports` {
		t.Fatalf("importIssues = %#v, want exact allowed_imports violation on @acme/sdk/private", importIssues)
	}

	// Legacy *_kb_* rules continue checking @kb-labs/* while ignoring @acme/*.
	legacyIssues := rule.Check(ws.Packages[1], newBoundaryPreset())
	if len(legacyIssues) != 1 || !strings.Contains(legacyIssues[0].Message, "@kb-labs/core-platform") {
		t.Fatalf("legacyIssues = %#v, want only @kb-labs/core-platform flagged by legacy rules", legacyIssues)
	}
}
