import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigWriteError,
  discardStagedPlatformConfig,
  getSecretEnvStatus,
  isAllowlistedSecretEnvVar,
  readLivePlatformConfigRevision,
  readStagedPlatformConfig,
  stagePlatformAdapterPatch,
  stagedConfigPath,
  validateSecretEnvReference,
} from '../index.js';

async function writeFakeAdapter(platformRoot: string, pkgName: string, manifest: Record<string, unknown>) {
  const pkgDir = path.join(platformRoot, 'node_modules', ...pkgName.split('/'));
  await mkdir(pkgDir, { recursive: true });
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: pkgName,
    version: '1.0.0',
    type: 'module',
    exports: { './manifest': './manifest.js', '.': './index.js' },
    kb: { adapter: { manifest: './manifest.js' } },
  }));
  await writeFile(
    path.join(pkgDir, 'manifest.js'),
    `export const manifest = ${JSON.stringify(manifest)};\n`,
  );
  await writeFile(path.join(pkgDir, 'index.js'), 'export default {};\n');
}

describe('platform-adapter-config (ADR-0065)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function setupPlatform() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kb-staged-adapters-'));
    tempDirs.push(root);
    await mkdir(path.join(root, '.kb'), { recursive: true });
    const initial = `{
  // Keep this comment
  "platform": {
    "adapters": {
      "llm": "@kb-labs/adapters-openai"
    },
    "adapterOptions": {
      "llm": {
        "apiKey": "\${OPENAI_API_KEY}",
        "model": "gpt-4o-mini",
        "temperature": 0.2
      }
    }
  }
}
`;
    await writeFile(path.join(root, '.kb', 'kb.config.jsonc'), initial, 'utf8');
    await writeFakeAdapter(root, '@kb-labs/adapters-openai', {
      schema: 'kb.adapter/1',
      manifestVersion: '1.0.0',
      id: 'openai-llm',
      name: 'OpenAI LLM',
      version: '1.0.0',
      description: 'OpenAI',
      author: 'KB Labs',
      license: 'KBPL-1.1',
      type: 'extension',
      implements: 'ILLM',
      networkRequired: true,
      configSchema: {
        apiKey: { type: 'string', secret: true, env: 'OPENAI_API_KEY' },
        model: { type: 'string' },
        temperature: { type: 'number', minimum: 0, maximum: 2 },
        maxTokens: { type: 'number', integer: true, minimum: 1 },
      },
    });
    await writeFakeAdapter(root, '@kb-labs/adapters-vibeproxy', {
      schema: 'kb.adapter/1',
      manifestVersion: '1.0.0',
      id: 'vibeproxy-llm',
      name: 'VibeProxy LLM',
      version: '1.0.0',
      description: 'VibeProxy',
      author: 'KB Labs',
      license: 'KBPL-1.1',
      type: 'extension',
      implements: 'ILLM',
      networkRequired: true,
      configSchema: {
        apiKey: { type: 'string', secret: true, env: 'VIBEPROXY_API_KEY' },
        baseURL: { type: 'string' },
        model: { type: 'string' },
      },
    });
    await writeFakeAdapter(root, '@kb-labs/adapters-telegram', {
      schema: 'kb.adapter/1',
      manifestVersion: '1.0.0',
      id: 'telegram-notifier',
      name: 'Telegram Notifier',
      version: '1.0.0',
      description: 'Telegram',
      author: 'KB Labs',
      license: 'KBPL-1.1',
      type: 'extension',
      implements: 'INotifierChannel',
      networkRequired: true,
      configSchema: {
        botToken: { type: 'string', secret: true, env: 'TELEGRAM_BOT_TOKEN' },
        chatId: { type: 'string' },
      },
    });
    return { root, initial };
  }

  // cases: S-419.3
  it('enforces allowlisted ${ENV_VAR} references and rejects plaintext or arbitrary host env probes', () => {
    expect(isAllowlistedSecretEnvVar('OPENAI_API_KEY', 'OPENAI_API_KEY')).toBe(true);
    expect(isAllowlistedSecretEnvVar('MY_CUSTOM_TOKEN')).toBe(true);
    expect(isAllowlistedSecretEnvVar('KB_LLM_KEY')).toBe(true);
    expect(isAllowlistedSecretEnvVar('HOME')).toBe(false);
    expect(isAllowlistedSecretEnvVar('PATH')).toBe(false);
    expect(isAllowlistedSecretEnvVar('KB_HOST_CONTROL_TOKEN')).toBe(false);

    expect(() => validateSecretEnvReference('platform.adapterOptions.llm.apiKey', ['sk', 'dummy', 'plaintext'].join('-'), 'OPENAI_API_KEY'))
      .toThrowError(expect.objectContaining({ code: 'KB_CONFIG_SECRET_PLAINTEXT' }));
    expect(() => validateSecretEnvReference('platform.adapterOptions.llm.apiKey', '${HOME}', 'OPENAI_API_KEY'))
      .toThrowError(expect.objectContaining({ code: 'KB_CONFIG_INVALID' }));
    expect(() => validateSecretEnvReference('platform.adapterOptions.llm.apiKey', '${VIBEPROXY_API_KEY}', 'VIBEPROXY_API_KEY'))
      .not.toThrow();

    expect(getSecretEnvStatus('OPENAI_API_KEY', {})).toMatchObject({
      envVar: 'OPENAI_API_KEY',
      ref: '${OPENAI_API_KEY}',
      isSet: false,
    });
    expect(getSecretEnvStatus('OPENAI_API_KEY', { OPENAI_API_KEY: 'present' })).toMatchObject({
      envVar: 'OPENAI_API_KEY',
      ref: '${OPENAI_API_KEY}',
      isSet: true,
    });
  });

  // cases: S-421.1, S-183.2, S-183.3
  it('isolates multiple staged saves from live kb.config.jsonc until activation', async () => {
    const { root, initial } = await setupPlatform();
    const liveBefore = await readLivePlatformConfigRevision(root);

    const r2 = await stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      options: { temperature: 0.7 },
      expectedRevision: liveBefore.revision,
      updatedBy: 'admin-1',
    });
    expect(r2.pendingRestart.required).toBe(true);
    expect(r2.activeRevision).toBe(liveBefore.revision);

    const r3 = await stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      options: { maxTokens: 4096 },
      expectedRevision: r2.revision,
      updatedBy: 'admin-1',
    });
    expect(r3.pendingRestart.required).toBe(true);
    expect(r3.changedPaths).toEqual(
      expect.arrayContaining([
        'platform.adapterOptions.llm.temperature',
        'platform.adapterOptions.llm.maxTokens',
      ]),
    );

    // Live file is completely untouched
    expect(await readFile(path.join(root, '.kb', 'kb.config.jsonc'), 'utf8')).toBe(initial);

    // Staged file preserves comment and contains both edits
    const staged = await readStagedPlatformConfig(root);
    expect(staged.exists).toBe(true);
    expect(staged.meta?.baseRevision).toBe(liveBefore.revision);
    expect(staged.meta?.stagedRevision).toBe(r3.revision);
    expect(staged.text).toContain('// Keep this comment');
    const llmOpts = ((staged.document?.platform as Record<string, unknown>)?.adapterOptions as Record<string, unknown>)?.llm as Record<string, unknown>;
    expect(llmOpts).toMatchObject({
      apiKey: '${OPENAI_API_KEY}',
      model: 'gpt-4o-mini',
      temperature: 0.7,
      maxTokens: 4096,
    });

    // Conflict on stale expectedRevision
    await expect(stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      options: { model: 'gpt-4o' },
      expectedRevision: liveBefore.revision,
    })).rejects.toMatchObject({ code: 'KB_CONFIG_CONFLICT' });

    await discardStagedPlatformConfig(root);
    expect((await readStagedPlatformConfig(root)).exists).toBe(false);
    expect(await readFile(stagedConfigPath(root), 'utf8').catch(() => null)).toBeNull();
  });

  // cases: S-419.2
  it('clears previous provider options and credentials when switching providers', async () => {
    const { root } = await setupPlatform();

    const result = await stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      binding: '@kb-labs/adapters-vibeproxy',
      options: { model: 'claude-3-7-sonnet' },
    });

    expect(result.pendingRestart.required).toBe(true);
    const staged = await readStagedPlatformConfig(root);
    const llmOpts = ((staged.document?.platform as Record<string, unknown>)?.adapterOptions as Record<string, unknown>)?.llm as Record<string, unknown>;
    expect(llmOpts).toEqual({ model: 'claude-3-7-sonnet' });
    expect(llmOpts.apiKey).toBeUndefined();
  });

  // cases: S-419.2, S-419.3
  it('rejects uninstalled adapter, slot mismatch, invalid option type, and authProvider edits', async () => {
    const { root } = await setupPlatform();

    await expect(stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      binding: '@kb-labs/adapters-nonexistent',
    })).rejects.toMatchObject({ code: 'KB_ADAPTER_NOT_INSTALLED' });

    await expect(stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      binding: '@kb-labs/adapters-telegram',
    })).rejects.toMatchObject({ code: 'KB_ADAPTER_SLOT_MISMATCH' });

    await expect(stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'llm',
      options: { temperature: 'hot' },
    })).rejects.toMatchObject({ code: 'KB_CONFIG_INVALID' });

    await expect(stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'authProvider',
      binding: '@kb-labs/adapters-openai',
    })).rejects.toBeInstanceOf(ConfigWriteError);
  });

  // cases: S-419.2
  it('stages binding for an enabled adapter linked only via .kb/marketplace.lock', async () => {
    const { root } = await setupPlatform();
    const qdrantDir = path.join(root, 'adapters', 'qdrant');
    await mkdir(qdrantDir, { recursive: true });
    await writeFile(path.join(qdrantDir, 'package.json'), JSON.stringify({
      name: '@kb-labs/adapters-qdrant',
      type: 'module',
      kb: { adapter: { manifest: './manifest.mjs' } },
    }));
    await writeFile(path.join(qdrantDir, 'manifest.mjs'), `export const manifest = ${JSON.stringify({
      schema: 'kb.adapter/1',
      manifestVersion: '1.0.0',
      id: 'qdrant-vector-store',
      name: 'Qdrant Vector Store',
      version: '1.0.0',
      type: 'core',
      implements: 'IVectorStore',
      networkRequired: true,
      configSchema: {
        url: { type: 'string' },
      },
    })};`);
    await writeFile(path.join(root, '.kb', 'marketplace.lock'), JSON.stringify({
      schema: 'kb.marketplace/3',
      adapters: {
        '@kb-labs/adapters-qdrant': {
          resolvedPath: './adapters/qdrant',
          enabled: true,
          source: 'platform',
        },
      },
    }));

    const result = await stagePlatformAdapterPatch({
      platformRoot: root,
      slot: 'vectorStore',
      binding: '@kb-labs/adapters-qdrant',
      options: { url: 'http://localhost:6333' },
    });

    expect(result.pendingRestart.required).toBe(true);
    const staged = await readStagedPlatformConfig(root);
    const platform = staged.document?.platform as Record<string, unknown>;
    expect((platform.adapters as Record<string, unknown>).vectorStore).toBe('@kb-labs/adapters-qdrant');
    expect(((platform.adapterOptions as Record<string, unknown>).vectorStore as Record<string, unknown>).url).toBe('http://localhost:6333');
  });
});
