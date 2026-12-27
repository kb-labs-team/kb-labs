package wizard

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/catalog"
	"github.com/kb-labs/create/v2/contracts"
	"github.com/kb-labs/create/v2/scenario"
	"github.com/kb-labs/create/v2/secrets"
)

func productTestCatalog(t *testing.T, extraConfig ...catalog.ConfigRequirement) catalog.Catalog {
	t.Helper()
	source, err := catalog.Seal(catalog.Catalog{
		Channels: map[contracts.Channel]string{contracts.ChannelStable: "2.122.0"},
		Platforms: []catalog.PlatformBundle{{
			ID:               "platform",
			Version:          "2.122.0",
			Package:          "@kb/platform",
			Tarball:          "https://example.test/platform.tgz",
			SHA256:           "platform",
			Host:             &contracts.HostSpec{Command: "kb-host", HealthURL: "http://127.0.0.1:4000/health"},
			Profiles:         selectionProfiles(),
			ServiceSelection: selectionMetadata(),
			Config:           extraConfig,
			AdapterRefs: []catalog.AdapterRef{{
				ID: "sqlite-stores", Version: "1.0.0",
				Package: "@kb/sqlite-stores", SHA256: "sqlite-stores",
			}},
		}},
		Adapters: []catalog.Adapter{{
			Component: catalog.Component{
				ID: "sqlite-stores", Version: "1.0.0",
				Package: "@kb/sqlite-stores", Tarball: "https://example.test/sqlite-stores.tgz", SHA256: "sqlite-stores",
			},
			Provides: []string{"documentDatabase"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return source
}

// case: S-409.3
func TestDetectGitRepoRoot(t *testing.T) {
	repo := t.TempDir()
	if err := os.Mkdir(filepath.Join(repo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(repo, "packages", "app")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	got, ok := DetectGitRepoRoot(nested)
	if !ok {
		t.Fatal("expected git repo to be detected")
	}
	want, _ := filepath.EvalSymlinks(repo)
	if got != want {
		t.Fatalf("DetectGitRepoRoot = %q, want %q", got, want)
	}

	plain := t.TempDir()
	if _, ok := DetectGitRepoRoot(plain); ok {
		t.Fatal("expected plain dir not to be detected as git repo")
	}
}

// case: S-409.1, S-409.3
func TestRequestProductDefaultPresetAndEnvKeySkip(t *testing.T) {
	source := productTestCatalog(t)
	root := filepath.Join(t.TempDir(), "platform")
	plainCwd := t.TempDir()
	var out bytes.Buffer
	// Select default (1 = Full AI Control Plane), Enter on summary card to install.
	res, err := RequestProduct(source, root, ProductIO{
		In:        bytes.NewBufferString("\n\n"),
		Out:       &out,
		Cwd:       plainCwd,
		LookupEnv: func(key string) (string, bool) { return "sk-from-env", key == "OPENAI_API_KEY" },
	})
	if err != nil {
		t.Fatalf("RequestProduct: %v\noutput:\n%s", err, out.String())
	}
	if res.Preset.ID != "ai-control-plane" {
		t.Fatalf("preset = %q, want ai-control-plane", res.Preset.ID)
	}
	wantComponents := []string{"mcp", "studio", "workflow"}
	if res.Request.Components == nil || !reflect.DeepEqual(*res.Request.Components, wantComponents) {
		t.Fatalf("components = %v, want %v", res.Request.Components, wantComponents)
	}
	wantPlugins := []string{"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/review", "@kb-labs/commit", "@kb-labs/release", "@kb-labs/workflow-studio"}
	if !reflect.DeepEqual(res.Request.MarketplaceInstallSpecs, wantPlugins) {
		t.Fatalf("plugins = %v, want %v", res.Request.MarketplaceInstallSpecs, wantPlugins)
	}
	if !strings.Contains(out.String(), "Using OPENAI_API_KEY from environment") {
		t.Fatalf("expected env key detection notice in output:\n%s", out.String())
	}
	if strings.Contains(out.String(), "sk-from-env") {
		t.Fatal("secret env key value leaked into output")
	}
	if strings.Contains(out.String(), "Connect current repo") {
		t.Fatal("should not prompt for repo when outside a git repo")
	}
}

// case: S-409.3
func TestRequestProductCapturesOptionalAPIKeyWhenCatalogDeclaresSlot(t *testing.T) {
	source := productTestCatalog(t, catalog.ConfigRequirement{
		ID: "openai.apiKey", Path: "/platform/adapterOptions/llm/apiKey", Secret: true, Optional: true, Env: "OPENAI_API_KEY",
	})
	root := filepath.Join(t.TempDir(), "platform")
	pending := map[string]secrets.PendingSecret{}
	var out bytes.Buffer
	res, err := RequestProduct(source, root, ProductIO{
		In:             bytes.NewBufferString("2\n\n"),
		Out:            &out,
		Cwd:            t.TempDir(),
		LookupEnv:      func(string) (string, bool) { return "", false },
		ReadSecret:     func() (string, error) { return "sk-typed-secret-123", nil },
		PendingSecrets: pending,
	})
	if err != nil {
		t.Fatalf("RequestProduct: %v\noutput:\n%s", err, out.String())
	}
	if res.Preset.ID != "custom-plugins" {
		t.Fatalf("preset = %q, want custom-plugins", res.Preset.ID)
	}
	if !res.APIKeySaved || pending["openai.apiKey"].Value != "sk-typed-secret-123" {
		t.Fatalf("expected openai.apiKey in PendingSecrets, got %+v (saved=%v)", pending, res.APIKeySaved)
	}
	if strings.Contains(out.String(), "sk-typed-secret-123") {
		t.Fatal("typed secret API key leaked into output")
	}
}

// case: S-409.1
func TestRequestProductCancelReturnsErrCancelled(t *testing.T) {
	source := productTestCatalog(t)
	root := filepath.Join(t.TempDir(), "platform")
	var out bytes.Buffer
	_, err := RequestProduct(source, root, ProductIO{
		In:  bytes.NewBufferString("q\n"),
		Out: &out,
		Cwd: t.TempDir(),
	})
	if !errors.Is(err, ErrCancelled) {
		t.Fatalf("err = %v, want ErrCancelled", err)
	}
}

// case: S-409.4
func TestCompilePresetRequestCoversAllPresets(t *testing.T) {
	source := productTestCatalog(t)
	root := filepath.Join(t.TempDir(), "platform")
	wantPluginsByPreset := map[string][]string{
		"ai-control-plane": {"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/review", "@kb-labs/commit", "@kb-labs/release", "@kb-labs/workflow-studio"},
		"custom-plugins":   {"@kb-labs/agents", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		"git-release":      {"@kb-labs/commit", "@kb-labs/review", "@kb-labs/release", "@kb-labs/mind", "@kb-labs/workflow-studio"},
		"minimal":          nil,
	}
	for _, p := range scenario.ProductPresets() {
		req, err := CompilePresetRequest(source, root, p, ProductIO{})
		if p.AccessMode == "secured" {
			if err == nil || !strings.Contains(err.Error(), "admin.email") {
				t.Fatalf("CompilePresetRequest(%q) expected missing admin.email error from scenario.Compile, got %v", p.ID, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("CompilePresetRequest(%q): %v", p.ID, err)
		}
		wantComponents := scenario.SortedComponents(p.Components)
		if req.Components == nil || !reflect.DeepEqual(*req.Components, wantComponents) {
			t.Fatalf("preset %q components = %v, want %v", p.ID, req.Components, wantComponents)
		}
		wantPlugins, ok := wantPluginsByPreset[p.ID]
		if !ok {
			t.Fatalf("missing expected plugins entry for preset %q", p.ID)
		}
		if len(req.MarketplaceInstallSpecs) != len(wantPlugins) || !reflect.DeepEqual(req.MarketplaceInstallSpecs, wantPlugins) {
			t.Fatalf("preset %q plugins = %v, want %v", p.ID, req.MarketplaceInstallSpecs, wantPlugins)
		}
		if p.ID == "minimal" && (len(*req.Components) != 0 || len(req.MarketplaceInstallSpecs) != 0) {
			t.Fatalf("minimal preset components=%v plugins=%v, want both empty", *req.Components, req.MarketplaceInstallSpecs)
		}
		if p.ID == "custom-plugins" && slices.Contains(req.MarketplaceInstallSpecs, "@kb-labs/commit") {
			t.Fatalf("custom-plugins preset must not include @kb-labs/commit: %v", req.MarketplaceInstallSpecs)
		}
		if !strings.Contains(req.Values["gateway.access.mode"], "local") {
			t.Fatalf("local preset missing gateway.access.mode: %v", req.Values)
		}
	}
}

// case: S-409.2
func TestRunInstalledDashboardMenu(t *testing.T) {
	var out bytes.Buffer
	action, err := RunInstalledDashboard(bytes.NewBufferString("1\n"), &out, InstalledStatus{
		Version:      "2.122.0",
		Channel:      "stable",
		PlatformRoot: "/tmp/kb",
		StudioURL:    "http://127.0.0.1:4000",
		Running:      true,
		Healthy:      true,
	})
	if err != nil {
		t.Fatalf("RunInstalledDashboard: %v", err)
	}
	if action != "open-studio" {
		t.Fatalf("action = %q, want open-studio", action)
	}
	if !strings.Contains(out.String(), "http://127.0.0.1:4000") || !strings.Contains(out.String(), "Running & healthy") {
		t.Fatalf("unexpected dashboard output:\n%s", out.String())
	}
}
