import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@kb-labs/core-platform';
import { createDurableStateDaemon } from '../server.js';

const activeServers: Array<{ stop(): Promise<void> }> = [];
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => server.stop()));
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function makeLogger(records: Array<{ message: string; meta?: Record<string, unknown> }>): ILogger {
  const logger: ILogger = {
    info: () => {},
    warn: (message, meta) => records.push({ message, meta }),
    error: () => {},
    fatal: () => {},
    debug: () => {},
    trace: () => {},
    flush: async () => {},
    child: () => logger,
  };
  return logger;
}

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-durability-'));
  temporaryRoots.push(root);
  return root;
}

async function start(port: number, platformDataRoot: string, logger?: ILogger): Promise<{ stop(): Promise<void> }> {
  const server = createDurableStateDaemon({ port, host: '127.0.0.1', logger }, platformDataRoot);
  await server.start();
  activeServers.push(server);
  return server;
}

async function setValue(port: number, key: string, value: unknown, ttl?: number): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/state/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ttl === undefined ? { value } : { value, ttl }),
  });
}

async function getValue(port: number, key: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/state/${encodeURIComponent(key)}`);
}

describe('StateDaemon durability', () => {
  // case: S-341.1, S-341.2
  it('serializes Linux daemon writers and recovers after the locked process is killed', async ({ skip }) => {
    if (process.platform !== 'linux') {skip();}
    const root = await makeRoot();
    const stateDirectory = path.join(root, 'state-broker');
    const flockPath = path.join(stateDirectory, 'journal.jsonl.flock');
    await mkdir(stateDirectory, { recursive: true });
    const firstPort = await getFreePort();
    const secondPort = await getFreePort();
    const first = startDaemonProcess(root, firstPort, 'first', flockPath);
    const children = [first];
    let second: StateDaemonChild | undefined;
    let direct: StateDaemonChild | undefined;

    try {
      await first.waitForLine('ready-first');
      expect((await setValue(firstPort, 'crash-recovery', { answer: 42 }, 60_000)).status).toBe(204);

      second = startDaemonProcess(root, secondPort, 'second', flockPath);
      children.push(second);
      await second.waitForLine('attempting-lock-second');
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      expect(second.seen.has('ready-second')).toBe(false);
      expect((await getValue(firstPort, 'crash-recovery')).status).toBe(200);
      await expect(getValue(secondPort, 'crash-recovery')).rejects.toThrow();

      direct = startDaemonProcess(root, await getFreePort(), 'direct');
      const [directCode] = await waitForChildExit(direct.child);
      await waitForChildStderr(direct.child);
      expect(directCode).not.toBe(0);
      expect(Buffer.concat(direct.stderr).toString('utf8')).toContain('exists but is not held by this process');

      first.child.kill('SIGKILL');
      await waitForChildExit(first.child);
      await second.waitForLine('ready-second');
      const restored = await getValue(secondPort, 'crash-recovery');
      expect(restored.status).toBe(200);
      await expect(restored.json()).resolves.toEqual({ answer: 42 });
      second.stdin.write('stop\n');
      await second.waitForLine('stopped-second');
      await expect(stat(flockPath)).resolves.toBeDefined();
    } finally {
      await Promise.all(children.map(({ child }) => stopChildIfRunning(child)));
      if (direct) {await stopChildIfRunning(direct.child);}
      for (const child of children) {child.lines.close();}
      direct?.lines.close();
    }
  });

  // case: S-341.3
  it('refuses a legacy PID lock marker without changing it', async ({ skip }) => {
    if (process.platform !== 'linux') {skip();}
    await expectLegacyMarkerToRemainUnchanged('journal.jsonl.lock');
  });

  // case: S-341.3
  it('refuses a stale reclaim gate without changing it', async ({ skip }) => {
    if (process.platform !== 'linux') {skip();}
    await expectLegacyMarkerToRemainUnchanged('journal.jsonl.lock.reclaim');
  });
});

async function expectLegacyMarkerToRemainUnchanged(legacyName: string): Promise<void> {
  const root = await makeRoot();
  const stateDirectory = path.join(root, 'state-broker');
  const flockPath = path.join(stateDirectory, 'journal.jsonl.flock');
  const legacyPath = path.join(stateDirectory, legacyName);
  const legacyMarker = JSON.stringify({ pid: 1, token: 'legacy-owner' });
  await mkdir(stateDirectory, { recursive: true });
  if (legacyName.endsWith('.reclaim')) {
    await mkdir(legacyPath);
  } else {
    await writeFile(legacyPath, legacyMarker, 'utf8');
  }

  const child = startDaemonProcess(root, await getFreePort(), 'legacy', flockPath);
  try {
    const [code] = await waitForChildExit(child.child);
    await waitForChildStderr(child.child);
    expect(code).not.toBe(0);
    expect(Buffer.concat(child.stderr).toString('utf8')).toContain('legacy PID lock marker');
    expect(Buffer.concat(child.stderr).toString('utf8')).toContain(legacyName);
    if (legacyName.endsWith('.reclaim')) {
      await expect(readdir(legacyPath)).resolves.toEqual([]);
    } else {
      await expect(readFile(legacyPath, 'utf8')).resolves.toBe(legacyMarker);
    }
  } finally {
    await stopChildIfRunning(child.child);
    child.lines.close();
  }
}

describe('StateDaemon durability', () => {
  // case: S-280.8
  it('releases the durable broker after listener startup fails', async () => {
    const root = await makeRoot();
    const blocker = createServer();
    await new Promise<void>((resolve) => { blocker.listen(0, '127.0.0.1', resolve); });
    const address = blocker.address();
    if (!address || typeof address === 'string') {throw new Error('listener blocker has no TCP port');}
    const failed = createDurableStateDaemon({ port: address.port, host: '127.0.0.1' }, root);

    await expect(failed.start()).rejects.toThrow();
    await new Promise<void>((resolve, reject) => { blocker.close((error) => error ? reject(error) : resolve()); });

    await start(address.port, root);
    const ready = await fetch(`http://127.0.0.1:${address.port}/ready`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ ready: true, status: 'ready' });
  });

  it('restores a successfully written value after daemon restart', async () => {
    const root = await makeRoot();
    const port = 9878;
    await start(port, root);
    const written = await setValue(port, 'round-trip', { answer: 42 }, 60_000);
    expect(written.status).toBe(204);
    await activeServers.pop()?.stop();

    await start(port, root);
    const response = await getValue(port, 'round-trip');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ answer: 42 });
  });

  it('uses persisted wall-clock expiry after host restart and retains the omitted-TTL default', async () => {
    const root = await makeRoot();
    const port = 9879;
    await start(port, root);
    expect((await setValue(port, 'unexpired', 'kept', 60_000)).status).toBe(204);
    expect((await setValue(port, 'expired', 'gone', 25)).status).toBe(204);
    expect((await setValue(port, 'default-ttl', 'default')).status).toBe(204);
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    await activeServers.pop()?.stop();

    await start(port, root);
    expect((await getValue(port, 'unexpired')).status).toBe(200);
    expect((await getValue(port, 'expired')).status).toBe(404);
    expect((await getValue(port, 'default-ttl')).status).toBe(200);
  });

  it('keeps only the prefix before a malformed complete record and reports the catalogue code', async () => {
    const root = await makeRoot();
    const port = 9880;
    const records: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    await start(port, root, makeLogger(records));
    expect((await setValue(port, 'verified-prefix', 'kept', 60_000)).status).toBe(204);
    expect((await setValue(port, 'after-corruption', 'not recovered', 60_000)).status).toBe(204);
    await activeServers.pop()?.stop();

    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    const validRecords = await readFile(journal, 'utf8');
    const lines = validRecords.trimEnd().split('\n');
    await writeFile(journal, `${lines[0]}\n{"version":1,"operation":\n${lines[1]}\n`, 'utf8');
    const server = await start(port, root, makeLogger(records));
    const ready = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ ready: true, status: 'ready' });
    expect((await getValue(port, 'verified-prefix')).status).toBe(200);
    expect((await getValue(port, 'after-corruption')).status).toBe(404);
    expect((await readFile(journal, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
    expect(records.some((record) => record.meta?.code === 'KB_STATE_BROKER_PERSISTENCE_CORRUPT')).toBe(true);
    expect(server).toBeDefined();
  });

  // case: S-280.9
  it('stops at the verified byte prefix before invalid UTF-8 and reports it through the daemon', async () => {
    const root = await makeRoot();
    const port = 9885;
    const records: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    await start(port, root);
    expect((await setValue(port, 'verified-prefix', 'kept', 60_000)).status).toBe(204);
    expect((await setValue(port, 'after-corruption', 'not recovered', 60_000)).status).toBe(204);
    await activeServers.pop()?.stop();

    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    const original = await readFile(journal);
    const verifiedPrefixLength = original.indexOf(0x0a) + 1;
    const corrupted = Buffer.from(original);
    const corruptValueOffset = corrupted.indexOf(Buffer.from('not recovered'), verifiedPrefixLength);
    expect(corruptValueOffset).toBeGreaterThan(verifiedPrefixLength);
    corrupted[corruptValueOffset + 4] = 0xff;
    await writeFile(journal, corrupted);

    await start(port, root, makeLogger(records));
    const ready = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ ready: true, status: 'ready' });
    expect((await getValue(port, 'verified-prefix')).status).toBe(200);
    expect((await getValue(port, 'after-corruption')).status).toBe(404);
    expect(await readFile(journal)).toEqual(original.subarray(0, verifiedPrefixLength));
    expect(records.some((record) => record.meta?.code === 'KB_STATE_BROKER_PERSISTENCE_CORRUPT')).toBe(true);
  });

  // case: S-280.7
  it('keeps only the verified prefix before a partial crash tail and reports it through the daemon', async () => {
    const root = await makeRoot();
    const port = 9882;
    const records: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    await start(port, root);
    expect((await setValue(port, 'verified-prefix', 'kept', 60_000)).status).toBe(204);
    await activeServers.pop()?.stop();

    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    const verified = await readFile(journal, 'utf8');
    const partialTail = '{"version":1,"operation":"set","key":"partial"';
    const trailingBytes = '\n{"version":1,"operation":"set","key":"trailing","value":"discard","expiresAt":9999999999999}\n';
    await writeFile(journal, `${verified}${partialTail}${trailingBytes}`, 'utf8');
    await start(port, root, makeLogger(records));

    const ready = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toMatchObject({ ready: true, status: 'ready' });
    expect((await getValue(port, 'verified-prefix')).status).toBe(200);
    expect((await getValue(port, 'partial')).status).toBe(404);
    expect((await getValue(port, 'trailing')).status).toBe(404);
    expect(await readFile(journal, 'utf8')).toBe(verified);
    expect(records.some((record) => record.meta?.code === 'KB_STATE_BROKER_PERSISTENCE_CORRUPT')).toBe(true);
  });

  // case: S-280.13
  it('returns 404 after restarting when a long-TTL value was overwritten by a short-TTL value that expired', async () => {
    const root = await makeRoot();
    const port = await getFreePort();
    await start(port, root);
    expect((await setValue(port, 'overwrite-http', 'A', 60_000)).status).toBe(204);
    expect((await setValue(port, 'overwrite-http', 'B', 25)).status).toBe(204);
    await new Promise((resolve) => { setTimeout(resolve, 45); });
    await activeServers.pop()?.stop();

    await start(port, root);
    expect((await getValue(port, 'overwrite-http')).status).toBe(404);
  });

  // case: S-280.14
  it('deletes expired sorted-set ranges through DELETE /state/:key/range in one journal record', async () => {
    const root = await makeRoot();
    const port = await getFreePort();
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    await start(port, root);

    const key = 'kb:eventbus:range-test';
    const encoded = encodeURIComponent(key);
    for (let i = 1; i <= 250; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/state/${encoded}/zset`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: i, member: `old-${i}` }),
      });
      expect(res.status).toBe(204);
    }
    for (let i = 1_001; i <= 1_050; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/state/${encoded}/zset`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score: i, member: `new-${i}` }),
      });
      expect(res.status).toBe(204);
    }

    const linesBefore = (await readFile(journal, 'utf8')).trimEnd().split('\n').length;
    const delRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=0&max=500`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    await expect(delRes.json()).resolves.toEqual({ removed: 250 });
    const linesAfterFirst = (await readFile(journal, 'utf8')).trimEnd().split('\n').length;
    expect(linesAfterFirst - linesBefore).toBe(1);

    const noopRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=0&max=500`, {
      method: 'DELETE',
    });
    expect(noopRes.status).toBe(200);
    await expect(noopRes.json()).resolves.toEqual({ removed: 0 });
    expect((await readFile(journal, 'utf8')).trimEnd().split('\n').length).toBe(linesAfterFirst);

    // Reject blank, whitespace, array, and non-numeric bounds without mutating state or journal.
    const invalidQueries = [
      'min=&max=500',
      'min=%20&max=500',
      'min=0&max=',
      'min=abc&max=500',
      'min=0&min=1&max=500',
    ];
    for (const qs of invalidQueries) {
      const badRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?${qs}`, {
        method: 'DELETE',
      });
      expect(badRes.status).toBe(400);
      await expect(badRes.json()).resolves.toMatchObject({
        ok: false,
        error: { code: 'KB_RUNTIME_INPUT_INVALID' },
      });
    }
    expect((await readFile(journal, 'utf8')).trimEnd().split('\n').length).toBe(linesAfterFirst);

    // Also add a live member at score 0 and verify blank min does NOT coerce to 0 and delete it.
    const zeroRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/zset`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ score: 0, member: 'keep-zero' }),
    });
    expect(zeroRes.status).toBe(204);
    const blankMinRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=&max=10`, {
      method: 'DELETE',
    });
    expect(blankMinRes.status).toBe(400);
    await expect(blankMinRes.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    const zeroCheck = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=0&max=0`);
    await expect(zeroCheck.json()).resolves.toEqual(['keep-zero']);
    expect((await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=0&max=0`, { method: 'DELETE' })).status).toBe(200);

    await activeServers.pop()?.stop();
    await start(port, root);
    const survivorsRes = await fetch(`http://127.0.0.1:${port}/state/${encoded}/range?min=0&max=2000`);
    expect(survivorsRes.status).toBe(200);
    const survivors = (await survivorsRes.json()) as string[];
    expect(survivors).toHaveLength(50);
    expect(survivors[0]).toBe('new-1001');
  });

  // case: S-280.6
  it('closes admission and drains before a second daemon acquires the journal lock', async () => {
    const root = await makeRoot();
    const firstPort = 9883;
    const secondPort = 9884;
    const first = await start(firstPort, root);
    try {
      expect((await setValue(firstPort, 'before-shutdown', 'durable', 60_000)).status).toBe(204);
      const stopping = first.stop();
      const lateMutation = setValue(firstPort, 'late', 'must-not-slip-past-lock-release', 60_000)
        .then((response) => response.status)
        .catch(() => null);
      const secondStarting = start(secondPort, root);
      await stopping;
      const lateStatus = await lateMutation;
      expect(lateStatus).not.toBe(204);
      await secondStarting;
      expect((await fetch(`http://127.0.0.1:${secondPort}/ready`)).status).toBe(200);
      expect((await getValue(secondPort, 'before-shutdown')).status).toBe(200);
      expect((await getValue(secondPort, 'late')).status).toBe(404);
    } finally {
      await Promise.all(activeServers.splice(0).map((server) => server.stop()));
    }
  });

  it('creates journal files only below the supplied platform data root', async () => {
    const root = await makeRoot();
    const port = 9881;
    await start(port, root);
    expect((await setValue(port, 'root-check', 'inside', 60_000)).status).toBe(204);
    const files = await readdir(root, { recursive: true });
    expect(files).toContain(path.join('state-broker', 'journal.jsonl'));
    expect(files.every((file) => !path.isAbsolute(file))).toBe(true);
  });

  // case: S-280.15
  it('persists ttl: null entries past the 5-minute default and restart while preserving omitted-TTL default and v1 journal records', async () => {
    const root = await makeRoot();
    const port = await getFreePort();
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    try {
      const first = await start(port, root);
      const putNull = await fetch(`http://127.0.0.1:${port}/state/no-ttl-put`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: { ok: true }, ttl: null }),
      });
      expect(putNull.status).toBe(204);

      const nxNull = await fetch(`http://127.0.0.1:${port}/state/no-ttl-nx/if-absent`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: { nx: true }, ttl: null }),
      });
      expect(nxNull.status).toBe(204);

      const postNull = await fetch(`http://127.0.0.1:${port}/state/store`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'no-ttl-post', value: 'kept', ttl: null }),
      });
      expect(postNull.status).toBe(204);

      const postNxNull = await fetch(`http://127.0.0.1:${port}/state/put-if-absent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'no-ttl-post-nx', value: 'kept-nx', ttl: null }),
      });
      expect(postNxNull.status).toBe(204);

      const rawDefault = await setValue(port, 'raw-default', 'five-min');
      expect(rawDefault.status).toBe(204);

      for (const invalidTtl of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, '60000']) {
        const badRes = await fetch(`http://127.0.0.1:${port}/state/bad-ttl`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: 'nope', ttl: invalidTtl }),
        });
        expect(badRes.status, `expected 400 for ttl=${String(invalidTtl)}`).toBe(400);
      }

      const journalText = await readFile(path.join(root, 'state-broker', 'journal.jsonl'), 'utf8');
      const records = journalText.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records.length).toBeGreaterThanOrEqual(5);
      for (const record of records) {
        expect(record.version).toBe(1);
        expect(typeof record.expiresAt).toBe('number');
        expect(Number.isFinite(record.expiresAt)).toBe(true);
        expect(Number.isInteger(record.expiresAt)).toBe(true);
      }

      // Advance wall clock past the 5-minute default window (6 minutes).
      nowSpy.mockReturnValue(baseNow + 360_000);
      expect((await getValue(port, 'no-ttl-put')).status).toBe(200);
      expect((await getValue(port, 'no-ttl-nx')).status).toBe(200);
      expect((await getValue(port, 'no-ttl-post')).status).toBe(200);
      expect((await getValue(port, 'no-ttl-post-nx')).status).toBe(200);
      expect((await getValue(port, 'raw-default')).status).toBe(404);

      await first.stop();
      activeServers.splice(activeServers.indexOf(first), 1);

      const restartPort = await getFreePort();
      await start(restartPort, root);
      const putRes = await getValue(restartPort, 'no-ttl-put');
      expect(putRes.status).toBe(200);
      await expect(putRes.json()).resolves.toEqual({ ok: true });
      const nxRes = await getValue(restartPort, 'no-ttl-nx');
      expect(nxRes.status).toBe(200);
      await expect(nxRes.json()).resolves.toEqual({ nx: true });
      expect((await getValue(restartPort, 'no-ttl-post')).status).toBe(200);
      expect((await getValue(restartPort, 'no-ttl-post-nx')).status).toBe(200);
      expect((await getValue(restartPort, 'raw-default')).status).toBe(404);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // case: S-280.15
  it('returns HTTP 503 on GET /ready and non-ok /health when a journal write failure is latched', async () => {
    const root = await makeRoot();
    const stateDirectory = path.join(root, 'state-broker');
    const port = await getFreePort();
    await start(port, root);

    expect((await fetch(`http://127.0.0.1:${port}/ready`)).status).toBe(200);
    await rm(stateDirectory, { recursive: true, force: true });

    const failedWrite = await setValue(port, 'trigger-failure', 'boom', 60_000);
    expect(failedWrite.status).toBeGreaterThanOrEqual(500);

    await mkdir(stateDirectory, { recursive: true });
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    const health = await healthRes.json() as { status: string };
    expect(health.status).not.toBe('ok');

    const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
    expect(readyRes.status).toBe(503);
    const readyBody = await readyRes.json() as { ready: boolean; status: string };
    expect(readyBody.ready).toBe(false);
    expect(readyBody.status).toBe('degraded');
  });
});

