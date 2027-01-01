//go:build !windows

package plugins_test

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func repoRootForCutoverTest(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to resolve caller path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
}

func requireBuiltArtifacts(t *testing.T, root string) (coreEntry, npmEntry, apiEntry, contractsEntry, discoveryEntry, noopEntry, gatewayContractsEntry string) {
	t.Helper()
	coreEntry = filepath.Join(root, "services", "marketplace", "core", "dist", "index.js")
	npmEntry = filepath.Join(root, "services", "marketplace", "npm", "dist", "index.js")
	apiEntry = filepath.Join(root, "services", "marketplace", "api", "dist", "index.js")
	contractsEntry = filepath.Join(root, "services", "marketplace", "contracts", "dist", "index.js")
	discoveryEntry = filepath.Join(root, "core", "discovery", "dist", "index.js")
	noopEntry = filepath.Join(root, "core", "platform", "dist", "noop", "index.js")
	gatewayContractsEntry = filepath.Join(root, "services", "gateway", "contracts", "dist", "index.js")
	for _, p := range []string{coreEntry, npmEntry, apiEntry, contractsEntry, discoveryEntry, noopEntry, gatewayContractsEntry} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("required built artifact missing (%s): %v", p, err)
		}
	}
	return
}

type realRelease struct {
	id        string
	handle    string
	name      string
	version   string
	tarball   []byte
	integrity string
	sha256Hex string
	sigB64    string
	yanked    bool
}

func buildRealPluginTarball(t *testing.T, id, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)

	pkgJSON, _ := json.Marshal(map[string]any{
		"name":    id,
		"version": version,
		"type":    "module",
		"kb":      map[string]any{"manifest": "./dist/manifest.json"},
	})
	manifestJSON, _ := json.Marshal(map[string]any{
		"schema":  "kb.plugin/3",
		"id":      id,
		"version": version,
		"display": map[string]any{"name": id, "description": "Real J3 plugin " + version},
		"cli":     map[string]any{"commands": []any{}},
	})
	for _, f := range []struct {
		name string
		data []byte
	}{
		{"package/package.json", pkgJSON},
		{"package/dist/manifest.json", manifestJSON},
	} {
		hdr := &tar.Header{Name: f.name, Mode: 0o644, Size: int64(len(f.data))}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(f.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

type realRegistryServer struct {
	server       *httptest.Server
	pubPEM       string
	priv         ed25519.PrivateKey
	mu           sync.Mutex
	releases     map[string]*realRelease
	failResolve  atomic.Bool
	failDownload atomic.Bool
}

func startRealRegistryServer(t *testing.T, id string) *realRegistryServer {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}))

	r := &realRegistryServer{
		pubPEM:   pubPEM,
		priv:     priv,
		releases: make(map[string]*realRelease),
	}
	trimmed := strings.TrimPrefix(id, "@")
	parts := strings.SplitN(trimmed, "/", 2)
	handle, pkgName := parts[0], parts[1]

	addRelease := func(version string) {
		tb := buildRealPluginTarball(t, id, version)
		sum := sha256.Sum256(tb)
		integrity := "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
		subject := handle + "/" + pkgName
		payload, _ := json.Marshal(map[string]string{
			"integrity": integrity,
			"pkg":       subject + "@" + version,
		})
		sig := ed25519.Sign(priv, payload)
		r.releases[id+"@"+version] = &realRelease{
			id:        id,
			handle:    handle,
			name:      pkgName,
			version:   version,
			tarball:   tb,
			integrity: integrity,
			sha256Hex: hex.EncodeToString(sum[:]),
			sigB64:    base64.StdEncoding.EncodeToString(sig),
		}
	}
	addRelease("1.0.0")
	addRelease("2.0.0")

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/resolve", func(w http.ResponseWriter, req *http.Request) {
		if r.failResolve.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"upstream failed"}`))
			return
		}
		identity := req.URL.Query().Get("identity")
		version := req.URL.Query().Get("version")
		if version == "" {
			version = "2.0.0"
		}
		r.mu.Lock()
		rel := r.releases[identity+"@"+version]
		r.mu.Unlock()
		if rel == nil {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"status":"not-found-unowned"}`))
			return
		}
		if rel.yanked {
			w.Header().Set("content-type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":   "Forbidden",
				"code":    "VERSION_YANKED",
				"message": "Version " + version + " has been yanked",
			})
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "found",
			"package": map[string]any{
				"id":                rel.id,
				"canonicalIdentity": rel.id,
				"version":           rel.version,
				"integrity":         rel.integrity,
				"primaryKind":       "plugin",
				"signatureSubject":  rel.handle + "/" + rel.name,
				"signature": map[string]any{
					"algorithm":      "ed25519",
					"value":          rel.sigB64,
					"signer":         "j3-registry",
					"signedAt":       "2026-01-01T00:00:00.000Z",
					"verifiedChecks": []string{},
				},
			},
		})
	})
	mux.HandleFunc("/api/v1/packages/", func(w http.ResponseWriter, req *http.Request) {
		if r.failDownload.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if !strings.HasSuffix(req.URL.Path, "/tarball") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		r.mu.Lock()
		var matched *realRelease
		for _, rel := range r.releases {
			if strings.Contains(req.URL.Path, "/"+rel.version+"/tarball") {
				matched = rel
				break
			}
		}
		r.mu.Unlock()
		if matched == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("content-type", "application/octet-stream")
		_, _ = w.Write(matched.tarball)
	})

	r.server = httptest.NewServer(mux)
	t.Cleanup(r.server.Close)
	return r
}

