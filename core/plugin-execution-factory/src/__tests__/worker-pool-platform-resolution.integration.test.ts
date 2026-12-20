import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkerPoolBackend } from '../backends/worker-pool/backend.js';
import type { ExecutionRequest } from '../types.js';

const workerScript = fileURLToPath(new URL('../../dist/backends/worker-pool/worker-script.js', import.meta.url));

describe('WorkerPoolBackend platform module resolution', () => {
  let temporaryRoot: string | undefined;
  let previousPlatformRoot: string | undefined;
  let backend: WorkerPoolBackend | undefined;

  beforeEach(() => {
    previousPlatformRoot = process.env.KB_PLATFORM_ROOT;
    delete process.env.KB_PLATFORM_ROOT;
  });

  afterEach(async () => {
    await backend?.shutdown();
    backend = undefined;
    if (previousPlatformRoot === undefined) {
      delete process.env.KB_PLATFORM_ROOT;
    } else {
      process.env.KB_PLATFORM_ROOT = previousPlatformRoot;
    }
    if (temporaryRoot) {
      await rm(temporaryRoot, { recursive: true, force: true });
      temporaryRoot = undefined;
    }
  });

  it('carries trusted platform root through the worker pool without exposing it as plugin env', async () => {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'kb-worker-platform-root-'));
    const platformRoot = join(temporaryRoot, 'platform');
    const pluginRoot = join(temporaryRoot, 'store', 'entries', 'plugin', 'node_modules', 'plugin');

    const writePackage = async (root: string, name: string, source: string): Promise<void> => {
      const packageDir = join(root, ...name.split('/'));
      await mkdir(packageDir, { recursive: true });
      await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.mjs' }));
      await writeFile(join(packageDir, 'index.mjs'), source);
    };
    await writePackage(join(platformRoot, 'node_modules'), '@kb-labs/sdk', "import { owner } from '@kb-labs/shared-command-kit'; export const ownerFromSdk = owner;");
    await writePackage(join(platformRoot, 'node_modules'), '@kb-labs/shared-command-kit', "export const owner = 'platform';");
    await writePackage(join(pluginRoot, '..'), '@kb-labs/sdk', "import { owner } from '@kb-labs/shared-command-kit'; export const ownerFromSdk = owner;");
    const handlerPath = join(pluginRoot, 'handler.mjs');
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(join(pluginRoot, 'package.json'), JSON.stringify({ name: 'plugin', type: 'module' }));
    await writeFile(handlerPath, "import { ownerFromSdk } from '@kb-labs/sdk'; export default { execute: async () => `${ownerFromSdk}:${process.env.KB_PLATFORM_ROOT ?? 'hidden'}` };");

    const logger = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, flush: async () => {}, child() { return this; } };
    backend = new WorkerPoolBackend({
      platform: { logger, getAdapter: () => undefined } as never,
      workerScript,
      min: 1,
      max: 1,
      healthCheckIntervalMs: 60_000,
    });
    const request: ExecutionRequest = {
      executionId: 'worker-platform-root-chain',
      descriptor: {
        hostType: 'cli',
        pluginId: '@kb-labs/test',
        pluginVersion: '1.0.0',
        requestId: 'worker-platform-root-chain',
        handlerId: 'test:command',
        permissions: {},
        hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
      },
      pluginRoot,
      handlerRef: 'handler.mjs',
      input: {},
      platformRoot,
      env: { KB_PLATFORM_ROOT: join(temporaryRoot, 'attacker-controlled-root') },
      workspace: { cwd: temporaryRoot },
    };

    const result = await backend.execute(request);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result.data).toBe('platform:hidden');
  }, 15_000);
});
