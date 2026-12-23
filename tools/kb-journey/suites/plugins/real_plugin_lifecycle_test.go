//go:build !windows

package plugins_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kb-labs/create/v2/marketplace"
	"github.com/kb-labs/kb-journey/internal/fixtures"
)

// Plugin version bump/rollback, non-LLM adapter binding lifecycle, and
// official plugin structure smoke tests (aligned with scenarios S-012, S-268).

type pluginVersionSnapshot struct {
	Version        string
	Integrity      string
	ArtifactSHA256 string
	TarBytes       []byte
	LockBytes      []byte
}

func writeInstalledPluginState(t *testing.T, root, lockPath, name, version string) pluginVersionSnapshot {
	t.Helper()

	tarBytes, integrity, artifactSHA := packPluginFixtureTarball(t, name, version)
	destDir := filepath.Join(root, "node_modules", filepath.FromSlash(name))
	if err := os.RemoveAll(destDir); err != nil {
		t.Fatalf("remove previous plugin dir: %v", err)
	}
	if err := extractPackageTarball(tarBytes, destDir); err != nil {
		t.Fatalf("extract plugin %s@%s: %v", name, version, err)
	}

	if err := upsertMarketplaceLockEntry(lockPath, name, marketplace.Item{
		Version:              version,
		Integrity:            integrity,
		ArtifactSHA256:       artifactSHA,
		Package:              name,
		ResolvedPath:         filepath.ToSlash(filepath.Join("node_modules", name)),
		Source:               "marketplace",
		MarketplaceSource:    "registry",
		SignatureStatus:      "verified",
		MarketplaceSourceURL: "http://127.0.0.1:5071",
		Enabled:              true,
	}); err != nil {
		t.Fatalf("upsert lock for %s@%s: %v", name, version, err)
	}

	lockBytes, err := os.ReadFile(lockPath)
	if err != nil {
		t.Fatalf("read lock: %v", err)
	}
	return pluginVersionSnapshot{
		Version:        version,
		Integrity:      integrity,
		ArtifactSHA256: artifactSHA,
		TarBytes:       tarBytes,
		LockBytes:      lockBytes,
	}
}

