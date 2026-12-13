import { afterEach, describe, expect, it, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import type { MarketplaceBootstrapRequest, MarketplaceBootstrapResult } from '@kb-labs/marketplace-contracts';
import { runAdapterBootstrapCommand } from '../adapter-bootstrap.js';

const request: MarketplaceBootstrapRequest = {
  schema: 'kb.marketplace.bootstrap/v1',
  adapters: [{
    id: 'filesystem-storage',
    package: '@kb-labs/adapters-fs',
    version: '2.120.1',
    sha256: 'a'.repeat(64),
    integrity: 'sha256-' + Buffer.from('b'.repeat(32)).toString('base64'),
    source: { kind: 'npm', url: 'https://packages.example.test/npm' },
  }],
  sealedArtifacts: [{ package: '@kb-labs/platform-core', version: '2.120.1', sha256: 'c'.repeat(64) }],
  platformRuntimeArtifacts: [],
  platformRuntimeCacheRoot: '/install/.kb/v2/cache',
  pnpm: { node: '/runtime/node', script: '/runtime/pnpm.cjs', corepackHome: '/runtime/corepack', offline: false, cacheDir: '/runtime/cache', storeDir: '/runtime/store' },
  mutationLock: { path: '/install/.kb/v2/marketplace.lock.guard', token: 'fixture-mutation-token' },
};

describe('marketplace-app bootstrap-adapters command', () => {
  const outputs: PassThrough[] = [];

  afterEach(() => {
    for (const stream of outputs) { stream.destroy(); }
    outputs.length = 0;
  });

  function outputStream() {
    const stream = new PassThrough();
    outputs.push(stream);
    return stream;
  }

  it('executes the machine request without starting the Marketplace daemon and writes one success envelope', async () => {
    const result: MarketplaceBootstrapResult = {
      schema: 'kb.marketplace.bootstrap-result/v1',
      installed: [{
        id: 'filesystem-storage',
        kind: 'adapter',
        package: '@kb-labs/adapters-fs',
        version: '2.120.1',
        sha256: 'a'.repeat(64),
        integrity: request.adapters[0]?.integrity ?? '',
        source: { kind: 'npm', url: 'https://packages.example.test/npm' },
        signatureStatus: 'unsigned',
        enabled: true,
      }],
    };
    const service = { bootstrapAdapters: vi.fn().mockResolvedValue(result) };
    const createService = vi.fn().mockResolvedValue(service);
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'],
      cwd: '/platform-root',
      stdin: Readable.from([JSON.stringify(request)]),
      stdout,
      createService,
    });

    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode).toBe(0);
    expect(createService).toHaveBeenCalledWith('/platform-root');
    expect(service.bootstrapAdapters).toHaveBeenCalledWith(request);
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output)).toEqual({ ok: true, data: result });
  });

  it('returns a typed input error before creating a service when the request is malformed', async () => {
    const createService = vi.fn();
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters', '--json'],
      cwd: '/platform-root',
      stdin: Readable.from(['{"schema":"kb.marketplace.bootstrap/v1","adapters":[]}']),
      stdout,
      createService,
    });

    expect(exitCode).toBe(1);
    expect(createService).not.toHaveBeenCalled();
    const output = Buffer.concat(chunks).toString('utf8');
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(output)).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  it('rejects a non-machine invocation without starting the service', async () => {
    const createService = vi.fn();
    const stdout = outputStream();
    const chunks: Buffer[] = [];
    stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));

    const exitCode = await runAdapterBootstrapCommand({
      args: ['bootstrap-adapters'],
      cwd: '/platform-root',
      stdin: Readable.from([JSON.stringify(request)]),
      stdout,
      createService,
    });

    expect(exitCode).toBe(1);
    expect(createService).not.toHaveBeenCalled();
    expect(JSON.parse(Buffer.concat(chunks).toString('utf8'))).toMatchObject({ ok: false });
  });
});
