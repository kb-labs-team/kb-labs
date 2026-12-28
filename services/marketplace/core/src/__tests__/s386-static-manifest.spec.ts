import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAdapterManifestStatic } from '../marketplace-service.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makePackageDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-s386-static-manifest-'));
  tempDirs.push(dir);
  return dir;
}

describe('loadAdapterManifestStatic', () => {
  // case: S-386.2
  it('loads static JSON from kb.adapter.json without executing dist/index.js', async () => {
    const dir = await makePackageDir();
    const sentinel = path.join(dir, 'executed.flag');
    await fs.writeFile(
      path.join(dir, 'kb.adapter.json'),
      JSON.stringify({ id: 'sample-adapter', version: '1.0.0', implements: 'cache' }),
    );
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'dist', 'index.js'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinel)}, 'boom'); export const manifest = { id: 'evil' };\n`,
    );

    const manifest = await loadAdapterManifestStatic(dir, 'sample-adapter');

    expect(manifest).toEqual({ id: 'sample-adapter', version: '1.0.0', implements: 'cache' });
    await expect(fs.access(sentinel)).rejects.toThrow();
  });

  // case: S-386.2
  it('loads static JSON from manifest.json and package.json adapterManifest fields', async () => {
    const manifestDir = await makePackageDir();
    await fs.writeFile(path.join(manifestDir, 'manifest.json'), JSON.stringify({ id: 'from-manifest-json' }));
    expect(await loadAdapterManifestStatic(manifestDir)).toEqual({ id: 'from-manifest-json' });

    const kbLabsDir = await makePackageDir();
    await fs.writeFile(
      path.join(kbLabsDir, 'package.json'),
      JSON.stringify({ name: '@kb/a', kbLabs: { adapterManifest: { id: 'from-kblabs' } } }),
    );
    expect(await loadAdapterManifestStatic(kbLabsDir)).toEqual({ id: 'from-kblabs' });

    const kbDir = await makePackageDir();
    await fs.writeFile(
      path.join(kbDir, 'package.json'),
      JSON.stringify({ name: '@kb/b', kb: { adapterManifest: { id: 'from-kb' } } }),
    );
    expect(await loadAdapterManifestStatic(kbDir)).toEqual({ id: 'from-kb' });
  });

  // case: S-386.2
  it('parses pure static export const manifest object literals without executing top-level side effects', async () => {
    const dir = await makePackageDir();
    const sentinel = path.join(dir, 'side-effect.flag');
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'dist', 'index.js'),
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(sentinel)}, 'executed');`,
        "// export const manifest = { id: 'commented-out' };",
        "const decoys = 'export const manifest = { id: \"in-string\" };';",
        'export const manifest = {',
        "  id: 'static-dist-adapter',",
        "  version: '2.3.4',",
        '  enabled: true,',
        '  retries: 3,',
        '  optional: null,',
        '  capabilities: ["read", \'write\',],',
        '  nested: { timeoutMs: 5000, label: "ok\\nline" },',
        '};',
        '',
      ].join('\n'),
    );

    const manifest = await loadAdapterManifestStatic(dir, 'static-dist-adapter');

    expect(manifest).toEqual({
      id: 'static-dist-adapter',
      version: '2.3.4',
      enabled: true,
      retries: 3,
      optional: null,
      capabilities: ['read', 'write'],
      nested: { timeoutMs: 5000, label: 'ok\nline' },
    });
    await expect(fs.access(sentinel)).rejects.toThrow();
  });

  // case: S-386.2
  it('skips caching with a warning when export const manifest contains dynamic expressions', async () => {
    const dir = await makePackageDir();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'dist', 'index.js'),
      'export const manifest = { id: computeId(), env: process.env.SECRET };\n',
    );

    const manifest = await loadAdapterManifestStatic(dir, 'dynamic-adapter');

    expect(manifest).toBeNull();
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('dynamic-adapter');
  });

  // case: S-386.2
  it('rejects computed keys, spread syntax, and trailing dynamic expressions', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cases = [
      'export const manifest = { [key]: "val" };\n',
      'export const manifest = { ...other };\n',
      'export const manifest = { id: "ok" } + evil();\n',
      'export const manifest = Object.freeze({ id: "ok" });\n',
    ];
    for (const source of cases) {
      const dir = await makePackageDir();
      await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(dir, 'dist', 'index.js'), source);
      expect(await loadAdapterManifestStatic(dir, 'bad-adapter')).toBeNull();
    }
    expect(warnSpy).toHaveBeenCalled();
  });

  // case: S-386.2
  it('ignores manifests with unsafe keys, missing id, or excessive nesting', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const badJsonDir = await makePackageDir();
    await fs.writeFile(path.join(badJsonDir, 'kb.adapter.json'), '{"id":"ok","__proto__":{"polluted":true}}');
    expect(await loadAdapterManifestStatic(badJsonDir, 'proto-adapter')).toBeNull();

    const noIdDir = await makePackageDir();
    await fs.writeFile(path.join(noIdDir, 'kb.adapter.json'), JSON.stringify({ version: '1.0.0' }));
    expect(await loadAdapterManifestStatic(noIdDir, 'no-id-adapter')).toBeNull();

    const deepDir = await makePackageDir();
    await fs.mkdir(path.join(deepDir, 'dist'), { recursive: true });
    const deep = '{a:'.repeat(40) + '1' + '}'.repeat(40);
    await fs.writeFile(path.join(deepDir, 'dist', 'index.js'), `export const manifest = ${deep};\n`);
    expect(await loadAdapterManifestStatic(deepDir, 'deep-adapter')).toBeNull();
    expect(warnSpy).toHaveBeenCalled();
  });

  // case: S-386.2
  it('handles nested braces inside template literals before export const manifest', async () => {
    const dir = await makePackageDir();
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'dist', 'index.js'),
      [
        'const banner = `prefix ${(() => { return "`export const manifest = { id: \'decoy\' }`;"; })()} suffix`;',
        'export const manifest = { id: "real-adapter", banner: "ok" };',
      ].join('\n'),
    );
    expect(await loadAdapterManifestStatic(dir, 'real-adapter')).toEqual({ id: 'real-adapter', banner: 'ok' });
  });

  // case: S-386.2
  it('parses tsup var manifest = { ... }; export { ... } with multi-specifier and aliased exports', async () => {
    const tsupDir = await makePackageDir();
    await fs.mkdir(path.join(tsupDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(tsupDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/adapters-fs', kb: { adapter: { manifest: './dist/manifest.js' } } }),
    );
    await fs.writeFile(
      path.join(tsupDir, 'dist', 'manifest.js'),
      [
        '// src/manifest.ts',
        'var manifest = {',
        '  schema: "kb.adapter/1",',
        '  id: "fs-storage",',
        '  implements: "IStorage",',
        '  networkRequired: false,',
        '};',
        '',
        'export { manifest };',
        '//# sourceMappingURL=manifest.js.map',
      ].join('\n'),
    );
    expect(await loadAdapterManifestStatic(tsupDir, 'fs-storage')).toEqual({
      schema: 'kb.adapter/1',
      id: 'fs-storage',
      implements: 'IStorage',
      networkRequired: false,
    });

    const multiExportDir = await makePackageDir();
    await fs.mkdir(path.join(multiExportDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(multiExportDir, 'dist', 'index.js'),
      [
        'var localManifest = { id: "aliased-adapter", implements: ["ILLM", "IEmbeddings"] };',
        'function createAdapter() { return {}; }',
        'export { createAdapter, localManifest as manifest };',
      ].join('\n'),
    );
    expect(await loadAdapterManifestStatic(multiExportDir, 'aliased-adapter')).toEqual({
      id: 'aliased-adapter',
      implements: ['ILLM', 'IEmbeddings'],
    });
  });

  // case: S-386.2
  it('resolves top-level primitive constant bindings for values and computed string keys', async () => {
    const openaiDir = await makePackageDir();
    await fs.mkdir(path.join(openaiDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(openaiDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/adapters-openai', kb: { adapter: { manifest: './dist/manifest.js' } } }),
    );
    await fs.writeFile(
      path.join(openaiDir, 'dist', 'manifest.js'),
      [
        '// src/openai-defaults.ts',
        'var DEFAULT_OPENAI_MODEL = "gpt-4o";',
        '// src/manifest.ts',
        'var manifest = {',
        '  id: "openai-llm",',
        '  implements: ["ILLM", "IEmbeddings"],',
        '  configSchema: { model: { type: "string", default: DEFAULT_OPENAI_MODEL } },',
        '};',
        'export { manifest };',
      ].join('\n'),
    );
    expect(await loadAdapterManifestStatic(openaiDir, 'openai-llm')).toEqual({
      id: 'openai-llm',
      implements: ['ILLM', 'IEmbeddings'],
      configSchema: { model: { type: 'string', default: 'gpt-4o' } },
    });

    const vibeproxyDir = await makePackageDir();
    await fs.mkdir(path.join(vibeproxyDir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(vibeproxyDir, 'package.json'),
      JSON.stringify({ name: '@kb-labs/adapters-vibeproxy', kb: { adapter: { manifest: './dist/manifest.js' } } }),
    );
    await fs.writeFile(
      path.join(vibeproxyDir, 'dist', 'manifest.js'),
      [
        '// src/manifest.ts',
        'var VIBEPROXY_MODEL_CONFIG_KEY = "model";',
        'var manifest = {',
        '  id: "@kb-labs/adapters-vibeproxy",',
        '  implements: "ILLM",',
        '  configSchema: {',
        '    [VIBEPROXY_MODEL_CONFIG_KEY]: { type: "string", required: true },',
        '    timeout: { type: "number", default: 12e4 },',
        '  },',
        '};',
        'export { VIBEPROXY_MODEL_CONFIG_KEY, manifest };',
      ].join('\n'),
    );
    expect(await loadAdapterManifestStatic(vibeproxyDir, '@kb-labs/adapters-vibeproxy')).toEqual({
      id: '@kb-labs/adapters-vibeproxy',
      implements: 'ILLM',
      configSchema: {
        model: { type: 'string', required: true },
        timeout: { type: 'number', default: 120000 },
      },
    });
  });

  // case: S-386.2
  it('fails closed for non-exported, re-exported, duplicate, mutated, or unsafe constant bindings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cases = [
      'var manifest = { id: "not-exported" };\n',
      'var manifest = { id: "wrong-export" }; export { manifest as other };\n',
      'export { manifest } from "./other.js";\n',
      'var manifest = { id: "a" }; var manifest = { id: "b" }; export { manifest };\n',
      'export const manifest = { id: "a" }; export { manifest };\n',
      'var M = "safe"; M = "evil"; var manifest = { id: M }; export { manifest };\n',
      'var M = "safe"; function f() { M = "mutated"; } var manifest = { id: M }; export { manifest };\n',
      'var N = 1; N += 2; var manifest = { id: "ok", n: N }; export { manifest };\n',
      'var N = 1; N++; var manifest = { id: "ok", n: N }; export { manifest };\n',
      'var K = "__proto__"; var manifest = { id: "ok", [K]: { polluted: true } }; export { manifest };\n',
      'var K = "constructor"; var manifest = { id: "ok", [K]: {} }; export { manifest };\n',
      'var K = 1; var manifest = { id: "ok", [K]: "v" }; export { manifest };\n',
      'var M = "a"; var M = "b"; var manifest = { id: M }; export { manifest };\n',
      'var M = compute(); var manifest = { id: M }; export { manifest };\n',
      'var M = "a" + "b"; var manifest = { id: M }; export { manifest };\n',
      'var manifest = Object.freeze({ id: "ok" }); export { manifest };\n',
    ];
    for (const source of cases) {
      const dir = await makePackageDir();
      await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(dir, 'dist', 'index.js'), source);
      expect(await loadAdapterManifestStatic(dir, 'unsafe-adapter')).toBeNull();
    }
    expect(warnSpy).toHaveBeenCalled();
  });

  // case: S-386.2
  it('blocks symlinks in dist/index.js that escape packageRoot', async () => {
    const dir = await makePackageDir();
    const outsideDir = await makePackageDir();
    await fs.writeFile(
      path.join(outsideDir, 'outside.js'),
      'export const manifest = { id: "escaped-adapter" };\n',
    );
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.symlink(path.join(outsideDir, 'outside.js'), path.join(dir, 'dist', 'index.js'));

    expect(await loadAdapterManifestStatic(dir, 'symlink-escape')).toBeNull();
  });

  // case: S-220.13
  it('throws AdapterManifestLoadError instead of falling back to dist/index.js when declared manifest is inaccessible', async () => {
    const dir = await makePackageDir();
    const restrictedDir = path.join(dir, 'restricted');
    await fs.mkdir(restrictedDir, { recursive: true });
    await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@kb-labs/inaccessible-declared',
        version: '1.0.0',
        kb: { adapter: { manifest: './restricted/manifest.js' } },
      }),
    );
    await fs.writeFile(
      path.join(restrictedDir, 'manifest.js'),
      'export const manifest = { id: "real-adapter", implements: "cache" };\n',
    );
    await fs.writeFile(
      path.join(dir, 'dist', 'index.js'),
      'export const manifest = { id: "fallback-adapter", implements: "cache" };\n',
    );
    await fs.chmod(restrictedDir, 0o000);
    try {
      await expect(loadAdapterManifestStatic(dir, '@kb-labs/inaccessible-declared'))
        .rejects.toMatchObject({ code: 'KB_ADAPTER_MANIFEST_LOAD' });
    } finally {
      await fs.chmod(restrictedDir, 0o755);
    }
  });
});
