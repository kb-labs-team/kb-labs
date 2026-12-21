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
});
