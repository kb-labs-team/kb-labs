import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/sdk/testing';

// Mock packer — avoids execa + node:fs built-ins
vi.mock('../../../src/pack-plugin.js', () => ({
  packPlugin: vi.fn(),
  embedRegistryDescriptor: vi.fn((tarball: Buffer) => tarball),
}));

// Mock registry HTTP client (includes resolveRegistryHandle — credential provider chain)
vi.mock('../../../src/registry-http.js', () => ({
  registryPostMultipart: vi.fn(),
  registryPatch: vi.fn(),
  resolveRegistryHandle: vi.fn(),
}));

// Mock fs only for package.json reads
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, readFile: vi.fn() };
});

import * as fsPromises from 'node:fs/promises';
import * as packModule from '../../../src/pack-plugin.js';
import { registryPostMultipart, registryPatch, resolveRegistryHandle } from '../../../src/registry-http.js';
import publishCommand from '../../../src/commands/publish.js';

const mockedReadFile = vi.mocked(fsPromises.readFile);
const mockedPackPlugin = vi.mocked(packModule.packPlugin);
const mockedPostMultipart = vi.mocked(registryPostMultipart);
const mockedPatch = vi.mocked(registryPatch);
const mockedResolveHandle = vi.mocked(resolveRegistryHandle);

const VALID_PKG = JSON.stringify({
  name: 'my-plugin',
  version: '1.0.0',
  description: 'Test plugin',
  kb: { manifest: { id: '@kb-labs/test' } },
});

const PUBLISH_RESULT = {
  handle: 'kirill',
  name: 'my-plugin',
  version: '1.0.0',
  visibility: 'public',
  trust: 'trusted',
  installCommand: 'kb marketplace install @kb-labs/test',
  pageUrl: 'https://kblabs.ru/ru/marketplace/kirill/my-plugin',
};

const FAKE_TARBALL = Buffer.from('fake-tarball-bytes');

