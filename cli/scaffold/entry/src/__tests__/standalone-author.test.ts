import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';
import { validateManifest, type ManifestV3 } from '@kb-labs/sdk/contracts';
import { scaffoldRun } from '../commands/scaffold.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('standalone plugin --author scaffolding', () => {
  // case: S-478.8
  it('generates @alice/demo with author metadata, zero workspace:* deps, valid ManifestV3, and single-package next steps', async () => {
    const cwd = await makeTempDir('kb-scaffold-author-');
    const outDir = join(cwd, 'demo');
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ cwd, ui });

    const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
      mode: 'standalone',
      author: 'alice',
      out: outDir,
      yes: true,
    });

    expect(exitCode).toBe(0);

    const pkgRaw = await readFile(join(outDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      name: string;
      author?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe('@alice/demo');
    expect(pkg.author).toBe('alice');
    expect(pkgRaw).not.toContain('workspace:*');

    const manifestSrc = await readFile(join(outDir, 'src', 'manifest.ts'), 'utf8');
    expect(manifestSrc).toContain('@alice/demo');

    // Parse emitted JSON object from `const baseManifest = { ... } as const;`.
    const jsonMatch = manifestSrc.match(/const\s+baseManifest\s*=\s*(\{[\s\S]*?\})\s*(?:as\s+const|satisfies\s+[^;]+)?;/);
    expect(jsonMatch, `expected manifest object literal in src/manifest.ts:\n${manifestSrc}`).not.toBeNull();
    const parsedManifest = JSON.parse(jsonMatch![1]!) as ManifestV3;
    expect(parsedManifest.id).toBe('@alice/demo');
    expect(validateManifest(parsedManifest)).toEqual({ valid: true, errors: [] });

    const successText = JSON.stringify(captured.success);
    expect(successText).toContain('pnpm build');
    expect(successText).not.toContain('pnpm -w build');
    expect(successText).toContain('kb project add .');
    expect(successText).toContain('kb marketplace link demo');
    expect(successText).not.toContain('pnpm kb scaffold doctor');
    expect(successText).toContain('kb scaffold doctor');
    expect(successText).not.toContain('packages/demo-entry');
  });

  // case: S-478.8
  it('normalizes a single leading @ on --author', async () => {
    const cwd = await makeTempDir('kb-scaffold-author-at-');
    const outDir = join(cwd, 'demo');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ cwd, ui });

    const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
      mode: 'standalone',
      author: '@alice',
      out: outDir,
      yes: true,
    });

    expect(exitCode).toBe(0);
    const pkg = JSON.parse(await readFile(join(outDir, 'package.json'), 'utf8')) as {
      name: string;
      author?: string;
    };
    expect(pkg.name).toBe('@alice/demo');
    expect(pkg.author).toBe('alice');
    expect(await readFile(join(outDir, 'src', 'manifest.ts'), 'utf8')).toContain('@alice/demo');
  });

  // case: S-478.8
  it('defaults output directory to .kb/plugins/demo when --out is omitted', async () => {
    const cwd = await makeTempDir('kb-scaffold-author-default-out-');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ cwd, ui });

    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
        mode: 'standalone',
        author: 'alice',
        yes: true,
      });

      expect(exitCode).toBe(0);
      const expectedDir = join(cwd, '.kb', 'plugins', 'demo');
      expect(await exists(join(expectedDir, 'package.json'))).toBe(true);
      const pkg = JSON.parse(await readFile(join(expectedDir, 'package.json'), 'utf8')) as {
        name: string;
        author?: string;
      };
      expect(pkg.name).toBe('@alice/demo');
      expect(pkg.author).toBe('alice');
    } finally {
      process.chdir(prevCwd);
    }
  });

  // case: S-478.8
  it('rejects invalid author handles without writing files', async () => {
    const invalidHandles = [
      '',
      'a',
      'Alice',
      '1alice',
      'alice-',
      'alice_dev',
      '@@alice',
      '../alice',
      'a'.repeat(33),
    ];

    for (const handle of invalidHandles) {
      const cwd = await makeTempDir('kb-scaffold-invalid-author-');
      const outDir = join(cwd, 'demo');
      const { ui, captured } = createCapturedUI();
      const ctx = createMockContext({ cwd, ui });

      const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
        mode: 'standalone',
        author: handle,
        out: outDir,
        yes: true,
        json: true,
      });

      expect(exitCode, `expected invalid handle "${handle}" to fail`).not.toBe(0);
      expect(await exists(outDir), `expected no files written for "${handle}"`).toBe(false);
      expect(captured.json[0]).toMatchObject({ ok: false });
    }
  });

  // case: S-478.8
  it('rejects reserved author handles with an actionable hint', async () => {
    const reservedHandles = [
      'kb-labs',
      '@kb-labs',
      'kblabs',
      'kb',
      'core',
      'sdk',
      'official',
      'system',
      'admin',
      'root',
      'registry',
      'marketplace',
    ];

    for (const handle of reservedHandles) {
      const cwd = await makeTempDir('kb-scaffold-reserved-author-');
      const outDir = join(cwd, 'demo');
      const { ui, captured } = createCapturedUI();
      const ctx = createMockContext({ cwd, ui });

      const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
        mode: 'standalone',
        author: handle,
        out: outDir,
        yes: true,
        json: true,
      });

      expect(exitCode, `expected reserved handle "${handle}" to fail`).not.toBe(0);
      expect(await exists(outDir), `expected no files written for "${handle}"`).toBe(false);
      const payload = JSON.stringify(captured.json[0] ?? {});
      expect(payload).toMatch(/reserved/i);
      expect(payload).toMatch(/hint/i);
    }
  });

  // case: S-478.8
  it('rejects conflicting --author and --scope, and accepts matching --scope', async () => {
    const cwd = await makeTempDir('kb-scaffold-author-scope-');
    const badOut = join(cwd, 'bad');
    const goodOut = join(cwd, 'good');

    for (const scope of ['@bob', '@kb-labs']) {
      const { ui, captured } = createCapturedUI();
      const ctx = createMockContext({ cwd, ui });
      const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
        mode: 'standalone',
        author: 'alice',
        scope,
        out: badOut,
        yes: true,
        json: true,
      });
      expect(exitCode, `expected --author alice --scope ${scope} to fail`).not.toBe(0);
      expect(await exists(badOut)).toBe(false);
      expect(JSON.stringify(captured.json[0] ?? {})).toMatch(/scope/i);
    }

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ cwd, ui });
    const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
      mode: 'standalone',
      author: 'alice',
      scope: '@alice',
      out: goodOut,
      yes: true,
    });
    expect(exitCode).toBe(0);
    const pkg = JSON.parse(await readFile(join(goodOut, 'package.json'), 'utf8')) as {
      name: string;
      author?: string;
    };
    expect(pkg.name).toBe('@alice/demo');
    expect(pkg.author).toBe('alice');
  });

  // case: S-478.8
  it('defaults to standalone mode when --mode is omitted (accepts --author without --mode for plugins and adapters)', async () => {
    const cwd = await makeTempDir('kb-scaffold-default-standalone-');
    const pluginOut = join(cwd, 'demo');
    const adapterOut = join(cwd, 'my-llm');

    const { ui: pUi } = createCapturedUI();
    const pCtx = createMockContext({ cwd, ui: pUi });
    expect(await scaffoldRun.run(pCtx, ['plugin', 'demo'], { author: 'alice', out: pluginOut, yes: true })).toBe(0);
    const pluginPkg = JSON.parse(await readFile(join(pluginOut, 'package.json'), 'utf8')) as { name: string; author?: string };
    expect(pluginPkg.name).toBe('@alice/demo');
    expect(pluginPkg.author).toBe('alice');

    const { ui: aUi, captured: aCaptured } = createCapturedUI();
    const aCtx = createMockContext({ cwd, ui: aUi });
    expect(await scaffoldRun.run(aCtx, ['adapter', 'my-llm'], { author: 'alice', out: adapterOut, yes: true })).toBe(0);
    const adapterPkgRaw = await readFile(join(adapterOut, 'package.json'), 'utf8');
    const adapterPkg = JSON.parse(adapterPkgRaw) as {
      name: string;
      author?: string;
      kb?: { adapter?: { manifest?: string } };
    };
    expect(adapterPkg.name).toBe('@alice/my-llm');
    expect(adapterPkg.author).toBe('alice');
    expect(adapterPkg.kb?.adapter?.manifest).toBe('./dist/manifest.js');
    expect(adapterPkgRaw).not.toContain('workspace:*');

    const adapterManifest = await readFile(join(adapterOut, 'src', 'manifest.ts'), 'utf8');
    expect(adapterManifest).toContain("import type { AdapterManifest } from '@kb-labs/sdk/adapters';");
    expect(adapterManifest).toContain('export const manifest: AdapterManifest = {');
    expect(adapterManifest).not.toContain('defineAdapterManifest');
    expect(adapterManifest).toContain("schema: 'kb.adapter/1'");
    expect(adapterManifest).toContain("id: '@alice/my-llm'");

    const adapterSuccess = JSON.stringify(aCaptured.success);
    expect(adapterSuccess).toContain('pnpm build');
    expect(adapterSuccess).not.toContain('pnpm -w build');
    expect(adapterSuccess).toContain('kb marketplace link --scope platform my-llm');
    expect(adapterSuccess).toContain('kb marketplace bind <slot> @alice/my-llm');
  });

  // case: S-478.8
  it('rejects --author with --mode in-workspace for both plugins and adapters without writing files', async () => {
    const cwd = await makeTempDir('kb-scaffold-author-mode-');
    const outDir = join(cwd, 'out');

    const cases: Array<{ argv: string[]; flags: Record<string, unknown>; pattern: RegExp }> = [
      { argv: ['plugin', 'demo'], flags: { mode: 'in-workspace', author: 'alice', out: outDir, yes: true, json: true }, pattern: /standalone/i },
      { argv: ['adapter', 'my-llm'], flags: { mode: 'in-workspace', author: 'alice', out: outDir, yes: true, json: true }, pattern: /standalone/i },
    ];

    for (const tc of cases) {
      const { ui, captured } = createCapturedUI();
      const ctx = createMockContext({ cwd, ui });
      const exitCode = await scaffoldRun.run(ctx, tc.argv, tc.flags);
      expect(exitCode).toBe(2);
      expect(await exists(outDir)).toBe(false);
      expect(JSON.stringify(captured.json[0] ?? {})).toMatch(tc.pattern);
    }
  });

  // case: S-478.8
  it('preserves S-003.1 default @kb-labs/demo under .kb/plugins/demo when --author and --mode are omitted (defaults to standalone)', async () => {
    const cwd = await makeTempDir('kb-scaffold-default-');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ cwd, ui });

    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const exitCode = await scaffoldRun.run(ctx, ['plugin', 'demo'], {
        yes: true,
      });

      expect(exitCode).toBe(0);
      const expectedDir = join(cwd, '.kb', 'plugins', 'demo');
      const pkgRaw = await readFile(join(expectedDir, 'package.json'), 'utf8');
      const pkg = JSON.parse(pkgRaw) as {
        name: string;
        author?: string;
      };
      expect(pkg.name).toBe('@kb-labs/demo');
      expect(pkg.author).toBeUndefined();
      expect(pkgRaw).not.toContain('workspace:*');
      expect(await readFile(join(expectedDir, 'src', 'manifest.ts'), 'utf8')).toContain('@kb-labs/demo');
    } finally {
      process.chdir(prevCwd);
    }
  });
});
