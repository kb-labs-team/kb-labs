import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { captureOfflineDependencies } from '../../../e2e/journey/capture-offline-dependencies.mjs';
import { publishWithNpm, retryRegistryDigest } from '../../../tools/kb-create/scripts/deliver-marketplace-candidate.mjs';

test('captureOfflineDependencies reports MiB on insufficient disk, retries 429/5xx/network, and deduplicates packuments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-capture-hardening-'));
  try {
    const bytes1 = Buffer.from('archive-one');
    const bytes2 = Buffer.from('archive-two');
    const int1 = 'sha512-' + createHash('sha512').update(bytes1).digest('base64');
    const int2 = 'sha512-' + createHash('sha512').update(bytes2).digest('base64');
    const lock = join(dir, 'lock.yaml');
    await writeFile(lock, JSON.stringify({
      lockfileVersion: '9.0',
      packages: {
        'dup-pkg@1.0.0': { resolution: { integrity: int1 } },
        'dup-pkg@2.0.0': { resolution: { integrity: int2 } },
      },
    }));

    await assert.rejects(
      captureOfflineDependencies(lock, join(dir, 'no-space'), async () => { throw new Error('unused'); },
        { reserveBytes: 1024 ** 5, maxTotalBytes: 1024 ** 5 }),
      /Insufficient free space for capture quota \(available: [\d.]+ MiB, required: [\d.]+ MiB\)/,
    );

    let packumentCalls = 0;
    let tgz1Calls = 0;
    const response = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      body: body === undefined ? null : Readable.from([Buffer.from(body)]),
    });
    const fetcher = async url => {
      const href = String(url);
      if (href.endsWith('/dup-pkg')) {
        packumentCalls += 1;
        if (packumentCalls === 1) return response(429, 'rate limit');
        return response(200, JSON.stringify({
          time: { '1.0.0': '2026-01-01T00:00:00Z', '2.0.0': '2026-01-02T00:00:00Z' },
          versions: {
            '1.0.0': { name: 'dup-pkg', version: '1.0.0', dist: { integrity: int1, tarball: 'https://registry.npmjs.org/dup-pkg/-/1.0.0.tgz' } },
            '2.0.0': { name: 'dup-pkg', version: '2.0.0', dist: { integrity: int2, tarball: 'https://registry.npmjs.org/dup-pkg/-/2.0.0.tgz' } },
          },
        }));
      }
      if (href.endsWith('/1.0.0.tgz')) {
        tgz1Calls += 1;
        if (tgz1Calls === 1) throw new TypeError('network reset');
        return response(200, bytes1);
      }
      return response(200, bytes2);
    };

    const result = await captureOfflineDependencies(lock, join(dir, 'ok'), fetcher, {
      reserveBytes: 0,
      maxTotalBytes: 1024 * 1024,
      retryBaseDelayMs: 0,
    });
    assert.equal(result.packages, 2);
    assert.equal(packumentCalls, 2); // 1 failed 429 + 1 shared packument fetch for both versions
    assert.equal(tgz1Calls, 2);

    // Never retry 404
    let notFoundCalls = 0;
    await assert.rejects(
      captureOfflineDependencies(lock, join(dir, '404'), async () => {
        notFoundCalls += 1;
        return response(404, 'missing');
      }, { reserveBytes: 0, maxTotalBytes: 1024 * 1024, retryBaseDelayMs: 0 }),
      /HTTP 404/,
    );
    assert.equal(notFoundCalls, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('retryRegistryDigest sets timeout signal and retries transient 5xx/429/network errors only', async () => {
  const registry = new URL('https://npm.kblabs.ru');
  const bytes = Buffer.from('tarball-bytes');
  const signals = [];
  let calls = 0;
  const result = await retryRegistryDigest({
    registry,
    packageName: '@kb-labs/pkg',
    version: '1.0.0',
    retryDelayMs: 0,
    maxAttempts: 4,
    fetchImpl: async (url, init) => {
      signals.push(init?.signal);
      calls += 1;
      if (calls === 1) return { ok: false, status: 502 };
      if (calls === 2) return { ok: false, status: 429 };
      if (calls === 3) throw new TypeError('socket closed');
      if (String(url).endsWith('.tgz')) {
        return { ok: true, status: 200, arrayBuffer: async () => bytes };
      }
      return { ok: true, status: 200, json: async () => ({ dist: { tarball: 'https://npm.kblabs.ru/@kb-labs/pkg/-/pkg-1.0.0.tgz' } }) };
    },
  });
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(signals.every(signal => signal instanceof AbortSignal));

  let forbiddenCalls = 0;
  await assert.rejects(() => retryRegistryDigest({
    registry,
    packageName: '@kb-labs/pkg',
    version: '1.0.0',
    retryDelayMs: 0,
    maxAttempts: 4,
    fetchImpl: async () => {
      forbiddenCalls += 1;
      return { ok: false, status: 403 };
    },
  }), /HTTP 403/);
  assert.equal(forbiddenCalls, 1);
});

test('publishWithNpm sets 120s timeout and retries only transient npm publish failures', async () => {
  const calls = [];
  await publishWithNpm({
    tarballPath: '/tmp/a.tgz',
    packageName: '@kb-labs/a',
    version: '1.0.0',
    registry: 'https://npm.kblabs.ru/',
    tag: 'candidate-1',
    retryDelayMs: 0,
    spawnImpl: (_cmd, _args, opts) => {
      calls.push(opts?.timeout);
      if (calls.length === 1) return { status: 1, stderr: 'npm error code E503\n503 Service Unavailable' };
      return { status: 0, stderr: '' };
    },
  });
  assert.deepEqual(calls, [120_000, 120_000]);

  let conflictCalls = 0;
  await assert.rejects(() => publishWithNpm({
    tarballPath: '/tmp/a.tgz',
    packageName: '@kb-labs/a',
    version: '1.0.0',
    registry: 'https://npm.kblabs.ru/',
    tag: 'candidate-1',
    retryDelayMs: 0,
    spawnImpl: () => {
      conflictCalls += 1;
      return { status: 1, stderr: 'npm error code E409\n409 Conflict' };
    },
  }), /npm publish failed for @kb-labs\/a@1\.0\.0 \(exit 1\)/);
  assert.equal(conflictCalls, 1);
});