function createCtxWithHandle(ui?: ReturnType<typeof createCapturedUI>['ui'], cwd?: string) {
  const base = createMockContext({ ui, cwd });
  return Object.assign(base, { handle: 'kirill' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedReadFile.mockResolvedValue(VALID_PKG as any);
  mockedPackPlugin.mockResolvedValue(FAKE_TARBALL);
  mockedPostMultipart.mockResolvedValue(PUBLISH_RESULT);
  mockedResolveHandle.mockResolvedValue('kirill');
});

describe('marketplace:publish', () => {
  it('PB-01: publishes successfully — chain shows name@version and install command', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toEqual(PUBLISH_RESULT);
    // publish.ts uses ctx.ui.chain() — two items: pack step + publish step
    const chainCall = captured.chain[0];
    expect(chainCall).toBeDefined();
    const successItem = chainCall?.find(item => item.status === 'success');
    expect(successItem?.title).toContain('my-plugin@1.0.0');
    expect(successItem?.title).toContain('published');
    expect(successItem?.summary).toMatchObject({ Visibility: 'public' });
  });

  it('PB-02: --json outputs structured result', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: { json: true } }));

    expect(result).toEqual(PUBLISH_RESULT);

  });

  it('PB-03: --private passes visibility=private to registry', async () => {
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    await publishCommand.execute(ctx, mockCLIInput({ flags: { private: true } }));

    const fields = mockedPostMultipart.mock.calls[0]?.[2];
    expect(fields).toBeDefined();
    const meta = JSON.parse(fields!.meta!);
    expect(meta.visibility).toBe('private');
  });

  it('PB-04: cannot read package.json — exitCode 1, error shown', async () => {
    mockedReadFile.mockRejectedValue(new Error('ENOENT'));
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false });
    expect(mockedPackPlugin).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  it('PB-05: package.json missing name/version — exitCode 1', async () => {
    mockedReadFile.mockResolvedValue(JSON.stringify({ kb: { manifest: true } }) as any);
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false });
    expect(mockedPackPlugin).not.toHaveBeenCalled();
  });

  it('PB-06: no kb.manifest or kb.adapter — exitCode 1', async () => {
    mockedReadFile.mockResolvedValue(JSON.stringify({ name: 'x', version: '1.0.0' }) as any);
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false });
    expect(mockedPackPlugin).not.toHaveBeenCalled();
  });

  it('PB-07: --meta-only patches only allowlisted descriptive metadata, no tarball upload', async () => {
    mockedPatch.mockResolvedValue(undefined);
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: { metaOnly: true } }));

    expect(result).toBeUndefined();
    expect(mockedPackPlugin).not.toHaveBeenCalled();
    expect(mockedPostMultipart).not.toHaveBeenCalled();
    expect(mockedPatch).toHaveBeenCalledWith(
      '/packages/kirill/my-plugin/meta',
      expect.objectContaining({ description: 'Test plugin' }),
      expect.anything(),
    );
    const sentBody = mockedPatch.mock.calls[0]?.[1] as Record<string, unknown>;
    const allowed = new Set(['description', 'readme', 'keywords', 'homepage', 'repository', 'license', 'author']);
    expect(Object.keys(sentBody).every((k) => allowed.has(k))).toBe(true);
    expect(sentBody).not.toHaveProperty('name');
    expect(sentBody).not.toHaveProperty('identity');
    expect(sentBody).not.toHaveProperty('version');
    expect(sentBody).not.toHaveProperty('permissions');
    expect(sentBody).not.toHaveProperty('commands');
    expect(captured.success.length).toBeGreaterThan(0);
  });

  it('PB-11: --meta-only uses handle from credential chain, not KB_REGISTRY_AUTHOR_HANDLE', async () => {
    // env var is deliberately absent — handle must come from resolveRegistryHandle()
    delete process.env.KB_REGISTRY_AUTHOR_HANDLE;
    mockedPatch.mockResolvedValue(undefined);
    mockedResolveHandle.mockResolvedValue('from-creds');

    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: { metaOnly: true } }));

    expect(result).toBeUndefined();
    expect(mockedResolveHandle).toHaveBeenCalled();
    // URL path must contain the handle resolved from credentials
    const [patchPath] = mockedPatch.mock.calls[0]!;
    expect(patchPath).toContain('from-creds');
  });

  it('PB-12: --meta-only URL-encodes scoped package names in PATCH path', async () => {
    mockedReadFile.mockResolvedValue(JSON.stringify({
      name: '@scope/my-plugin',
      version: '1.0.0',
      description: 'Scoped plugin',
      keywords: ['scoped'],
      kb: { manifest: { id: '@scope/my-plugin' } },
    }) as any);
    mockedPatch.mockResolvedValue(undefined);
    mockedResolveHandle.mockResolvedValue('kirill');

    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    await publishCommand.execute(ctx, mockCLIInput({ flags: { metaOnly: true } }));

    expect(mockedPatch).toHaveBeenCalledWith(
      '/packages/kirill/%40scope%2Fmy-plugin/meta',
      expect.objectContaining({ description: 'Scoped plugin', keywords: ['scoped'] }),
      expect.anything(),
    );
    const sentBody = mockedPatch.mock.calls[0]?.[1] as Record<string, unknown>;
    const allowed = new Set(['description', 'readme', 'keywords', 'homepage', 'repository', 'license', 'author']);
    expect(Object.keys(sentBody).every((k) => allowed.has(k))).toBe(true);
  });

  it('PB-08: packPlugin failure — exitCode 1, error shown', async () => {
    mockedPackPlugin.mockRejectedValue(new Error('pnpm pack failed'));
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false });
    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) } });
  });

  // case: S-203.1
  it('keeps publish failure content identical in human and JSON modes', async () => {
    mockedPackPlugin.mockRejectedValue(new Error('package archive failed'));
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const humanResult = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));
    mockedPackPlugin.mockRejectedValue(new Error('package archive failed'));
    const jsonResult = await publishCommand.execute(ctx, mockCLIInput({ flags: { json: true } }));

    if (!humanResult || !jsonResult || !('error' in humanResult) || !('error' in jsonResult)) {
      throw new Error('publish failure results were not returned');
    }
    expect(jsonResult.error).toMatchObject({
      code: humanResult.error.code,
      message: humanResult.error.message,
      hint: humanResult.error.hint,
      correlationId: ctx.requestId,
    });
    expect(humanResult.error.correlationId).toBe(ctx.requestId);
  });

  it('PB-09: registry HTTP error — exitCode 1, error shown in chain', async () => {
    mockedPostMultipart.mockRejectedValue(new Error('Registry publish failed (422): version exists'));
    const { ui, captured } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false });
    // publish.ts uses ctx.ui.chain() for error output — error item has status: 'error'
    const chainCall = captured.chain[0];
    expect(chainCall).toBeDefined();
    const errorItem = chainCall?.find(item => item.status === 'error');
    expect(errorItem?.title).toBe('Publish failed');
  });

  it('PB-10: packPlugin called with resolved plugin dir', async () => {
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui, '/workspace');
    await publishCommand.execute(ctx, mockCLIInput({ flags: { path: 'my-plugin' } }));

    expect(mockedPackPlugin).toHaveBeenCalledWith('/workspace/my-plugin');
  });

  it('PB-13: embeds declarative descriptor and forwards --notes and --channel', async () => {
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    await publishCommand.execute(ctx, mockCLIInput({
      flags: { notes: 'Initial release notes', channel: 'candidate' },
    }));

    const embedSpy = vi.mocked(packModule.embedRegistryDescriptor);
    expect(embedSpy).toHaveBeenCalledWith(
      FAKE_TARBALL,
      expect.objectContaining({
        schemaVersion: 1,
        packageName: 'my-plugin',
        version: '1.0.0',
        identity: '@kb-labs/test',
        primaryKind: 'plugin',
      }),
    );
    const fields = mockedPostMultipart.mock.calls[0]?.[2];
    const parsed = JSON.parse(fields!.meta!);
    expect(parsed.releaseNotes).toBe('Initial release notes');
    expect(parsed.channel).toBe('candidate');
    expect(parsed.descriptor).toMatchObject({
      schemaVersion: 1,
      identity: '@kb-labs/test',
      primaryKind: 'plugin',
    });
  });

  it('PB-14: rejects unresolved workspace:/link:/file: dependencies before packing', async () => {
    mockedReadFile.mockResolvedValue(JSON.stringify({
      name: 'my-plugin',
      version: '1.0.0',
      kb: { manifest: { id: '@alice/my-plugin' } },
      dependencies: { '@kb-labs/sdk': 'workspace:*' },
    }) as any);
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const result = await publishCommand.execute(ctx, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });
    expect(mockedPackPlugin).not.toHaveBeenCalled();
  });

  it('PB-15: requires compiled manifest file path for adapters and rejects inline adapter objects', async () => {
    // Inline object rejected before packing (matches Registry archive-inspector contract)
    mockedReadFile.mockResolvedValue(JSON.stringify({
      name: 'my-adapter',
      version: '1.0.0',
      kb: { adapter: { manifest: { id: '@alice/my-adapter', permissions: ['network:read'] } } },
    }) as any);
    const { ui: inlineUi } = createCapturedUI();
    const inlineResult = await publishCommand.execute(createCtxWithHandle(inlineUi), mockCLIInput({ flags: {} }));
    expect(inlineResult).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });
    expect(mockedPackPlugin).not.toHaveBeenCalled();

    // Real compiled adapter manifest file succeeds and extracts permissions
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-adapter-pub-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'dist', 'manifest.js'),
        "export const manifest = { id: '@alice/my-adapter', version: '1.0.0', permissions: ['network:read'] };\n",
        'utf8',
      );
      mockedReadFile.mockResolvedValue(JSON.stringify({
        name: 'my-adapter',
        version: '1.0.0',
        kb: { adapter: { manifest: './dist/manifest.js' } },
      }) as any);
      const { ui } = createCapturedUI();
      await publishCommand.execute(createCtxWithHandle(ui, tmpDir), mockCLIInput({ flags: {} }));

      const fields = mockedPostMultipart.mock.calls[0]?.[2];
      const parsed = JSON.parse(fields!.meta!);
      expect(parsed.primaryKind).toBe('adapter');
      expect(parsed.meta.identity).toBe('@alice/my-adapter');
      expect(parsed.meta.permissions).toEqual(['network:read']);
      expect(parsed.descriptor).toMatchObject({
        schemaVersion: 1,
        primaryKind: 'adapter',
        identity: '@alice/my-adapter',
        permissions: ['network:read'],
      });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('PB-16: rejects overly long --notes and invalid --channel before packing', async () => {
    const { ui } = createCapturedUI();
    const ctx = createCtxWithHandle(ui);
    const notesRes = await publishCommand.execute(ctx, mockCLIInput({ flags: { notes: 'x'.repeat(16_385) } }));
    expect(notesRes).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });
    expect(mockedPackPlugin).not.toHaveBeenCalled();

    const channelRes = await publishCommand.execute(ctx, mockCLIInput({ flags: { channel: 'beta' } }));
    expect(channelRes).toMatchObject({
      ok: false,
      error: {
        code: expect.stringMatching(/^KB_/),
        hint: expect.stringContaining('candidate'),
      },
    });
    expect(mockedPackPlugin).not.toHaveBeenCalled();
  });

  it('PB-17: returns structured validation error for malformed, missing-dep, or exportless compiled manifests', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-bad-manifest-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
      const cases = [
        { name: 'syntax', code: 'export const manifest = { broken' },
        { name: 'missing-dep', code: "import 'definitely-missing-pkg-xyz'; export const manifest = { id: '@a/b' };" },
        { name: 'no-export', code: 'export const somethingElse = 123;' },
      ];
      for (const tc of cases) {
        await fs.writeFile(path.join(tmpDir, 'dist', 'manifest.js'), tc.code, 'utf8');
        mockedReadFile.mockResolvedValue(JSON.stringify({
          name: `bad-${tc.name}`,
          version: '1.0.0',
          kb: { manifest: './dist/manifest.js' },
        }) as any);
        const { ui } = createCapturedUI();
        const res = await publishCommand.execute(createCtxWithHandle(ui, tmpDir), mockCLIInput({ flags: {} }));
        expect(res, tc.name).toMatchObject({
          ok: false,
          error: {
            code: expect.stringMatching(/^KB_/),
            message: expect.any(String),
            hint: expect.any(String),
          },
        });
        expect(mockedPackPlugin).not.toHaveBeenCalled();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