func (r *realRegistryServer) replaceIntegrityForVersion(t *testing.T, id, version string) {
	t.Helper()
	tb := buildRealPluginTarball(t, id, version)
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	gr, _ := gzip.NewReader(bytes.NewReader(tb))
	tr := tar.NewReader(gr)
	for {
		hdr, err := tr.Next()
		if err != nil {
			break
		}
		data := make([]byte, hdr.Size)
		_, _ = tr.Read(data)
		_ = tw.WriteHeader(hdr)
		_, _ = tw.Write(data)
	}
	extra := []byte("tampered-marker")
	_ = tw.WriteHeader(&tar.Header{Name: "package/extra.txt", Mode: 0o644, Size: int64(len(extra))})
	_, _ = tw.Write(extra)
	_ = tw.Close()
	_ = gz.Close()

	sum := sha256.Sum256(buf.Bytes())
	r.mu.Lock()
	defer r.mu.Unlock()
	rel := r.releases[id+"@"+version]
	rel.tarball = buf.Bytes()
	rel.integrity = "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
	rel.sha256Hex = hex.EncodeToString(sum[:])
	payload, _ := json.Marshal(map[string]string{
		"integrity": rel.integrity,
		"pkg":       rel.handle + "/" + rel.name + "@" + version,
	})
	rel.sigB64 = base64.StdEncoding.EncodeToString(ed25519.Sign(r.priv, payload))
}

func writeCrashBoundaryHook(t *testing.T, dir string) string {
	t.Helper()
	hookPath := filepath.Join(dir, "fs-boundary-hook.mjs")
	// Uses Node 24's built-in module.registerHooks to deterministically pause inside the REAL
	// writeMarketplaceLockDurable / cleanup filesystem calls without touching production code.
	hook := `import { registerHooks } from 'node:module';

const boundary = process.env.KB_J3_CRASH_BOUNDARY;
if (boundary) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier === 'node:fs/promises' || specifier === 'fs/promises') && context.parentURL !== 'virtual:kb-j3-fs-promises') {
        return { url: 'virtual:kb-j3-fs-promises', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'virtual:kb-j3-fs-promises') {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            "import * as realFs from 'node:fs/promises';",
            "export * from 'node:fs/promises';",
            "const waitForever = () => new Promise(() => {});",
            "const boundary = process.env.KB_J3_CRASH_BOUNDARY;",
            "let paused = false;",
            "let lockCommitted = false;",
            "export async function open(p, ...args) {",
            "  const s = String(p);",
            "  if (!paused && boundary === 'after_staging' && s.includes('marketplace.lock.tmp.')) {",
            "    paused = true;",
            "    console.log('BOUNDARY_READY:after_staging');",
            "    await waitForever();",
            "  }",
            "  return realFs.open(p, ...args);",
            "}",
            "export async function rename(src, dst) {",
            "  const d = String(dst);",
            "  if (!paused && boundary === 'during_commit' && d.endsWith('marketplace.lock') && String(src).includes('marketplace.lock.tmp.')) {",
            "    paused = true;",
            "    console.log('BOUNDARY_READY:during_commit');",
            "    await waitForever();",
            "  }",
            "  const res = await realFs.rename(src, dst);",
            "  if (d.endsWith('marketplace.lock') && String(src).includes('marketplace.lock.tmp.')) {",
            "    lockCommitted = true;",
            "  }",
            "  return res;",
            "}",
            "export async function rm(p, ...args) {",
            "  const s = String(p);",
            "  if (!paused && boundary === 'after_commit_before_cleanup' && lockCommitted && s.includes('registry-packages')) {",
            "    paused = true;",
            "    console.log('BOUNDARY_READY:after_commit_before_cleanup');",
            "    await waitForever();",
            "  }",
            "  return realFs.rm(p, ...args);",
            "}",
            "const wrapped = { ...realFs, open, rename, rm };",
            "export default wrapped;",
          ].join('\n'),
        };
      }
      return nextLoad(url, context);
    },
  });
}
`
	if err := os.WriteFile(hookPath, []byte(hook), 0o600); err != nil {
		t.Fatal(err)
	}
	return hookPath
}

