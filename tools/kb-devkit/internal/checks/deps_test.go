package checks

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveRelativeImportMapsJavaScriptExtensionsToTypeScript(t *testing.T) {
	tests := []struct {
		name   string
		spec   string
		target string
	}{
		{name: "js to ts", spec: "./module.js", target: "module.ts"},
		{name: "js to tsx", spec: "./module.js", target: "module.tsx"},
		{name: "jsx to tsx", spec: "./module.jsx", target: "module.tsx"},
		{name: "mjs to mts", spec: "./module.mjs", target: "module.mts"},
		{name: "cjs to cts", spec: "./module.cjs", target: "module.cts"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			fromFile := filepath.Join(dir, "consumer.ts")
			if err := os.WriteFile(filepath.Join(dir, tt.target), nil, 0o644); err != nil {
				t.Fatalf("write target: %v", err)
			}

			resolved, ok := resolveRelativeImport(fromFile, tt.spec)
			if !ok {
				t.Fatalf("resolveRelativeImport(%q) failed", tt.spec)
			}
			want := filepath.Join(dir, tt.target)
			if resolved != want {
				t.Fatalf("resolved = %q, want %q", resolved, want)
			}
		})
	}
}

func TestResolveRelativeImportPrefersExistingJavaScriptFile(t *testing.T) {
	dir := t.TempDir()
	fromFile := filepath.Join(dir, "consumer.ts")
	jsFile := filepath.Join(dir, "module.js")
	if err := os.WriteFile(jsFile, nil, 0o644); err != nil {
		t.Fatalf("write JavaScript file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "module.ts"), nil, 0o644); err != nil {
		t.Fatalf("write TypeScript fallback: %v", err)
	}

	resolved, ok := resolveRelativeImport(fromFile, "./module.js")
	if !ok {
		t.Fatal("resolveRelativeImport(\"./module.js\") failed")
	}
	if resolved != jsFile {
		t.Fatalf("resolved = %q, want existing JavaScript file %q", resolved, jsFile)
	}
}
