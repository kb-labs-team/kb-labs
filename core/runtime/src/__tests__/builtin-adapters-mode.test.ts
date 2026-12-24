import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadPlatformConfig } from '../config-loader.js';
import { initPlatform, resetPlatform } from '../loader.js';
import { platform } from '../container.js';
import { AdapterConfigError, AdapterUnavailableError, toErrorEnvelope } from '@kb-labs/core-platform';

describe('KB_PLATFORM_ADAPTERS=builtin mode (S-179.53)', () => {
  let root: string;

  beforeEach(async () => {
    await resetPlatform();
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'kb-builtin-adapters-')));
    mkdirSync(path.join(root, '.kb'), { recursive: true });
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'test-workspace', private: true }),
    );
    writeFileSync(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - "adapters/*"\n',
    );
    // Unbuilt configured workspace adapter — default mode must fail closed, builtin mode must skip it.
    const unbuiltDir = path.join(root, 'adapters', 'fake-unbuilt');
    mkdirSync(unbuiltDir, { recursive: true });
    writeFileSync(
      path.join(unbuiltDir, 'package.json'),
      JSON.stringify({
        name: '@kb-labs/adapters-fake-unbuilt',
        version: '0.0.0',
        type: 'module',
        main: './dist/index.js',
        kb: { adapter: { manifest: './dist/index.js' } },
      }),
    );
    writeFileSync(
      path.join(root, '.kb', 'kb.config.jsonc'),
      JSON.stringify({
        platform: {
          mode: 'development',
          adapters: {
            storage: '@kb-labs/adapters-fake-unbuilt',
            analytics: '@kb-labs/adapters-fake-unbuilt',
            llm: '@kb-labs/adapters-fake-unbuilt',
          },
          adapterOptions: {
            storage: { baseDir: 'storage' },
          },
        },
        plugins: {
          release: {
            customFlag: true,
          },
        },
      }),
    );
  });

  afterEach(async () => {
    await resetPlatform();
    rmSync(root, { recursive: true, force: true });
  });

  // case: S-179.53
  it('rejects invalid KB_PLATFORM_ADAPTERS values with KB_CONFIG_INVALID', async () => {
    let caught: unknown;
    try {
      await loadPlatformConfig({
        startDir: root,
        projectScope: 'platform',
        loadEnvFile: false,
        env: { KB_PLATFORM_ROOT: root, KB_HOME: path.join(root, '.home'), KB_PLATFORM_ADAPTERS: 'unknown' },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AdapterConfigError);
    const envelope = toErrorEnvelope(caught);
    expect(envelope.code).toBe('KB_CONFIG_INVALID');
    expect(envelope.message).toContain('configured');
    expect(envelope.message).toContain('builtin');
    expect(envelope.hint).toContain('KB_PLATFORM_ADAPTERS');
  });

  // case: S-179.53
  it('clears configured adapters, preserves plugin config, and initializes built-in defaults in builtin mode', async () => {
    const loaded = await loadPlatformConfig({
      startDir: root,
      projectScope: 'platform',
      loadEnvFile: false,
      env: { KB_PLATFORM_ROOT: root, KB_HOME: path.join(root, '.home'), KB_PLATFORM_ADAPTERS: 'builtin' },
    });

    expect(loaded.builtinAdapters).toBe(true);
    expect(loaded.platformConfig.adapters).toEqual({});
    expect(loaded.platformConfig.adapterOptions).toEqual({});
    expect(loaded.effectiveConfig).toBeDefined();

    await initPlatform(
      loaded.platformConfig,
      root,
      undefined,
      undefined,
      {
        workspaceDevelopment: true,
        workspaceRoot: root,
        catalog: loaded.catalog,
        builtinAdapters: loaded.builtinAdapters,
      },
    );

    expect(platform.isReal('storage')).toBe(false);
    expect(platform.isReal('analytics')).toBe(false);
    let llmError: unknown;
    try {
      await platform.llm.complete('hello');
    } catch (error) {
      llmError = error;
    }
    expect(llmError).toBeInstanceOf(AdapterUnavailableError);
    expect(llmError).toMatchObject({ name: 'AdapterUnavailableError', slot: 'llm', reason: 'not-configured' });
    expect(toErrorEnvelope(llmError).code).toBe('KB_ADAPTER_NOT_CONFIGURED');
  });

  // case: S-179.6
  it('keeps S-179.6 fail-closed behavior when KB_PLATFORM_ADAPTERS is unset or configured', async () => {
    for (const mode of [undefined, 'configured'] as const) {
      await resetPlatform();
      const loaded = await loadPlatformConfig({
        startDir: root,
        projectScope: 'platform',
        loadEnvFile: false,
        env: {
          KB_PLATFORM_ROOT: root,
          KB_HOME: path.join(root, '.home'),
          ...(mode ? { KB_PLATFORM_ADAPTERS: mode } : {}),
        },
      });
      expect(loaded.builtinAdapters).toBeUndefined();
      expect(loaded.platformConfig.adapters?.storage).toBe('@kb-labs/adapters-fake-unbuilt');
      await expect(
        initPlatform(
          loaded.platformConfig,
          root,
          undefined,
          undefined,
          {
            workspaceDevelopment: true,
            workspaceRoot: root,
            catalog: loaded.catalog,
            builtinAdapters: loaded.builtinAdapters,
          },
        ),
      ).rejects.toBeInstanceOf(AdapterUnavailableError);
    }
  });
});