func writeCutoverDriverScript(t *testing.T, dir string) string {
	t.Helper()
	scriptPath := filepath.Join(dir, "cutover-driver.mjs")
	script := `import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, corePath, npmPath, apiPath, contractsPath, discoveryPath, noopPath, gwContractsPath, registryUrl, pubKey, platformRoot, projectRoot, extraArg] = process.argv.slice(2);
const { MarketplaceService, MarketplaceVersionError } = await import(pathToFileURL(corePath).href);
const { RegistryPackageSource } = await import(pathToFileURL(npmPath).href);
const { createServer } = await import(pathToFileURL(apiPath).href);
const { readMarketplaceLock, DiagnosticCollector } = await import(pathToFileURL(discoveryPath).href);
const { NoOpLogger } = await import(pathToFileURL(noopPath).href);
const { forwardedIdentityHeaders } = await import(pathToFileURL(gwContractsPath).href);

const id = '@alice/j3-demo';

async function createPlugin(dir, version) {
  await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: id, version, type: 'module', kb: { manifest: './dist/manifest.json' },
  }));
  await fs.writeFile(path.join(dir, 'dist', 'manifest.json'), JSON.stringify({
    schema: 'kb.plugin/3', id, version, display: { name: id, description: version }, cli: { commands: [] },
  }));
}

function makeService() {
  const source = new RegistryPackageSource({ registryUrl, signingPublicKey: pubKey });
  return new MarketplaceService({
    platformRoot,
    sources: [source],
    registryCatalog: {
      registryUrl,
      listPackages: async () => [],
      getPackage: async (handle, name) => ({
        handle,
        authorHandle: handle,
        name,
        primaryKind: 'plugin',
        meta: { name, identity: '@' + handle + '/' + name, version: '2.0.0', permissions: [] },
        versions: [
          { version: '1.0.0', publishedAt: '2026-01-01T00:00:00.000Z', integrity: 'sha256-v1', primaryKind: 'plugin', meta: { name, identity: '@' + handle + '/' + name, version: '1.0.0', permissions: [] } },
          { version: '2.0.0', publishedAt: '2026-01-02T00:00:00.000Z', integrity: 'sha256-v2', primaryKind: 'plugin', meta: { name, identity: '@' + handle + '/' + name, version: '2.0.0', permissions: [] } },
        ],
      }),
    },
    logger: new NoOpLogger(),
    resolveSelectedAdapterSlot: async () => null,
    allowLocalPaths: true,
  });
}

if (mode === 'seed-local' || mode === 'seed-local-enabled') {
  const svc = makeService();
  const localDir = path.join(projectRoot, 'local-src');
  await createPlugin(localDir, '1.0.0');
  await fs.writeFile(path.join(localDir, 'keep.txt'), 'local-source-intact');
  await svc.link({ scope: 'project', projectRoot }, './local-src');
  if (mode === 'seed-local') {
    await svc.disable({ scope: 'project', projectRoot }, id);
  }
  const listed = await svc.list({ scope: 'project', projectRoot });
  const entry = listed.find(e => e.id === id);
  console.log(JSON.stringify({ ok: true, pin: entry.pinRevision, enabled: entry.enabled }));
} else if (mode === 'install-v1') {
  const svc = makeService();
  const res = await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@1.0.0', replaceLink: true });
  console.log(JSON.stringify({ ok: true, version: res.installed[0].version, pin: res.installed[0].pinRevision }));
} else if (mode === 'install-v2') {
  const svc = makeService();
  const res = await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@2.0.0', replaceLink: true });
  console.log(JSON.stringify({ ok: true, version: res.installed[0].version, pin: res.installed[0].pinRevision }));
} else if (mode === 'http-concurrent-same-pin') {
  const secret = 'j3-http-test-secret';
  process.env.GATEWAY_INTERNAL_SECRET = secret;
  const svc = makeService();
  const logger = {
    forOperation: () => logger, trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
    flush: async () => {}, child: () => logger, redactSensitiveValues: (v) => v,
  };
  const app = await createServer({ service: svc, logger });
  const headers = forwardedIdentityHeaders({
    type: 'user', userId: 'admin', namespaceId: 'tenant-1', tier: 'pro', permissions: ['plugins:write', 'platform:settings:write'],
  }, secret);
  const [r1, r2] = await Promise.all([
    app.inject({
      method: 'POST', url: '/api/v1/marketplace/packages/registry/install', headers,
      payload: { spec: id + '@2.0.0', scope: 'project', projectRoot, replaceLink: true, expectedPinRevision: extraArg },
    }),
    app.inject({
      method: 'POST', url: '/api/v1/marketplace/packages/registry/install', headers,
      payload: { spec: id + '@2.0.0', scope: 'project', projectRoot, replaceLink: true, expectedPinRevision: extraArg },
    }),
  ]);
  await app.close();
  console.log(JSON.stringify([
    { status: r1.statusCode, code: r1.json().error?.code ?? null },
    { status: r2.statusCode, code: r2.json().error?.code ?? null },
  ]));
} else if (mode === 'race-op') {
  const svc = makeService();
  try {
    if (extraArg === 'disable') {
      await svc.disable({ scope: 'project', projectRoot }, id);
    } else if (extraArg === 'unlink') {
      await svc.unlink({ scope: 'project', projectRoot }, id);
    } else if (extraArg === 'update') {
      await svc.update({ scope: 'project', projectRoot }, [id]);
    } else if (extraArg === 'replace') {
      await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@2.0.0', replaceLink: true });
    }
    console.log(JSON.stringify({ status: 'ok', op: extraArg, code: null }));
  } catch (err) {
    console.log(JSON.stringify({ status: 'err', op: extraArg, code: err.code ?? err.envelope?.code ?? 'ERR', message: err.message }));
  }
} else if (mode === 'fail-install') {
  const svc = makeService();
  try {
    await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@2.0.0', replaceLink: true });
    console.log(JSON.stringify({ status: 'unexpected_ok' }));
    process.exitCode = 1;
  } catch (err) {
    console.log(JSON.stringify({ status: 'failed', code: err.code ?? 'ERR', message: err.message }));
  }
} else if (mode === 'idempotent-and-mismatch') {
  const svc = makeService();
  await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@1.0.0', replaceLink: true });
  const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
  const lockBefore = await fs.readFile(lockPath, 'utf8');
  await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@1.0.0' });
  const lockAfterIdem = await fs.readFile(lockPath, 'utf8');
  console.log(JSON.stringify({ sameAfterIdem: lockBefore === lockAfterIdem }));
} else if (mode === 'expect-integrity-mismatch') {
  const svc = makeService();
  const lockPath = path.join(projectRoot, '.kb', 'marketplace.lock');
  const lockBefore = await fs.readFile(lockPath, 'utf8');
  let mismatchCode = '';
  try {
    await svc.installRegistryPackage({ scope: 'project', projectRoot }, { spec: id + '@1.0.0', allowDowngrade: true, replaceLink: true });
  } catch (err) {
    mismatchCode = err instanceof MarketplaceVersionError ? err.code : String(err.code ?? err.message);
  }
  const lockAfter = await fs.readFile(lockPath, 'utf8');
  console.log(JSON.stringify({ mismatchCode, sameAfterMismatch: lockBefore === lockAfter }));
} else if (mode === 'verify-coherent') {
  const lock = await readMarketplaceLock(projectRoot, new DiagnosticCollector(), 'project');
  const entry = lock?.plugins?.[id] ?? null;
  const targetDir = entry?.source === 'local'
    ? path.resolve(projectRoot, entry.link)
    : entry?.resolvedPath
      ? path.resolve(projectRoot, entry.resolvedPath)
      : '';
  let manifestVersion = '';
  if (targetDir) {
    const manifest = JSON.parse(await fs.readFile(path.join(targetDir, 'dist', 'manifest.json'), 'utf8'));
    manifestVersion = manifest.version;
  }
  const localKeep = await fs.readFile(path.join(projectRoot, 'local-src', 'keep.txt'), 'utf8').catch(() => '');
  const versionDirs = await fs.readdir(path.join(projectRoot, '.kb', 'registry-packages', encodeURIComponent(id))).catch(() => []);
  const kbFiles = await fs.readdir(path.join(projectRoot, '.kb')).catch(() => []);
  console.log(JSON.stringify({
    present: Boolean(entry),
    source: entry?.source ?? null,
    version: entry?.version ?? null,
    manifestVersion,
    enabled: entry?.enabled ?? null,
    localKeep,
    versionDirs,
    tmpLocks: kbFiles.filter(f => f.startsWith('marketplace.lock.tmp.')),
  }));
}
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	return scriptPath
}

type driverEnv struct {
	hook                  string
	script                string
	coreEntry             string
	npmEntry              string
	apiEntry              string
	contractsEntry        string
	discoveryEntry        string
	noopEntry             string
	gatewayContractsEntry string
	reg                   *realRegistryServer
	platformRoot          string
	projectRoot           string
}

func makeDriverEnv(t *testing.T, root, sharedPlatformRoot string, reg *realRegistryServer) driverEnv {
	t.Helper()
	coreEntry, npmEntry, apiEntry, contractsEntry, discoveryEntry, noopEntry, gwEntry := requireBuiltArtifacts(t, root)
	base := t.TempDir()
	platformRoot := sharedPlatformRoot
	if platformRoot == "" {
		platformRoot = filepath.Join(base, "platform")
		if err := os.MkdirAll(filepath.Join(platformRoot, ".kb"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	projectRoot := filepath.Join(base, "project")
	if err := os.MkdirAll(filepath.Join(projectRoot, ".kb"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projectRoot, ".kb", "kb.config.json"), []byte(`{"schema":"kb.config/1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	return driverEnv{
		hook:                  writeCrashBoundaryHook(t, base),
		script:                writeCutoverDriverScript(t, base),
		coreEntry:             coreEntry,
		npmEntry:              npmEntry,
		apiEntry:              apiEntry,
		contractsEntry:        contractsEntry,
		discoveryEntry:        discoveryEntry,
		noopEntry:             noopEntry,
		gatewayContractsEntry: gwEntry,
		reg:                   reg,
		platformRoot:          platformRoot,
		projectRoot:           projectRoot,
	}
}