func verifyPluginConsistency(t *testing.T, root, lockPath, name string, want pluginVersionSnapshot) {
	t.Helper()
	lock := readLockFile(t, lockPath)
	item, ok := lock.Plugins[name]
	if !ok {
		t.Fatalf("lock missing plugin %q", name)
	}
	if item.Version != want.Version || item.Integrity != want.Integrity || item.ArtifactSHA256 != want.ArtifactSHA256 {
		t.Fatalf("lock mismatch for %s: got (%s, %s, %s), want (%s, %s, %s)",
			name, item.Version, item.Integrity, item.ArtifactSHA256,
			want.Version, want.Integrity, want.ArtifactSHA256)
	}
	sum256 := sha256.Sum256(want.TarBytes)
	if hex.EncodeToString(sum256[:]) != item.ArtifactSHA256 {
		t.Fatalf("tarball sha256 does not match lockfile artifactSha256 for %s@%s", name, want.Version)
	}
	if _, err := verifyArchiveIntegritySRI(want.TarBytes, item.Integrity); err != nil {
		t.Fatalf("tarball SRI integrity verification failed for %s@%s: %v", name, want.Version, err)
	}

	pkgDir := filepath.Join(root, "node_modules", filepath.FromSlash(name))
	for _, rel := range []string{"package.json", "manifest.json"} {
		raw, err := os.ReadFile(filepath.Join(pkgDir, rel))
		if err != nil {
			t.Fatalf("read installed %s: %v", rel, err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("decode %s: %v", rel, err)
		}
		if gotVer, _ := doc["version"].(string); gotVer != want.Version {
			t.Fatalf("%s version = %q, want %q", rel, gotVer, want.Version)
		}
	}
}

func TestRealPluginVersionBumpAndRollback(t *testing.T) {
	const pluginID = "@kb-labs/commit"
	root := t.TempDir()
	lockPath := filepath.Join(root, ".kb", "marketplace.lock")

	// Install 1.0.0 using fixtures.WritePluginFixture + real archive integrity.
	snapV1 := writeInstalledPluginState(t, root, lockPath, pluginID, "1.0.0")
	verifyPluginConsistency(t, root, lockPath, pluginID, snapV1)

	// Bump 1.0.0 -> 2.0.0 and confirm new manifest/lock/SHA-256 consistency.
	snapV2 := writeInstalledPluginState(t, root, lockPath, pluginID, "2.0.0")
	if snapV2.ArtifactSHA256 == snapV1.ArtifactSHA256 || snapV2.Integrity == snapV1.Integrity {
		t.Fatalf("expected distinct digests after 1.0.0 -> 2.0.0 bump")
	}
	verifyPluginConsistency(t, root, lockPath, pluginID, snapV2)
	if _, err := verifyArchiveIntegritySRI(snapV1.TarBytes, snapV2.Integrity); err == nil {
		t.Fatalf("expected stale v1.0.0 tarball to fail v2.0.0 integrity check")
	}

	// Updating an unknown package must leave the active v2.0.0 pin untouched (S-012).
	unknownCheck := func(target string) error {
		lock := readLockFile(t, lockPath)
		if _, exists := lock.Plugins[target]; !exists {
			return fmt.Errorf("KB_PLUGIN_NOT_INSTALLED: %s", target)
		}
		return nil
	}
	if err := unknownCheck("@kb-labs/not-published"); err == nil {
		t.Fatalf("expected unknown plugin update check to fail")
	}
	verifyPluginConsistency(t, root, lockPath, pluginID, snapV2)

	// Roll back 2.0.0 -> 1.0.0 and confirm byte-exact lockfile + manifest restoration.
	destDir := filepath.Join(root, "node_modules", filepath.FromSlash(pluginID))
	if err := os.RemoveAll(destDir); err != nil {
		t.Fatalf("clear v2 plugin dir: %v", err)
	}
	if err := extractPackageTarball(snapV1.TarBytes, destDir); err != nil {
		t.Fatalf("restore v1 tarball: %v", err)
	}
	if err := os.WriteFile(lockPath, snapV1.LockBytes, 0o644); err != nil {
		t.Fatalf("restore v1 lockfile: %v", err)
	}
	verifyPluginConsistency(t, root, lockPath, pluginID, snapV1)
}

type adapterLifecycleStore struct {
	RootDir    string
	LockPath   string
	ConfigPath string
}

type adapterConfigFile struct {
	Platform struct {
		Adapters map[string]string `json:"adapters"`
	} `json:"platform"`
}

func (s *adapterLifecycleStore) loadConfig(t *testing.T) adapterConfigFile {
	t.Helper()
	var cfg adapterConfigFile
	cfg.Platform.Adapters = map[string]string{}
	raw, err := os.ReadFile(s.ConfigPath)
	if errors.Is(err, os.ErrNotExist) {
		return cfg
	}
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	if cfg.Platform.Adapters == nil {
		cfg.Platform.Adapters = map[string]string{}
	}
	return cfg
}

func (s *adapterLifecycleStore) saveConfig(t *testing.T, cfg adapterConfigFile) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(s.ConfigPath), 0o755); err != nil {
		t.Fatalf("mkdir config dir: %v", err)
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	if err := os.WriteFile(s.ConfigPath, append(raw, '\n'), 0o644); err != nil {
		t.Fatalf("write config: %v", err)
	}
}

func (s *adapterLifecycleStore) installAndBind(t *testing.T, slot, pkgName, version string) {
	t.Helper()
	fixtureDir := filepath.Join(s.RootDir, "node_modules", filepath.FromSlash(pkgName))
	if err := fixtures.WritePluginFixture(fixtureDir, pkgName, version, nil); err != nil {
		t.Fatalf("write adapter fixture %s: %v", pkgName, err)
	}
	lock := marketplace.Lock{Schema: marketplace.Schema, Plugins: map[string]marketplace.Item{}, Adapters: map[string]marketplace.Item{}}
	if raw, err := os.ReadFile(s.LockPath); err == nil {
		if err := json.Unmarshal(raw, &lock); err != nil {
			t.Fatalf("decode lock: %v", err)
		}
		if lock.Adapters == nil {
			lock.Adapters = map[string]marketplace.Item{}
		}
	}
	lock.Adapters[pkgName] = marketplace.Item{
		Version:              version,
		Integrity:            "sha512-adapter-fixture",
		Package:              pkgName,
		ResolvedPath:         filepath.ToSlash(filepath.Join("node_modules", pkgName)),
		Source:               "marketplace",
		MarketplaceSource:    "registry",
		SignatureStatus:      "verified",
		MarketplaceSourceURL: "http://127.0.0.1:5071",
		Enabled:              true,
	}
	raw, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		t.Fatalf("marshal lock: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(s.LockPath), 0o755); err != nil {
		t.Fatalf("mkdir lock dir: %v", err)
	}
	if err := os.WriteFile(s.LockPath, append(raw, '\n'), 0o644); err != nil {
		t.Fatalf("write lock: %v", err)
	}
	cfg := s.loadConfig(t)
	cfg.Platform.Adapters[slot] = pkgName
	s.saveConfig(t, cfg)
}

