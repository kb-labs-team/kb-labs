import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppendOnlyJournalStateBroker } from '../backends/append-only-journal.js';

describe('StateBroker durability', () => {
  it('applies concurrent sorted-set mutations atomically before and after replay', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-zset-atomic-'));
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await Promise.all([
        first.zadd('queue', 1, 'first'),
        first.zadd('queue', 2, 'second'),
        first.zadd('queue', 3, 'third'),
      ]);
      expect(await first.zrangebyscore('queue', 0, 10)).toEqual(['first', 'second', 'third']);
      await Promise.all([
        first.zrem('queue', 'second'),
        first.zadd('queue', 4, 'fourth'),
      ]);
      expect(await first.zrangebyscore('queue', 0, 10)).toEqual(['first', 'third', 'fourth']);
      await first.stop();

      const replayed = await AppendOnlyJournalStateBroker.open(root);
      expect(await replayed.zrangebyscore('queue', 0, 10)).toEqual(['first', 'third', 'fourth']);
      await Promise.all([
        replayed.zadd('queue', 5, 'fifth'),
        replayed.zrem('queue', 'third'),
      ]);
      expect(await replayed.zrangebyscore('queue', 0, 10)).toEqual(['first', 'fourth', 'fifth']);
      await replayed.stop();

      const replayedAgain = await AppendOnlyJournalStateBroker.open(root);
      expect(await replayedAgain.zrangebyscore('queue', 0, 10)).toEqual(['first', 'fourth', 'fifth']);
      await replayedAgain.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the journal queue usable after a sorted-set preparation error', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-queue-recovery-'));
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      await broker.set('malformed-zset', 'not a sorted set', 60_000);
      await expect(broker.zadd('malformed-zset', 1, 'member')).rejects.toThrow();
      await expect(broker.set('after-error', 'persisted', 60_000)).resolves.toBeUndefined();
      await broker.stop();

      const replayed = await AppendOnlyJournalStateBroker.open(root);
      await expect(replayed.get('after-error')).resolves.toBe('persisted');
      await replayed.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('propagates journal I/O failure, degrades health, and rejects later writes without losing the original error', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-io-failure-'));
    const stateDirectory = path.join(root, 'state-broker');
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      expect((await broker.getHealth()).status).toBe('ok');
      await rm(stateDirectory, { recursive: true, force: true });
      let appendFailure: unknown;
      try {
        await broker.set('first', 'value', 60_000);
      } catch (error) {
        appendFailure = error;
      }
      expect(appendFailure).toBeInstanceOf(Error);

      await mkdir(stateDirectory, { recursive: true });
      await expect(broker.set('second', 'value', 60_000)).rejects.toBe(appendFailure);
      // case: S-280.15
      const health = await broker.getHealth();
      expect(health.status).not.toBe('ok');
      expect(health.status).toBe('error');
      await broker.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores a resolved value after the broker is recreated', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-roundtrip-'));
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await first.set('round-trip', { answer: 42 }, 60_000);
      await first.stop();

      const restarted = await AppendOnlyJournalStateBroker.open(root);
      await expect(restarted.get('round-trip')).resolves.toEqual({ answer: 42 });
      await restarted.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replays absolute expiry using wall-clock time and keeps the current omitted-TTL default', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-ttl-'));
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await first.set('unexpired', 'kept', 60_000);
      await first.set('expired', 'gone', 20);
      await first.set('default-ttl', 'default');
      await new Promise((resolve) => { setTimeout(resolve, 35); });
      await first.stop();

      const restarted = await AppendOnlyJournalStateBroker.open(root);
      await expect(restarted.get('unexpired')).resolves.toBe('kept');
      await expect(restarted.get('expired')).resolves.toBeNull();
      await expect(restarted.get('default-ttl')).resolves.toBe('default');
      await restarted.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps only the verified journal prefix before a malformed complete record', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-corrupt-'));
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await first.set('prefix', 'kept', 60_000);
      await first.set('later', 'not recovered', 60_000);
      await first.stop();

      const records = (await readFile(journal, 'utf8')).trimEnd().split('\n');
      await writeFile(journal, `${records[0]}\n{"version":1,"operation":\n${records[1]}\n`, 'utf8');
      const restarted = await AppendOnlyJournalStateBroker.open(root);
      expect(restarted.journalWasCorrupt).toBe(true);
      expect(restarted.journalCorruptionKind).toBe('CORRUPT_RECORD');
      await expect(restarted.get('prefix')).resolves.toBe('kept');
      await expect(restarted.get('later')).resolves.toBeNull();
      expect((await readFile(journal, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
      await restarted.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-280.11
  it('refuses unsupported future journal record versions without truncating the file and releases the writer lock', async () => {
    for (const futureVersion of [2, '2'] as const) {
      const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-future-version-'));
      const journal = path.join(root, 'state-broker', 'journal.jsonl');
      const lockPath = `${journal}.lock`;
      try {
        const first = await AppendOnlyJournalStateBroker.open(root);
        await first.set('prefix', 'kept', 60_000);
        await first.stop();

        const existing = await readFile(journal, 'utf8');
        const futureRecord = JSON.stringify({
          version: futureVersion,
          operation: 'set',
          key: 'future',
          value: { ok: true },
          expiresAt: 9999999999999,
        });
        await writeFile(journal, `${existing}${futureRecord}\n`, 'utf8');
        const beforeBytes = await readFile(journal);

        await expect(AppendOnlyJournalStateBroker.open(root)).rejects.toMatchObject({
          name: 'UnsupportedJournalFormatError',
          code: 'UNSUPPORTED_FORMAT',
          observedVersion: futureVersion,
        });

        const afterBytes = await readFile(journal);
        expect(Buffer.compare(afterBytes, beforeBytes)).toBe(0);
        await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  // case: S-280.7
  it('classifies an incomplete final record as TORN_TAIL and truncates to the verified prefix', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-torn-tail-'));
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await first.set('prefix', 'kept', 60_000);
      await first.stop();

      const existing = await readFile(journal, 'utf8');
      await writeFile(journal, `${existing}{"version":1,"operation":"set","key":"partial"`, 'utf8');
      const restarted = await AppendOnlyJournalStateBroker.open(root);
      expect(restarted.journalWasCorrupt).toBe(true);
      expect(restarted.journalCorruptionKind).toBe('TORN_TAIL');
      await expect(restarted.get('prefix')).resolves.toBe('kept');
      await expect(restarted.get('partial')).resolves.toBeNull();
      expect((await readFile(journal, 'utf8')).trimEnd().split('\n')).toHaveLength(1);
      await restarted.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes its journal beneath the supplied platform data root', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-root-'));
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      await broker.set('root', 'inside', 60_000);
      await broker.stop();
      expect(await readdir(path.join(root, 'state-broker'))).toContain('journal.jsonl');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('syncs the journal directory before acknowledging its first append', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-directory-sync-'));
    const probe = await open(root, 'r');
    const prototype = Object.getPrototypeOf(probe) as { sync: (...args: never[]) => Promise<void>; stat: () => Promise<{ isDirectory(): boolean }> };
    const originalSync = prototype.sync;
    let directorySyncs = 0;
    prototype.sync = async function (this: typeof probe, ...args: never[]) {
      if ((await this.stat()).isDirectory()) {directorySyncs++;}
      return originalSync.apply(this, args);
    };
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      directorySyncs = 0;
      await broker.set('first', 'durable', 60_000);
      expect(directorySyncs).toBeGreaterThan(0);
      await broker.stop();
    } finally {
      prototype.sync = originalSync;
      await probe.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('compacts mutation history to the current snapshot', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-compaction-'));
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      for (let value = 0; value < 1_000; value++) {
        await broker.set('current', value, 60_000);
      }
      await broker.stop();
      const records = (await readFile(journal, 'utf8')).trimEnd().split('\n');
      expect(records).toHaveLength(1);
      expect(JSON.parse(records[0]!).value).toBe(999);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes overlapping writers across processes through replay and compaction', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-process-lock-'));
    const moduleUrl = new URL('../backends/append-only-journal.ts', import.meta.url).href;
    const vitestPath = createRequire(import.meta.url).resolve('vitest');
    const vitePath = createRequire(vitestPath).resolve('vite');
    const tsxLoader = createRequire(vitePath).resolve('tsx/esm');
    const childCode = `
      import { AppendOnlyJournalStateBroker } from ${JSON.stringify(moduleUrl)};
      if (process.env.JOURNAL_BARRIER === '1') {
        process.stdout.write('ready-to-open\\n');
        await new Promise((resolve) => process.stdin.once('data', resolve));
      }
      process.stdout.write('attempting-open\\n');
      const broker = await AppendOnlyJournalStateBroker.open(process.env.JOURNAL_ROOT);
      if (process.env.JOURNAL_ROLE === 'orphan') {
        process.stdout.write('locked-orphan\\n');
        await new Promise((resolve) => process.stdin.once('data', resolve));
      } else {
        const role = process.env.JOURNAL_ROLE;
        process.stdout.write('locked-' + role + '\\n');
        await broker.set('writer-' + role, 'acknowledged', 60000);
        if (role === 'first' || role === 'reclaimer-0') {
          for (let value = 0; value < 1000; value++) await broker.set('compact-me', value, 60000);
        }
        if (role === 'first') {
          await new Promise((resolve) => process.stdin.once('data', resolve));
        }
      }
      await broker.stop();
      process.stdout.write('stopped\\n');
    `;
    const children: Array<{ child: ChildProcess; lines?: ReturnType<typeof createInterface> }> = [];
    const startChild = (role: string, barrier = false) => {
      const child = spawn(process.execPath, [
        '--import', tsxLoader, '--input-type=module', '-e', childCode,
      ], {
        env: { ...process.env, JOURNAL_ROOT: root, JOURNAL_ROLE: role, JOURNAL_BARRIER: barrier ? '1' : '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const tracked: { child: ChildProcess; lines?: ReturnType<typeof createInterface> } = { child };
      children.push(tracked);
      const stdout = child.stdout;
      const stdin = child.stdin;
      const stderr = child.stderr;
      if (!stdout || !stdin || !stderr) {throw new Error('journal lock worker has no piped stdio');}
      const lines = createInterface({ input: stdout });
      tracked.lines = lines;
      const seen = new Set<string>();
      const waiters = new Map<string, Array<{ resolve(): void; reject(error: Error): void }>>();
      const stderrChunks: Buffer[] = [];
      stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      lines.on('line', (value) => {
        seen.add(value);
        for (const waiter of waiters.get(value) ?? []) {waiter.resolve();}
        waiters.delete(value);
      });
      child.on('exit', (code, signal) => {
        if (code === 0) {return;}
        const failure = new Error(`journal worker exited (${code ?? signal}): ${Buffer.concat(stderrChunks).toString('utf8')}`);
        for (const waiting of waiters.values()) {
          for (const waiter of waiting) {waiter.reject(failure);}
        }
        waiters.clear();
      });
      const waitForLine = (line: string) => {
        if (seen.has(line)) {return Promise.resolve();}
        return new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error(`timed out waiting for journal worker signal: ${line}`)), 10_000);
          const waiting = waiters.get(line) ?? [];
          waiting.push({
            resolve: () => { clearTimeout(timeout); resolve(); },
            reject: (error) => { clearTimeout(timeout); reject(error); },
          });
          waiters.set(line, waiting);
          child.once('error', (error) => { clearTimeout(timeout); reject(error); });
        });
      };
      return { child, stdin, lines, seen, waitForLine };
    };

    let second: ReturnType<typeof startChild> | undefined;
    try {
      const first = startChild('first');
      await first.waitForLine('locked-first');
      second = startChild('second');
      await second.waitForLine('attempting-open');
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      expect(second.seen.has('locked-second')).toBe(false);

      first.stdin.write('release\n');
      await first.waitForLine('stopped');
      await second.waitForLine('locked-second');
      await second.waitForLine('stopped');

      const restarted = await AppendOnlyJournalStateBroker.open(root);
      await expect(restarted.get('writer-first')).resolves.toBe('acknowledged');
      await expect(restarted.get('writer-second')).resolves.toBe('acknowledged');
      await expect(restarted.get('compact-me')).resolves.toBe(999);
      await restarted.stop();

      const orphan = startChild('orphan');
      await orphan.waitForLine('locked-orphan');
      orphan.child.kill('SIGKILL');
      await once(orphan.child, 'exit');
      const reclaimers = Array.from({ length: 16 }, (_, index) => startChild(`reclaimer-${index}`, true));
      await Promise.all(reclaimers.map((reclaimer) => reclaimer.waitForLine('ready-to-open')));
      for (const reclaimer of reclaimers) {reclaimer.stdin.write('go\n');}
      await Promise.all(reclaimers.map((reclaimer) => reclaimer.waitForLine('attempting-open')));
      await Promise.all(reclaimers.map((reclaimer) => reclaimer.waitForLine('stopped')));
      const afterReclaim = await AppendOnlyJournalStateBroker.open(root);
      await expect(afterReclaim.get('writer-reclaimer-0')).resolves.toBe('acknowledged');
      for (let index = 1; index < reclaimers.length; index++) {
        const role = `reclaimer-${index}`;
        await expect(afterReclaim.get(`writer-${role}`)).resolves.toBe('acknowledged');
      }
      await expect(afterReclaim.get('compact-me')).resolves.toBe(999);
      await afterReclaim.stop();
    } finally {
      const stopChild = async (child: ChildProcess | undefined) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) {return;}
        child.kill();
        await once(child, 'exit');
      };
      await Promise.all(children.map(({ child }) => stopChild(child)));
      for (const worker of children) {worker.lines?.close();}
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-280.5
  it('preserves a live replacement lock while a stale reclaimer is reading the old lock inode', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-reclaim-race-'));
    const liveRoot = path.join(root, 'live');
    const reclaimRoot = path.join(root, 'reclaim');
    const liveLockPath = path.join(liveRoot, 'state-broker', 'journal.jsonl.lock');
    const reclaimDirectory = path.join(reclaimRoot, 'state-broker');
    const lockPath = path.join(reclaimDirectory, 'journal.jsonl.lock');
    const reclaimPath = `${lockPath}.reclaim`;
    const rereadFifoPath = path.join(reclaimDirectory, 'journal.jsonl.lock.reread');
    const moduleUrl = new URL('../backends/append-only-journal.ts', import.meta.url).href;
    const vitestPath = createRequire(import.meta.url).resolve('vitest');
    const vitePath = createRequire(vitestPath).resolve('vite');
    const tsxLoader = createRequire(vitePath).resolve('tsx/esm');
    const childCode = `
      import { AppendOnlyJournalStateBroker } from ${JSON.stringify(moduleUrl)};
      process.stdout.write('attempting-open\\n');
      const broker = await AppendOnlyJournalStateBroker.open(process.env.JOURNAL_ROOT);
      process.stdout.write('locked\\n');
      if (process.env.JOURNAL_HOLD === '1') await new Promise((resolve) => process.stdin.once('data', resolve));
      await broker.stop();
      process.stdout.write('stopped\\n');
    `;
    const startChild = (dataRoot: string, hold: boolean) => {
      const child = spawn(process.execPath, ['--import', tsxLoader, '--input-type=module', '-e', childCode], {
        env: { ...process.env, JOURNAL_ROOT: dataRoot, JOURNAL_HOLD: hold ? '1' : '0' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdout = child.stdout;
      const stdin = child.stdin;
      const stderr = child.stderr;
      if (!stdout || !stdin || !stderr) {throw new Error('journal lock worker has no piped stdio');}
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
      child.on('exit', (code, signal) => {
        if (code === 0) {return;}
        const failure = new Error(`journal worker exited (${code ?? signal}): ${Buffer.concat(stderrChunks).toString('utf8')}`);
        for (const waiting of waiters.values()) {for (const waiter of waiting) {waiter.reject(failure);}}
        waiters.clear();
      });
      const waitForLine = (line: string) => {
        if (seen.has(line)) {return Promise.resolve();}
        return new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error(`timed out waiting for journal worker signal: ${line}`)), 10_000);
          const waiting = waiters.get(line) ?? [];
          waiting.push({
            resolve: () => { clearTimeout(timeout); resolve(); },
            reject: (error) => { clearTimeout(timeout); reject(error); },
          });
          waiters.set(line, waiting);
          child.once('error', (error) => { clearTimeout(timeout); reject(error); });
        });
      };
      return { child, stdin, lines, waitForLine };
    };

    const live = startChild(liveRoot, true);
    let reclaimer: ReturnType<typeof startChild> | undefined;
    let fifoWriter: Awaited<ReturnType<typeof open>> | undefined;
    let liveReleased = false;
    try {
      await live.waitForLine('locked');
      const liveRecord = JSON.parse(await readFile(liveLockPath, 'utf8')) as { pid: number; token: string };
      await mkdir(reclaimDirectory, { recursive: true });
      execFileSync('mkfifo', [lockPath]);

      reclaimer = startChild(reclaimRoot, false);
      await reclaimer.waitForLine('attempting-open');
      fifoWriter = await open(lockPath, 'w');
      const staleProcess = spawn(process.execPath, ['-e', 'process.exit(0)']);
      const stalePid = staleProcess.pid;
      if (!stalePid) {throw new Error('could not start stale lock owner process');}
      await once(staleProcess, 'exit');
      await fifoWriter.writeFile(JSON.stringify({ pid: stalePid, token: 'stale-owner' }), 'utf8');
      await rename(lockPath, rereadFifoPath);
      execFileSync('mkfifo', [lockPath]);
      await fifoWriter.close();
      fifoWriter = undefined;

      const gateDeadline = Date.now() + 10_000;
      while (Date.now() < gateDeadline) {
        try {
          await stat(reclaimPath);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
          await new Promise((resolve) => { setTimeout(resolve, 10); });
        }
      }
      if (Date.now() >= gateDeadline) {throw new Error('timed out waiting for the reread rendezvous');}

      fifoWriter = await open(lockPath, 'w');
      await fifoWriter.writeFile(JSON.stringify(liveRecord), 'utf8');
      await fifoWriter.close();
      fifoWriter = undefined;
      await rename(liveLockPath, lockPath);

      const reclaimDeadline = Date.now() + 10_000;
      while (Date.now() < reclaimDeadline) {
        try {
          await stat(reclaimPath);
          await new Promise((resolve) => { setTimeout(resolve, 10); });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
          break;
        }
      }
      expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(liveRecord);
      live.stdin.write('release\n');
      liveReleased = true;
      await live.waitForLine('stopped');
    } finally {
      await fifoWriter?.close();
      if (!liveReleased) {live.stdin.write('release\n');}
      const stopChild = async (child: ChildProcess | undefined) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) {return;}
        child.kill();
        await once(child, 'exit');
      };
      await Promise.all([stopChild(live.child), stopChild(reclaimer?.child)]);
      live.lines.close();
      reclaimer?.lines.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('gives sorted sets at least a 24h TTL and preserves longer existing expiries', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-zset-ttl-'));
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    const DAY_MS = 24 * 60 * 60 * 1000;
    try {
      const before = Date.now();
      const broker = await AppendOnlyJournalStateBroker.open(root);
      await broker.zadd('eventbus:topic', 1, 'evt-1');

      const longTtl = 3 * DAY_MS;
      await broker.set('eventbus:long', [], longTtl);
      await broker.zadd('eventbus:long', 2, 'evt-2');
      await broker.stop();

      const records = (await readFile(journal, 'utf8'))
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as { key: string; expiresAt: number });
      const defaultZset = records.filter((r) => r.key === 'eventbus:topic').at(-1);
      const longZset = records.filter((r) => r.key === 'eventbus:long').at(-1);

      expect(defaultZset!.expiresAt).toBeGreaterThanOrEqual(before + DAY_MS - 1_000);
      expect(longZset!.expiresAt).toBeGreaterThanOrEqual(before + longTtl - 1_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-280.12
  it('does not re-compact on every write above 1,000 live keys and compacts within the frozen byte budget', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-compaction-budget-'));
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root, 30_000, {
        compactAfterRecords: 1_000,
        compactAfterBytes: 32 * 1024 * 1024,
      });
      for (let i = 0; i < 1_200; i++) {
        await broker.set(`live:${i}`, `v${i}`, 60_000);
      }
      const compactionsAfterSeed = broker.compactions;
      for (let i = 0; i < 100; i++) {
        await broker.set(`live:${i}`, `updated-${i}`, 60_000);
      }
      expect(broker.compactions).toBe(compactionsAfterSeed);
      await broker.stop();

      const reopened = await AppendOnlyJournalStateBroker.open(root, 30_000, {
        compactAfterRecords: 1_000,
        compactAfterBytes: 32 * 1024 * 1024,
      });
      expect(await reopened.get('live:0')).toBe('updated-0');
      expect(await reopened.get('live:99')).toBe('updated-99');
      expect(await reopened.get('live:1199')).toBe('v1199');
      await reopened.stop();

      // Byte budget trigger on repeated large sorted-set rewrites with multibyte UTF-8 payloads.
      // Each 'я' is 1 UTF-16 code unit but 2 UTF-8 bytes; 1_200 chars = 2_400 UTF-8 bytes.
      const byteRoot = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-byte-budget-'));
      try {
        const byteBroker = await AppendOnlyJournalStateBroker.open(byteRoot, 30_000, {
          compactAfterRecords: 100_000,
          compactAfterBytes: 12 * 1024,
        });
        const multibytePayload = 'я'.repeat(1_200);
        for (let i = 0; i < 12; i++) {
          await byteBroker.zadd('big:zset', i, `${i}:${multibytePayload}`);
          if (i === 1) {
            // 2 zadds ≈ 7,448 UTF-8 bytes (< 12,288 budget).
            expect(byteBroker.compactions).toBe(0);
          } else if (i === 2) {
            // 3 zadds ≈ 14,811 UTF-8 bytes (>= 12,288 budget), whereas UTF-16 length is only ≈ 7,611.
            expect(byteBroker.compactions).toBe(1);
          }
        }
        expect(byteBroker.compactions).toBeGreaterThanOrEqual(1);
        expect(byteBroker.compactions).toBeLessThan(12);
        await byteBroker.stop();

        const byteReopened = await AppendOnlyJournalStateBroker.open(byteRoot, 30_000, {
          compactAfterRecords: 100_000,
          compactAfterBytes: 12 * 1024,
        });
        const members = await byteReopened.zrangebyscore('big:zset', 0, 100);
        expect(members).toHaveLength(12);
        expect(members[11]).toBe(`11:${multibytePayload}`);
        await byteReopened.stop();
      } finally {
        await rm(byteRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-280.13
  it('never resurrects an overwritten long-TTL value when the newer short-TTL value expires before replay', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-expired-overwrite-'));
    try {
      const first = await AppendOnlyJournalStateBroker.open(root);
      await first.set('overwrite-me', 'old-long-lived', 60_000);
      await first.set('overwrite-me', 'new-short-lived', 25);
      await new Promise((resolve) => { setTimeout(resolve, 45); });
      await first.stop();

      const replayed = await AppendOnlyJournalStateBroker.open(root);
      await expect(replayed.get('overwrite-me')).resolves.toBeNull();
      await replayed.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-280.14
  it('removes sorted-set score ranges in one durable journal record and skips appends when nothing matches', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-state-broker-zremrange-'));
    const journal = path.join(root, 'state-broker', 'journal.jsonl');
    try {
      const broker = await AppendOnlyJournalStateBroker.open(root);
      for (let i = 1; i <= 250; i++) {
        await broker.zadd('events:topic', i, `expired-${i}`);
      }
      for (let i = 1_001; i <= 1_050; i++) {
        await broker.zadd('events:topic', i, `live-${i}`);
      }
      const linesBefore = (await readFile(journal, 'utf8')).trimEnd().split('\n').length;

      const removed = await broker.zremrangebyscore('events:topic', 0, 500);
      expect(removed).toBe(250);
      const linesAfterFirst = (await readFile(journal, 'utf8')).trimEnd().split('\n').length;
      expect(linesAfterFirst - linesBefore).toBe(1);

      const removedAgain = await broker.zremrangebyscore('events:topic', 0, 500);
      expect(removedAgain).toBe(0);
      const linesAfterNoop = (await readFile(journal, 'utf8')).trimEnd().split('\n').length;
      expect(linesAfterNoop).toBe(linesAfterFirst);

      // Single zrem on an absent member must also skip appending.
      await broker.zrem('events:topic', 'does-not-exist');
      expect((await readFile(journal, 'utf8')).trimEnd().split('\n').length).toBe(linesAfterFirst);
      await broker.stop();

      const replayed = await AppendOnlyJournalStateBroker.open(root);
      const survivors = await replayed.zrangebyscore('events:topic', 0, 2_000);
      expect(survivors).toHaveLength(50);
      expect(survivors[0]).toBe('live-1001');
      expect(survivors[49]).toBe('live-1050');
      await replayed.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
