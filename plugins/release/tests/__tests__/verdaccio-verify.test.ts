import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

interface MockSpawnResult {
  status: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  delayMs?: number;
}

const mockSpawnImpl = vi.fn<(cmd: string, args: string[], options?: { cwd?: string; timeout?: number }) => MockSpawnResult>(() => ({
  status: 0,
  stdout: '',
  stderr: '',
}));
const capturedSpawnCalls: Array<{ cmd: string; args: string[]; options?: { cwd?: string; timeout?: number } }> = [];

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawnSync: vi.fn(() => ({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from(''), pid: 1, output: [], signal: null })),
  spawn: vi.fn((cmd: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
    capturedSpawnCalls.push({ cmd, args, options });
    const outcome = mockSpawnImpl(cmd, args, options);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => true);

    const emit = () => {
      if (outcome.stdout) child.stdout.emit('data', Buffer.isBuffer(outcome.stdout) ? outcome.stdout : Buffer.from(outcome.stdout));
      if (outcome.stderr) child.stderr.emit('data', Buffer.isBuffer(outcome.stderr) ? outcome.stderr : Buffer.from(outcome.stderr));
      child.emit('close', outcome.status);
    };
    if (outcome.delayMs && outcome.delayMs > 0) {
      setTimeout(emit, outcome.delayMs);
    } else {
      queueMicrotask(emit);
    }
    return child;
  }),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
}));

vi.mock('../../src/core/planner.js', () => ({
  isVersionPublished: vi.fn(),
}));

import * as fs from 'node:fs';
import { isVersionPublished } from '../../src/core/planner';
import { verifyAgainstRegistry } from '../../src/core/verdaccio-verify.js';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockReadFileSync = vi.mocked(fs.readFileSync);
const mockReaddirSync = vi.mocked(fs.readdirSync);
const mockIsVersionPublished = vi.mocked(isVersionPublished);

function makePackageJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ name: '@kb-labs/fixture', version: '1.0.0', main: 'dist/index.js', ...overrides });
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedSpawnCalls.length = 0;
  mockExistsSync.mockReturnValue(true);
  mockReaddirSync.mockReturnValue(['fixture-1.0.0.tgz'] as unknown as ReturnType<typeof fs.readdirSync>);
  mockReadFileSync.mockReturnValue(makePackageJson() as unknown as ReturnType<typeof fs.readFileSync>);
  mockSpawnImpl.mockImplementation(() => ({ status: 0, stdout: '', stderr: '' }));
});

describe('verifyAgainstRegistry', () => {
  it('fails immediately, without attempting npm pack, when the package is not found on the registry', async () => {
    mockIsVersionPublished.mockResolvedValue(false);

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873' },
    );

    expect(results).toHaveLength(1);
    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('was not found on');
    expect(capturedSpawnCalls).toHaveLength(0);
  });

  it('uses the delivery-owned visibility deadline rather than a fixed retry budget', async () => {
    mockIsVersionPublished
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873', retries: 0, visibilityDeadlineMs: 1_000, retryDelaysMs: [0] },
    );

    expect(mockIsVersionPublished).toHaveBeenCalledTimes(3);
    expect(results[0]!.success).toBe(true);
  });

  it('pulls the tarball back via npm pack against the given registry once confirmed published', async () => {
    mockIsVersionPublished.mockResolvedValue(true);

    await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873', timeout: 5000 },
    );

    const packCall = capturedSpawnCalls.find(call => call.cmd === 'npm');
    expect(packCall).toBeTruthy();
    expect(packCall!.args).toEqual(expect.arrayContaining(['pack', '@kb-labs/fixture@1.0.0', '--registry', 'http://localhost:4873']));
  });

  it('reports a failure when npm pack cannot retrieve the package from the registry', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    mockSpawnImpl.mockImplementation(cmd => {
      if (cmd === 'npm') {
        return { status: 1, stderr: '404 Not Found' };
      }
      return { status: 0 };
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873' },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('Could not pull');
  });

  it('retries npm pack (not just the published-visibility check) before giving up', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    let packAttempts = 0;
    mockSpawnImpl.mockImplementation(cmd => {
      if (cmd === 'npm') {
        packAttempts++;
        if (packAttempts < 3) {
          return { status: 1, stderr: 'npm error notarget' };
        }
        return { status: 0 };
      }
      return { status: 0 };
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873', retries: 5, retryDelaysMs: [0, 0, 0, 0, 0] },
    );

    expect(packAttempts).toBe(3);
    expect(results[0]!.success).toBe(true);
  });

  it('retries npm pack under the shared visibilityDeadlineMs even when retries is 0', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    let packAttempts = 0;
    mockSpawnImpl.mockImplementation(cmd => {
      if (cmd === 'npm') {
        packAttempts++;
        return packAttempts < 3 ? { status: 1, stderr: 'npm error notarget' } : { status: 0 };
      }
      return { status: 0 };
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873', retries: 0, visibilityDeadlineMs: 1_000, retryDelaysMs: [0] },
    );

    expect(packAttempts).toBe(3);
    expect(results[0]!.success).toBe(true);
  });

  it('reports failure after exhausting the npm pack retry budget', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    let packAttempts = 0;
    mockSpawnImpl.mockImplementation(cmd => {
      if (cmd === 'npm') {
        packAttempts++;
        return { status: 1, stderr: 'npm error notarget' };
      }
      return { status: 0 };
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873', retries: 2, retryDelaysMs: [0, 0] },
    );

    expect(packAttempts).toBe(3);
    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('Could not pull');
  });

  it('verifies packages in bounded parallel batches while preserving order', async () => {
    let active = 0;
    let peak = 0;
    mockIsVersionPublished.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active -= 1;
      return true;
    });

    const packages = Array.from({ length: 6 }, (_, i) => ({
      name: `@kb-labs/pkg-${i}`,
      version: '1.0.0',
      path: `/pkg-${i}`,
    }));

    const results = await verifyAgainstRegistry(packages, {
      registry: 'http://localhost:4873',
      concurrency: 3,
    });

    expect(results.map(r => r.name)).toEqual(packages.map(p => p.name));
    expect(results.every(r => r.success)).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it('fails when downloaded tarball SHA-256 differs from expectedDigests', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    const actualBytes = Buffer.from('tampered tarball bytes');
    const wrongExpected = createHash('sha256').update('expected tarball bytes').digest('hex');
    mockReadFileSync.mockImplementation(p => {
      if (String(p).endsWith('.tgz')) return actualBytes as unknown as ReturnType<typeof fs.readFileSync>;
      return makePackageJson() as unknown as ReturnType<typeof fs.readFileSync>;
    });

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      {
        registry: 'http://localhost:4873',
        expectedDigests: { '@kb-labs/fixture@1.0.0': wrongExpected },
      },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues[0]).toContain('SHA-256 mismatch');
  });

  it('re-runs the static tarball checks after pulling the artifact back from the registry', async () => {
    mockIsVersionPublished.mockResolvedValue(true);
    mockReadFileSync.mockReturnValue(makePackageJson({ main: 'dist/missing.js' }) as unknown as ReturnType<typeof fs.readFileSync>);
    mockExistsSync.mockImplementation((p: unknown) => !String(p).includes('missing.js'));

    const results = await verifyAgainstRegistry(
      [{ name: '@kb-labs/fixture', version: '1.0.0', path: '/pkg' }],
      { registry: 'http://localhost:4873' },
    );

    expect(results[0]!.success).toBe(false);
    expect(results[0]!.issues.some(i => i.includes('does not exist in published package'))).toBe(true);
  });
});