func (e driverEnv) args(mode string, extra ...string) []string {
	out := []string{
		e.script, mode, e.coreEntry, e.npmEntry, e.apiEntry, e.contractsEntry,
		e.discoveryEntry, e.noopEntry, e.gatewayContractsEntry,
		e.reg.server.URL, e.reg.pubPEM, e.platformRoot, e.projectRoot,
	}
	return append(out, extra...)
}

func (e driverEnv) run(t *testing.T, mode string, extra ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", e.args(mode, extra...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("driver mode %s failed: %v\n%s", mode, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func (e driverEnv) startAndSigkillAtBoundary(t *testing.T, mode, boundary string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	nodeArgs := append([]string{"--import", e.hook}, e.args(mode)...)
	cmd := exec.CommandContext(ctx, "node", nodeArgs...)
	cmd.Env = append(os.Environ(), "KB_J3_CRASH_BOUNDARY="+boundary)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	marker := "BOUNDARY_READY:" + boundary
	scanner := bufio.NewScanner(stdout)
	found := false
	for scanner.Scan() {
		if strings.TrimSpace(scanner.Text()) == marker {
			found = true
			break
		}
	}
	if !found {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
		t.Fatalf("did not reach deterministic boundary %q in mode %s", boundary, mode)
	}
	if err := cmd.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatalf("SIGKILL failed: %v", err)
	}
	_, _ = cmd.Process.Wait()
	// P0-02: Never delete marketplace.lock.guard manually — stale-lease recovery must reclaim it.
}