type StateDaemonChild = {
  child: ChildProcess;
  stdin: NodeJS.WritableStream;
  lines: ReturnType<typeof createInterface>;
  seen: Set<string>;
  stderr: Buffer[];
  waitForLine(line: string): Promise<void>;
};

function startDaemonProcess(
  root: string,
  port: number,
  role: string,
  flockPath?: string,
): StateDaemonChild {
  const moduleUrl = new URL('../bootstrap.ts', import.meta.url).href;
  const vitestPath = createRequire(import.meta.url).resolve('vitest');
  const vitePath = createRequire(vitestPath).resolve('vite');
  const tsxLoader = createRequire(vitePath).resolve('tsx/esm');
  const childCode = `
    import { setup } from ${JSON.stringify(moduleUrl)};
    const stop = await setup({
      port: Number(process.env.STATE_PORT),
      host: '127.0.0.1',
      platformRoot: '/ignored-by-explicit-data-root',
    }, undefined);
    process.stdout.write('ready-' + process.env.STATE_ROLE + '\\n');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    await stop();
    process.stdout.write('stopped-' + process.env.STATE_ROLE + '\\n');
  `;
  const options: SpawnOptions = {
    env: {
      ...process.env,
      KB_STATE_DAEMON_DATA_ROOT: root,
      STATE_PORT: String(port),
      STATE_ROLE: role,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  };
  const child = flockPath
    ? spawn('/bin/sh', [
      '-c', 'printf "attempting-lock-%s\\n" "$STATE_ROLE"; exec flock --no-fork --exclusive "$1" "$2" --import "$3" --input-type=module -e "$4"',
      'sh', flockPath, process.execPath, tsxLoader, childCode,
    ], options)
    : spawn(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', childCode], options);
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || !stderr) {throw new Error('state daemon worker has no piped stdio');}

  const lines = createInterface({ input: stdout });
  const seen = new Set<string>();
  const waiters = new Map<string, Array<{ resolve(): void; reject(error: Error): void }>>();
  const stderrChunks: Buffer[] = [];
  stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
  lines.on('line', (value) => {
    seen.add(value);
    for (const waiter of waiters.get(value) ?? []) {waiter.resolve();}
    waiters.delete(value);
  });
  child.once('close', (code, signal) => {
    if (code === 0) {return;}
    const failure = new Error(`state daemon worker exited (${code ?? signal}): ${Buffer.concat(stderrChunks).toString('utf8')}`);
    for (const waiting of waiters.values()) {for (const waiter of waiting) {waiter.reject(failure);}}
    waiters.clear();
  });

  return {
    child,
    stdin,
    lines,
    seen,
    stderr: stderrChunks,
    waitForLine: (line) => waitForChildLine(child, seen, waiters, line),
  };
}

async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {throw new Error('temporary listener has no TCP port');}
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return address.port;
}

function waitForChildLine(
  child: ChildProcess,
  seen: Set<string>,
  waiters: Map<string, Array<{ resolve(): void; reject(error: Error): void }>>,
  line: string,
): Promise<void> {
  if (seen.has(line)) {return Promise.resolve();}
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`timed out waiting for StateDaemon worker signal: ${line}`)), 10_000);
    const waiting = waiters.get(line) ?? [];
    waiting.push({
      resolve: () => { clearTimeout(timeout); resolve(); },
      reject: (error) => { clearTimeout(timeout); reject(error); },
    });
    waiters.set(line, waiting);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
  });
}

function waitForChildExit(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve([child.exitCode, child.signalCode]);
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('timed out waiting for StateDaemon worker to exit')), 5_000);
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolve([code, signal]);
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function waitForChildStderr(child: ChildProcess): Promise<void> {
  if (child.stderr?.readableEnded) {return;}
  if (child.stderr) {await once(child.stderr, 'end');}
}

async function stopChildIfRunning(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {return;}
  child.kill();
  await waitForChildExit(child);
}