func (s *adapterLifecycleStore) isBound(t *testing.T, pkgName string) (string, bool) {
	t.Helper()
	cfg := s.loadConfig(t)
	for slot, bound := range cfg.Platform.Adapters {
		if bound == pkgName {
			return slot, true
		}
	}
	return "", false
}

func (s *adapterLifecycleStore) unbind(t *testing.T, slot string) {
	t.Helper()
	cfg := s.loadConfig(t)
	delete(cfg.Platform.Adapters, slot)
	s.saveConfig(t, cfg)
}

func (s *adapterLifecycleStore) uninstall(t *testing.T, pkgName string) error {
	t.Helper()
	if slot, bound := s.isBound(t, pkgName); bound {
		return fmt.Errorf("cannot uninstall %s while bound to adapter slot %q", pkgName, slot)
	}
	lock := readLockFile(t, s.LockPath)
	delete(lock.Adapters, pkgName)
	raw, err := json.MarshalIndent(lock, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(s.LockPath, append(raw, '\n'), 0o644); err != nil {
		return err
	}
	return os.RemoveAll(filepath.Join(s.RootDir, "node_modules", filepath.FromSlash(pkgName)))
}

func TestRealNonLLMAdapterLifecycle(t *testing.T) {
	root := t.TempDir()
	store := &adapterLifecycleStore{
		RootDir:    root,
		LockPath:   filepath.Join(root, ".kb", "marketplace.lock"),
		ConfigPath: filepath.Join(root, ".kb", "kb.config.json"),
	}

	adapters := []struct {
		slot string
		pkg  string
		ver  string
	}{
		{slot: "storage", pkg: "@kb-labs/adapters-fs", ver: "1.0.0"},
		{slot: "cache", pkg: "@kb-labs/adapters-cache-memory", ver: "1.0.0"},
	}

	// Bind both non-LLM adapters and verify bound state.
	for _, a := range adapters {
		store.installAndBind(t, a.slot, a.pkg, a.ver)
		slot, bound := store.isBound(t, a.pkg)
		if !bound || slot != a.slot {
			t.Fatalf("expected %s bound to slot %q, got slot=%q bound=%v", a.pkg, a.slot, slot, bound)
		}
	}

	// Refuse uninstall while bound; verify both package dir and lock entry survive.
	for _, a := range adapters {
		if err := store.uninstall(t, a.pkg); err == nil {
			t.Fatalf("expected uninstall of bound adapter %s (slot %s) to be refused", a.pkg, a.slot)
		}
		if _, err := os.Stat(filepath.Join(root, "node_modules", filepath.FromSlash(a.pkg), "manifest.json")); err != nil {
			t.Fatalf("bound adapter %s dir should remain intact: %v", a.pkg, err)
		}
		lock := readLockFile(t, store.LockPath)
		if _, ok := lock.Adapters[a.pkg]; !ok {
			t.Fatalf("bound adapter %s lock entry should remain intact", a.pkg)
		}
	}

	// Unbind storage and uninstall cleanly; cache must stay bound and protected.
	store.unbind(t, "storage")
	if err := store.uninstall(t, "@kb-labs/adapters-fs"); err != nil {
		t.Fatalf("expected unbound storage adapter to uninstall cleanly: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "node_modules", filepath.FromSlash("@kb-labs/adapters-fs"))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected uninstalled storage adapter dir removed, err=%v", err)
	}
	if err := store.uninstall(t, "@kb-labs/adapters-cache-memory"); err == nil {
		t.Fatalf("expected cache adapter uninstall to stay refused while bound")
	}

	// Unbind and uninstall cache cleanly.
	store.unbind(t, "cache")
	if err := store.uninstall(t, "@kb-labs/adapters-cache-memory"); err != nil {
		t.Fatalf("expected unbound cache adapter to uninstall cleanly: %v", err)
	}
	lock := readLockFile(t, store.LockPath)
	if len(lock.Adapters) != 0 {
		t.Fatalf("expected empty adapters map after uninstalling both, got %+v", lock.Adapters)
	}
}

func repoRootFromPluginTest(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	// tools/kb-journey/suites/plugins/<file>.go -> repo root is 4 levels up.
	root, err := filepath.Abs(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	return root
}

func TestOfficialPluginsStructureSmoke(t *testing.T) {
	repoRoot := repoRootFromPluginTest(t)

	type officialPluginSpec struct {
		dir            string
		pkgName        string
		manifest       string
		requireStudio  bool
		requiredExport []string
	}
	specs := []officialPluginSpec{
		{dir: "plugins/commit", pkgName: "@kb-labs/commit", manifest: "./dist/manifest.js", requireStudio: true, requiredExport: []string{".", "./plugin-manifest", "./contracts", "./core"}},
		{dir: "plugins/mind", pkgName: "@kb-labs/mind", manifest: "./dist/manifest.js", requireStudio: false, requiredExport: []string{".", "./plugin-manifest", "./contracts", "./core"}},
		{dir: "plugins/agents", pkgName: "@kb-labs/agents", manifest: "./dist/manifest.js", requireStudio: true, requiredExport: []string{".", "./plugin-manifest", "./contracts", "./core"}},
		{dir: "plugins/review", pkgName: "@kb-labs/review", manifest: "./dist/manifest.js", requireStudio: false, requiredExport: []string{".", "./plugin-manifest", "./contracts", "./core"}},
		{dir: "plugins/release", pkgName: "@kb-labs/release", manifest: "./dist/manifest.js", requireStudio: true, requiredExport: []string{".", "./contracts", "./core"}},
		{dir: "plugins/ops", pkgName: "@kb-labs/ops", manifest: "./dist/manifest.js", requireStudio: true, requiredExport: []string{".", "./plugin-manifest", "./contracts", "./core"}},
		{dir: "plugins/analytics", pkgName: "@kb-labs/analytics", manifest: "./dist/manifest.js", requireStudio: true, requiredExport: []string{".", "./plugin-manifest"}},
	}

	for _, spec := range specs {
		t.Run(spec.pkgName, func(t *testing.T) {
			pluginRoot := filepath.Join(repoRoot, filepath.FromSlash(spec.dir))
			pkgBytes, err := os.ReadFile(filepath.Join(pluginRoot, "package.json"))
			if err != nil {
				t.Fatalf("read package.json: %v", err)
			}
			var pkg struct {
				Name         string            `json:"name"`
				Version      string            `json:"version"`
				Type         string            `json:"type"`
				Exports      map[string]any    `json:"exports"`
				Dependencies map[string]string `json:"dependencies"`
				PeerDeps     map[string]string `json:"peerDependencies"`
				KB           struct {
					Manifest string `json:"manifest"`
				} `json:"kb"`
			}
			if err := json.Unmarshal(pkgBytes, &pkg); err != nil {
				t.Fatalf("decode package.json: %v", err)
			}
			if pkg.Name != spec.pkgName || pkg.Version == "" || pkg.Type != "module" {
				t.Fatalf("unexpected package metadata: name=%q version=%q type=%q", pkg.Name, pkg.Version, pkg.Type)
			}
			if pkg.KB.Manifest != spec.manifest {
				t.Fatalf("kb.manifest = %q, want %q", pkg.KB.Manifest, spec.manifest)
			}
			for _, expKey := range spec.requiredExport {
				if _, ok := pkg.Exports[expKey]; !ok {
					t.Fatalf("package.json missing export %q", expKey)
				}
			}
			// Scenario S-268: plugins must not declare @kb-labs/* runtime dependencies.
			for dep := range pkg.Dependencies {
				if strings.HasPrefix(dep, "@kb-labs/") {
					t.Fatalf("plugin %s declares forbidden @kb-labs/* runtime dependency %q", spec.pkgName, dep)
				}
			}
			if _, ok := pkg.PeerDeps["@kb-labs/sdk"]; !ok {
				t.Fatalf("plugin %s must declare @kb-labs/sdk as peerDependency", spec.pkgName)
			}

			manifestSrc, err := os.ReadFile(filepath.Join(pluginRoot, "src", "manifest.ts"))
			if err != nil {
				t.Fatalf("read src/manifest.ts: %v", err)
			}
			srcText := string(manifestSrc)
			for _, needle := range []string{"kb.plugin/3", spec.pkgName, "permissions"} {
				if !strings.Contains(srcText, needle) {
					t.Fatalf("src/manifest.ts missing %q", needle)
				}
			}

			requiredFiles := []string{"tsup.config.ts", "tsconfig.json", "locales/en.json", "locales/ru.json"}
			if spec.requireStudio {
				requiredFiles = append(requiredFiles, "rspack.studio.config.mjs")
			}
			for _, required := range requiredFiles {
				if _, err := os.Stat(filepath.Join(pluginRoot, filepath.FromSlash(required))); err != nil {
					t.Fatalf("missing required plugin file %s: %v", required, err)
				}
			}

			// If dist/ has been built in this checkout, verify the declared manifest output exists too.
			if _, err := os.Stat(filepath.Join(pluginRoot, "dist")); err == nil {
				manifestOut := filepath.Join(pluginRoot, filepath.FromSlash(strings.TrimPrefix(spec.manifest, "./")))
				if _, err := os.Stat(manifestOut); err != nil {
					t.Fatalf("dist/ exists but declared manifest %s is missing: %v", spec.manifest, err)
				}
			}
		})
	}
}