func readCoherent(t *testing.T, e driverEnv) map[string]any {
	t.Helper()
	raw := e.run(t, "verify-coherent")
	var out map[string]any
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		t.Fatalf("invalid verify-coherent JSON %q: %v", raw, err)
	}
	return out
}

func TestRealRegistryCutoverCrashAndConcurrencyMatrix(t *testing.T) {
	root := repoRootForCutoverTest(t)
	requireBuiltArtifacts(t, root)
	const id = "@alice/j3-demo"

	// Rows 1 & 2: real HTTP resolve/download failure and real ENOTDIR staging failure.
	t.Run("real_http_and_filesystem_failures_preserve_original_link", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		e.run(t, "seed-local")

		reg.failResolve.Store(true)
		e.run(t, "fail-install")
		reg.failResolve.Store(false)
		state := readCoherent(t, e)
		if state["source"] != "local" || state["manifestVersion"] != "1.0.0" || state["enabled"] != false {
			t.Fatalf("real resolve failure mutated state: %+v", state)
		}

		reg.failDownload.Store(true)
		e.run(t, "fail-install")
		reg.failDownload.Store(false)
		state = readCoherent(t, e)
		if state["source"] != "local" || state["manifestVersion"] != "1.0.0" || state["enabled"] != false {
			t.Fatalf("real download failure mutated state: %+v", state)
		}

		blocker := filepath.Join(e.projectRoot, ".kb", "registry-packages")
		_ = os.RemoveAll(blocker)
		if err := os.WriteFile(blocker, []byte("file-blocks-dir"), 0o644); err != nil {
			t.Fatal(err)
		}
		e.run(t, "fail-install")
		_ = os.Remove(blocker)
		state = readCoherent(t, e)
		if state["source"] != "local" || state["manifestVersion"] != "1.0.0" || state["enabled"] != false {
			t.Fatalf("real ENOTDIR staging failure mutated state: %+v", state)
		}
	})

	// Row 3: Deterministic SIGKILL after staging (before lock tmp creation).
	t.Run("sigkill_after_staging_preserves_original_state", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		e.run(t, "seed-local")
		e.startAndSigkillAtBoundary(t, "install-v2", "after_staging")
		state := readCoherent(t, e)
		if state["source"] != "local" || state["manifestVersion"] != "1.0.0" || state["enabled"] != false {
			t.Fatalf("after_staging SIGKILL altered committed state: %+v", state)
		}
		if dirs, _ := state["versionDirs"].([]any); len(dirs) != 1 {
			t.Fatalf("expected staged v2 directory on disk after_staging, got %+v", dirs)
		}
		// Subsequent mutation automatically reclaims the dead lease and succeeds.
		e.run(t, "install-v2")
		after := readCoherent(t, e)
		if after["source"] != "marketplace" || after["version"] != "2.0.0" || after["manifestVersion"] != "2.0.0" {
			t.Fatalf("recovery after_staging failed: %+v", after)
		}
	})

	// Row 4: Deterministic SIGKILL during durable commit (tmp lock fsynced on disk, right before rename).
	t.Run("sigkill_during_commit_leaves_original_lock_and_recovers", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		e.run(t, "seed-local")
		e.startAndSigkillAtBoundary(t, "install-v2", "during_commit")
		state := readCoherent(t, e)
		if state["source"] != "local" || state["manifestVersion"] != "1.0.0" || state["localKeep"] != "local-source-intact" {
			t.Fatalf("during_commit SIGKILL tore committed state: %+v", state)
		}
		if tmps, _ := state["tmpLocks"].([]any); len(tmps) == 0 {
			t.Fatalf("expected fsynced marketplace.lock.tmp.* on disk at during_commit boundary, got %+v", state)
		}
		// Automatic stale-lease recovery allows retry to commit cleanly.
		e.run(t, "install-v2")
		after := readCoherent(t, e)
		if after["source"] != "marketplace" || after["version"] != "2.0.0" || after["manifestVersion"] != "2.0.0" {
			t.Fatalf("recovery during_commit failed: %+v", after)
		}
	})

	// Row 5: Deterministic SIGKILL after lock rename completes, right before sibling cleanup deletes v1.
	t.Run("sigkill_after_commit_before_cleanup_converges_on_idempotent_retry", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		e.run(t, "seed-local")
		e.run(t, "install-v1")
		e.startAndSigkillAtBoundary(t, "install-v2", "after_commit_before_cleanup")
		state := readCoherent(t, e)
		if state["source"] != "marketplace" || state["version"] != "2.0.0" || state["manifestVersion"] != "2.0.0" {
			t.Fatalf("expected committed v2 after_commit_before_cleanup, got %+v", state)
		}
		if dirs, _ := state["versionDirs"].([]any); len(dirs) != 2 {
			t.Fatalf("expected both v1 and v2 dirs before cleanup, got %+v", dirs)
		}
		// Idempotent same-version retry must reclaim dead lease and finish pruning stale v1 directory.
		e.run(t, "install-v2")
		after := readCoherent(t, e)
		if after["source"] != "marketplace" || after["version"] != "2.0.0" || after["manifestVersion"] != "2.0.0" {
			t.Fatalf("unexpected state after idempotent cleanup retry: %+v", after)
		}
		if dirs, _ := after["versionDirs"].([]any); len(dirs) != 1 {
			t.Fatalf("expected exactly 1 active version dir after idempotent cleanup retry, got %+v", dirs)
		}
	})

	// Row 6: Real HTTP concurrent replaceLink with identical expectedPinRevision -> 1×201 + 1×409 KB_CONFLICT.
	t.Run("http_concurrent_replace_same_pin_returns_one_201_and_one_409", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		seedRaw := e.run(t, "seed-local")
		var seed struct{ Pin string }
		if err := json.Unmarshal([]byte(seedRaw), &seed); err != nil {
			t.Fatal(err)
		}
		raw := e.run(t, "http-concurrent-same-pin", seed.Pin)
		var outcomes []struct {
			Status int    `json:"status"`
			Code   string `json:"code"`
		}
		if err := json.Unmarshal([]byte(raw), &outcomes); err != nil {
			t.Fatalf("invalid HTTP race JSON %q: %v", raw, err)
		}
		ok201, conflict409 := 0, 0
		for _, o := range outcomes {
			if o.Status == 201 {
				ok201++
			} else if o.Status == 409 && o.Code == "KB_CONFLICT" {
				conflict409++
			}
		}
		if ok201 != 1 || conflict409 != 1 {
			t.Fatalf("expected 1x201 and 1x409 KB_CONFLICT, got %+v", outcomes)
		}
	})

	// Row 7: replace racing with disable (starting ENABLED!) / unlink / real update.
	for _, op := range []string{"disable", "unlink", "update"} {
		t.Run("replace_racing_with_"+op, func(t *testing.T) {
			reg := startRealRegistryServer(t, id)
			e := makeDriverEnv(t, root, "", reg)
			if op == "update" {
				e.run(t, "install-v1")
			} else {
				e.run(t, "seed-local-enabled")
			}
			type opRes struct {
				Status string `json:"status"`
				Op     string `json:"op"`
				Code   string `json:"code"`
			}
			ch := make(chan opRes, 2)
			for _, modeOp := range []string{"replace", op} {
				go func(m string) {
					cmd := exec.Command("node", e.args("race-op", m)...)
					out, err := cmd.CombinedOutput()
					if err != nil {
						ch <- opRes{Status: "exec_err", Op: m, Code: fmt.Sprintf("%v:%s", err, string(out))}
						return
					}
					var parsed opRes
					if jErr := json.Unmarshal([]byte(strings.TrimSpace(string(out))), &parsed); jErr != nil {
						ch <- opRes{Status: "json_err", Op: m, Code: string(out)}
						return
					}
					ch <- parsed
				}(modeOp)
			}
			results := map[string]opRes{}
			for i := 0; i < 2; i++ {
				r := <-ch
				if r.Status == "exec_err" || r.Status == "json_err" {
					t.Fatalf("race op failed unexpectedly: %+v", r)
				}
				results[r.Op] = r
			}
			state := readCoherent(t, e)
			switch op {
			case "disable":
				if results["replace"].Status != "ok" || results["disable"].Status != "ok" {
					t.Fatalf("both replace and disable must succeed: %+v", results)
				}
				if state["source"] != "marketplace" || state["version"] != "2.0.0" || state["manifestVersion"] != "2.0.0" || state["enabled"] != false {
					t.Fatalf("illegal terminal state for replace vs disable: %+v (ops: %+v)", state, results)
				}
			case "unlink":
				if results["replace"].Status != "ok" || results["unlink"].Status != "ok" {
					t.Fatalf("both replace and unlink must succeed when serialized: %+v", results)
				}
				legalReplaced := state["present"] == true && state["source"] == "marketplace" && state["version"] == "2.0.0" && state["manifestVersion"] == "2.0.0" && state["enabled"] == true
				legalUnlinked := state["present"] == false
				if !legalReplaced && !legalUnlinked {
					t.Fatalf("illegal terminal state for replace vs unlink: %+v (ops: %+v)", state, results)
				}
			case "update":
				if results["replace"].Status != "ok" || results["replace"].Code != "" {
					t.Fatalf("replace must succeed in replace vs update race: %+v", results)
				}
				// Real update() either runs first and upgrades to 2.0.0 (ok), or runs second and returns VERSION_NOT_HIGHER.
				upd := results["update"]
				updValid := (upd.Status == "ok" && upd.Code == "") ||
					(upd.Status == "err" && (upd.Code == "VERSION_NOT_HIGHER" || upd.Code == "KB_MARKETPLACE_VERSION_NOT_HIGHER"))
				if !updValid {
					t.Fatalf("unexpected update result in replace vs update race: %+v", upd)
				}
				if state["present"] != true || state["source"] != "marketplace" || state["version"] != "2.0.0" || state["manifestVersion"] != "2.0.0" || state["enabled"] != true {
					t.Fatalf("illegal terminal state for replace vs update: %+v (ops: %+v)", state, results)
				}
			}
		})
	}

	// Row 8: Independent project scopes mutated concurrently against a SINGLE shared platformRoot.
	t.Run("independent_project_scopes_concurrent_on_shared_platform", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		sharedPlatform := filepath.Join(t.TempDir(), "platform")
		if err := os.MkdirAll(filepath.Join(sharedPlatform, ".kb"), 0o755); err != nil {
			t.Fatal(err)
		}
		eA := makeDriverEnv(t, root, sharedPlatform, reg)
		eB := makeDriverEnv(t, root, sharedPlatform, reg)
		eA.run(t, "seed-local")
		eB.run(t, "seed-local")

		var wg sync.WaitGroup
		wg.Add(2)
		var outA, outB string
		go func() {
			defer wg.Done()
			outA = eA.run(t, "race-op", "replace")
		}()
		go func() {
			defer wg.Done()
			outB = eB.run(t, "install-v1")
		}()
		wg.Wait()

		var envA struct {
			Status string  `json:"status"`
			Op     string  `json:"op"`
			Code   *string `json:"code"`
		}
		var envB struct {
			OK      bool   `json:"ok"`
			Version string `json:"version"`
			Pin     string `json:"pin"`
		}
		if err := json.Unmarshal([]byte(outA), &envA); err != nil || envA.Status != "ok" || envA.Op != "replace" || envA.Code != nil {
			t.Fatalf("concurrent project A replace failed: err=%v raw=%s parsed=%+v", err, outA, envA)
		}
		if err := json.Unmarshal([]byte(outB), &envB); err != nil || !envB.OK || envB.Version != "1.0.0" || envB.Pin == "" {
			t.Fatalf("concurrent project B install-v1 failed: err=%v raw=%s parsed=%+v", err, outB, envB)
		}
		sA := readCoherent(t, eA)
		sB := readCoherent(t, eB)
		if sA["version"] != "2.0.0" || sB["version"] != "1.0.0" {
			t.Fatalf("project scope isolation broken: A=%+v B=%+v", sA, sB)
		}
	})

	// Rows 9 & 10: Idempotent reinstall and INTEGRITY_MISMATCH even when both flags true.
	t.Run("idempotency_and_integrity_mismatch", func(t *testing.T) {
		reg := startRealRegistryServer(t, id)
		e := makeDriverEnv(t, root, "", reg)
		e.run(t, "seed-local")
		idemRaw := e.run(t, "idempotent-and-mismatch")
		var idem struct {
			SameAfterIdem bool `json:"sameAfterIdem"`
		}
		if err := json.Unmarshal([]byte(idemRaw), &idem); err != nil || !idem.SameAfterIdem {
			t.Fatalf("idempotency check failed: %s", idemRaw)
		}
		reg.replaceIntegrityForVersion(t, id, "1.0.0")
		mmRaw := e.run(t, "expect-integrity-mismatch")
		var mm struct {
			MismatchCode      string `json:"mismatchCode"`
			SameAfterMismatch bool   `json:"sameAfterMismatch"`
		}
		if err := json.Unmarshal([]byte(mmRaw), &mm); err != nil || mm.MismatchCode != "INTEGRITY_MISMATCH" || !mm.SameAfterMismatch {
			t.Fatalf("integrity mismatch check failed: %s", mmRaw)
		}
	})
}
