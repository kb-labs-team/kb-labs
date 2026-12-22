package checks

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kb-labs/devkit/internal/config"
	"github.com/kb-labs/devkit/internal/workspace"
)

func TestStudioStandardsRuleDetectsPluginViolations(t *testing.T) {
	dir := t.TempDir()
	studioDir := filepath.Join(dir, "src", "studio", "pages")
	if err := os.MkdirAll(studioDir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := `import type { DataNode } from 'antd/es/tree';
import { UIButton } from '@kb-labs/sdk/studio';
export function Page() {
  return (
    <div style={{ color: '#ff4d4f', transition: 'opacity 120ms ease' }}>
      <select><option>a</option></select>
      <UISpin size="large" />
      <UIPopconfirm title="Delete?" onConfirm={() => {}}>
        <UIButton>Delete</UIButton>
      </UIPopconfirm>
    </div>
  );
}
`
	if err := os.WriteFile(filepath.Join(studioDir, "Page.tsx"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	pkg := workspace.Package{Name: "@kb-labs/demo", Dir: dir, RelPath: "plugins/demo", Category: "plugin-entry"}
	rule := &StudioStandardsRule{}
	if !rule.AppliesToPackage(pkg) {
		t.Fatal("expected rule to apply to plugin with src/studio")
	}

	issues := rule.Check(pkg, config.Preset{})
	if len(issues) != 6 {
		t.Fatalf("got %d issues, want 6: %#v", len(issues), issues)
	}
}

func TestStudioStandardsRuleAllowsValidUsageAndIgnores(t *testing.T) {
	dir := t.TempDir()
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	tsx := `import { UISpin, UISpinIndicator } from '@kb-labs/studio-ui-kit';
export const Ok = () => (
  <div style={{ color: 'var(--text-primary)', transition: 'opacity var(--motion-fast) var(--ease-out)' }}>
    <UISpin size="small" />
    <UISpinIndicator size="large" />
    <span style={{ color: '#fff' /* studio-standards-ignore: preview swatch */ }} />
    <a href="#abcdef">jump</a>
  </div>
);
`
	css := `#abcdef {
  color: var(--text-primary);
  transition: color var(--motion-fast) var(--ease-out);
}
`
	if err := os.WriteFile(filepath.Join(srcDir, "Ok.tsx"), []byte(tsx), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "ok.css"), []byte(css), 0o644); err != nil {
		t.Fatal(err)
	}

	pkg := workspace.Package{Name: "@kb-labs/studio-app", Dir: dir, RelPath: "studio/app", Category: "spa"}
	issues := (&StudioStandardsRule{}).Check(pkg, config.Preset{})
	if len(issues) != 0 {
		t.Fatalf("expected 0 issues, got %#v", issues)
	}
}

func TestStudioStandardsRuleSkipsNonStudioPackages(t *testing.T) {
	dir := t.TempDir()
	pkg := workspace.Package{Name: "@kb-labs/core", Dir: dir, RelPath: "core/demo", Category: "ts-lib"}
	if (&StudioStandardsRule{}).AppliesToPackage(pkg) {
		t.Fatal("expected rule to skip non-studio package")
	}
}

func TestStudioStandardsRuleIgnoresCommentsAndTestFiles(t *testing.T) {
	dir := t.TempDir()
	studioDir := filepath.Join(dir, "src", "studio")
	if err := os.MkdirAll(studioDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(studioDir, "foo.test.tsx"), []byte("const c = '#ff0000';\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(studioDir, "foo.tsx"), []byte("// const c = '#ff0000';\n/*\ncolor: #ff0000;\n*/\nexport const X = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pkg := workspace.Package{Name: "@kb-labs/demo", Dir: dir, RelPath: "plugins/demo"}
	issues := (&StudioStandardsRule{}).Check(pkg, config.Preset{})
	if len(issues) != 0 {
		for _, issue := range issues {
			if !strings.Contains(issue.Message, "") {
				t.Log(issue)
			}
		}
		t.Fatalf("expected 0 issues, got %#v", issues)
	}
}
