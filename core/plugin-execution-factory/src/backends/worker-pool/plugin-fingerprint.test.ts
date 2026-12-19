import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { computePluginBuildFingerprint } from './plugin-fingerprint.js';
import { WorkerPool } from './pool.js';
import type { ExecutionRequest } from '../../types.js';

function makeRequest(pluginRoot: string, handlerRef = 'dist/index.js'): ExecutionRequest {
  return {
    executionId: `exec-${Math.random().toString(36).slice(2)}`,
    pluginRoot,
    handlerRef,
    input: {},
    descriptor: {
      hostType: 'cli',
      pluginId: '@kb-labs/demo',
      pluginVersion: '1.0.0',
      handlerId: 'hello',
      requestId: `req-${Math.random().toString(36).slice(2)}`,
      permissions: {},
      hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    },
  };
}

const FIXTURE_WORKER_SCRIPT = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

process.on('message', async (msg) => {
  if (msg.type === 'health') {
    process.send({
      type: 'healthOk',
      memoryUsage: process.memoryUsage(),
      uptime: process.uptime(),
    });
    return;
  }
  if (msg.type === 'shutdown') {
    process.exit(0);
    return;
  }
  if (msg.type === 'execute') {
    const entry = path.resolve(msg.request.pluginRoot, msg.request.handlerRef);
    const mod = await import(pathToFileURL(entry).href);
    const greeting = await mod.greet();
    process.send({
      type: 'result',
      requestId: msg.requestId,
      result: {
        ok: true,
        data: { greeting, pid: process.pid },
        executionTimeMs: 1,
      },
    });
  }
});

process.send({ type: 'ready', pid: process.pid });
`;

describe('computePluginBuildFingerprint & WorkerPool reload', () => {
  const tempDirs: string[] = [];
  let pool: WorkerPool | undefined;

  afterEach(async () => {
    if (pool) {
      await pool.shutdown(2000);
      pool = undefined;
    }
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  // case: S-003.5
  it('changes fingerprint when a nested dist chunk changes with identical length', async () => {
    const pluginRoot = await mkdtemp(path.join(tmpdir(), 'kb-plugin-fp-'));
    tempDirs.push(pluginRoot);
    await mkdir(path.join(pluginRoot, 'dist', 'core'), { recursive: true });
    await writeFile(path.join(pluginRoot, 'dist', 'index.js'), 'export { greet } from "./core/hello.js";\n');
    await writeFile(path.join(pluginRoot, 'dist', 'core', 'hello.js'), 'export const greet = () => "Hello v1";\n');

    const fp1 = await computePluginBuildFingerprint(pluginRoot, 'dist/index.js');
    expect(fp1).toBeTruthy();

    // Unchanged build keeps identical fingerprint
    expect(await computePluginBuildFingerprint(pluginRoot, 'dist/index.js')).toBe(fp1);

    // Same byte length edit in nested chunk produces a different fingerprint
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(path.join(pluginRoot, 'dist', 'core', 'hello.js'), 'export const greet = () => "Hello v2";\n');

    const fp2 = await computePluginBuildFingerprint(pluginRoot, 'dist/index.js');
    expect(fp2).toBeTruthy();
    expect(fp2).not.toBe(fp1);
  });

  // case: S-003.5
  it('recycles a warm worker and imports fresh nested dist chunks after rebuild', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'kb-worker-reload-'));
    tempDirs.push(workDir);
    const pluginRoot = path.join(workDir, 'plugin');
    const workerScript = path.join(workDir, 'worker.mjs');

    await mkdir(path.join(pluginRoot, 'dist', 'core'), { recursive: true });
    await writeFile(workerScript, FIXTURE_WORKER_SCRIPT);
    await writeFile(path.join(pluginRoot, 'dist', 'index.js'), 'export { greet } from "./core/hello.js";\n');
    await writeFile(path.join(pluginRoot, 'dist', 'core', 'hello.js'), 'export const greet = () => "Hello v1";\n');

    pool = new WorkerPool(workerScript, {
      min: 1,
      max: 1,
      acquireTimeoutMs: 5000,
      healthCheckIntervalMs: 60_000,
    });
    await pool.start();

    // First call warms the worker with v1
    const r1 = await pool.execute(makeRequest(pluginRoot));
    expect(r1.ok).toBe(true);
    const d1 = r1.data as { greeting: string; pid: number };
    expect(d1.greeting).toBe('Hello v1');

    // Second call with unchanged build reuses the same warm worker
    const r2 = await pool.execute(makeRequest(pluginRoot));
    expect(r2.ok).toBe(true);
    const d2 = r2.data as { greeting: string; pid: number };
    expect(d2.greeting).toBe('Hello v1');
    expect(d2.pid).toBe(d1.pid);

    // Rebuild nested chunk dist/core/hello.js
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(path.join(pluginRoot, 'dist', 'core', 'hello.js'), 'export const greet = () => "Hello v2";\n');

    // Third call must recycle the stale worker and print the fresh greeting
    const r3 = await pool.execute(makeRequest(pluginRoot));
    expect(r3.ok).toBe(true);
    const d3 = r3.data as { greeting: string; pid: number };
    expect(d3.greeting).toBe('Hello v2');
    expect(d3.pid).not.toBe(d1.pid);
  });
});
