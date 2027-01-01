import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginContextV3 } from '@kb-labs/sdk';
import { unreadCountHandler } from '../../src/rest/handlers/session-organization-handler.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import { subscribe } from '../../src/studio/panels/Attention.js';

const fetchStudioPluginDataMock = vi.fn();
vi.mock('@kb-labs/sdk/studio', () => ({
  fetchStudioPluginData: (...args: unknown[]) => fetchStudioPluginDataMock(...args),
}));

const roots: string[] = [];

async function makeProjectWithSessions(sessionCount: number, unreadCount: number): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'kb-agents-unread-'));
  roots.push(root);
  const sessionsDir = join(root, '.kb', 'agents', 'sessions');
  await mkdir(sessionsDir, { recursive: true });
  for (let i = 0; i < sessionCount; i++) {
    const dir = join(sessionsDir, `sess-${i}`);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'controls.json'),
      JSON.stringify({
        pendingMessages: [],
        queueRevision: 1,
        unread: i < unreadCount,
        archived: false,
      }),
      'utf8',
    );
  }
  return root;
}

function makeCtx(cwd: string): PluginContextV3 {
  return { cwd } as PluginContextV3;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fetchStudioPluginDataMock.mockReset();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('agents unread-count caching and visibility-aware Attention polling', () => {
  // case: S-242.6
  it('caches unread-count per project within 5s TTL and invalidates immediately on SessionControls writes', async () => {
    vi.useFakeTimers();
    const root = await makeProjectWithSessions(4, 2);
    const readSpy = vi.spyOn(fs, 'readFile');

    const first = await unreadCountHandler.execute(makeCtx(root), {});
    expect(first).toEqual({ count: 2 });
    const readsAfterFirst = readSpy.mock.calls.length;
    expect(readsAfterFirst).toBe(4);

    // Repeat within 5s TTL -> cache hit (zero extra controls.json reads).
    await vi.advanceTimersByTimeAsync(2_000);
    const cached = await unreadCountHandler.execute(makeCtx(root), {});
    expect(cached).toEqual({ count: 2 });
    expect(readSpy.mock.calls.length).toBe(readsAfterFirst);

    // Mutate session unread via SessionControls.organize -> immediate invalidation.
    await SessionControls.organize(root, 'sess-0', { unread: false });
    const afterOrganize = await unreadCountHandler.execute(makeCtx(root), {});
    expect(afterOrganize).toEqual({ count: 1 });
    expect(readSpy.mock.calls.length).toBeGreaterThan(readsAfterFirst);

    // Mutate via finishRun -> immediate invalidation.
    await SessionControls.startRun(root, 'sess-3', 'run-1');
    await SessionControls.finishRun(root, 'sess-3', 'run-1');
    const afterFinish = await unreadCountHandler.execute(makeCtx(root), {});
    expect(afterFinish).toEqual({ count: 2 });

    // Advance past 5s TTL -> cache expires and re-reads disk.
    const readsBeforeExpire = readSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_100);
    const afterExpire = await unreadCountHandler.execute(makeCtx(root), {});
    expect(afterExpire).toEqual({ count: 2 });
    expect(readSpy.mock.calls.length).toBeGreaterThan(readsBeforeExpire);
  });

  // case: S-242.6
  it('shares cache and invalidation epochs across separate module evaluations (tsup splitting:false bundles)', async () => {
    vi.resetModules();
    const first = await import('../../src/rest/unread-count-cache.js');
    vi.resetModules();
    const second = await import('../../src/rest/unread-count-cache.js');

    const root = await makeProjectWithSessions(1, 1);
    const epoch = first.getUnreadCountCacheEpoch(root);
    first.setCachedUnreadCount(root, 7, epoch);
    expect(second.getCachedUnreadCount(root)).toBe(7);

    second.invalidateUnreadCountCache(root);
    expect(first.getCachedUnreadCount(root)).toBeUndefined();
    expect(first.getUnreadCountCacheEpoch(root)).toBe(epoch + 1);
  });

  // case: S-242.6
  it('anchors unread-count TTL expiry to scan start time instead of completion time', async () => {
    vi.useFakeTimers();
    const root = await makeProjectWithSessions(1, 1);
    const origReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, 'readFile').mockImplementationOnce(async (...args: Parameters<typeof fs.readFile>) => {
      await vi.advanceTimersByTimeAsync(2_000);
      return origReadFile(...args);
    });

    await expect(unreadCountHandler.execute(makeCtx(root), {})).resolves.toEqual({ count: 1 });
    // After +2.9s (4.9s since scan start) -> still cached.
    await vi.advanceTimersByTimeAsync(2_900);
    const cachedSpy = vi.spyOn(fs, 'readFile');
    const callsBeforeHit = cachedSpy.mock.calls.length;
    await expect(unreadCountHandler.execute(makeCtx(root), {})).resolves.toEqual({ count: 1 });
    expect(cachedSpy.mock.calls.length).toBe(callsBeforeHit);

    // After +0.2s (5.1s since scan start, only 3.1s since scan end) -> expired and re-read.
    await vi.advanceTimersByTimeAsync(200);
    await expect(unreadCountHandler.execute(makeCtx(root), {})).resolves.toEqual({ count: 1 });
    expect(cachedSpy.mock.calls.length).toBeGreaterThan(callsBeforeHit);
  });

  // case: S-242.6
  it('bounds filesystem read concurrency to <=16 when scanning >32 session directories and bounds cache to 64 projects', async () => {
    const root = await makeProjectWithSessions(40, 5);
    const origReadFile = fs.readFile.bind(fs);
    let active = 0;
    let maxActive = 0;
    vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
        return await origReadFile(...args);
      } finally {
        active -= 1;
      }
    });

    const result = await unreadCountHandler.execute(makeCtx(root), {});
    expect(result).toEqual({ count: 5 });
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBeLessThanOrEqual(16);

    // Populate > 64 projects and ensure oldest project was evicted from the bounded cache.
    const readSpy = vi.spyOn(fs, 'readFile');
    for (let i = 0; i < 65; i++) {
      const pRoot = await mkdtemp(join(tmpdir(), `kb-agents-lru-${i}-`));
      roots.push(pRoot);
      await unreadCountHandler.execute(makeCtx(pRoot), {});
    }
    const callsBeforeEvictedReread = readSpy.mock.calls.length;
    await unreadCountHandler.execute(makeCtx(root), {});
    expect(readSpy.mock.calls.length).toBeGreaterThan(callsBeforeEvictedReread);
  });

  describe('Attention.ts polling', () => {
    let visibilityState: DocumentVisibilityState;
    let listeners: Map<string, Set<EventListener>>;
    let fakeDocument: {
      visibilityState: DocumentVisibilityState;
      addEventListener: (event: string, listener: EventListener) => void;
      removeEventListener: (event: string, listener: EventListener) => void;
    };

    beforeEach(() => {
      visibilityState = 'visible';
      listeners = new Map();
      fakeDocument = {
        get visibilityState() { return visibilityState; },
        addEventListener(event, listener) {
          const set = listeners.get(event) ?? new Set();
          set.add(listener);
          listeners.set(event, set);
        },
        removeEventListener(event, listener) {
          listeners.get(event)?.delete(listener);
        },
      };
      vi.stubGlobal('document', fakeDocument);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // case: S-242.6
    it('polls at 30s, pauses when hidden, refreshes immediately on visible, and removes listener on unsubscribe', async () => {
      vi.useFakeTimers();
      fetchStudioPluginDataMock.mockResolvedValue({ count: 3 });
      const published: Array<unknown> = [];

      const unsubscribe = subscribe({ projectId: 'prj_test' }, (value) => published.push(value));
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(1);
      expect(published.at(-1)).toMatchObject({ label: '3 agent items need attention' });

      // At 15s (old interval) -> must NOT poll.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(1);

      // At 30s -> polls once.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(2);

      // Hide tab -> no polling across 60s.
      visibilityState = 'hidden';
      for (const listener of listeners.get('visibilitychange') ?? []) {
        listener(new Event('visibilitychange'));
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(2);

      // Return visible -> immediate single refresh.
      visibilityState = 'visible';
      for (const listener of listeners.get('visibilitychange') ?? []) {
        listener(new Event('visibilitychange'));
      }
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(3);

      // Unsubscribe removes visibilitychange listener cleanly.
      unsubscribe();
      expect(listeners.get('visibilitychange')?.size ?? 0).toBe(0);

      // Visibility restoration while a refresh is already in flight must not launch a duplicate request.
      let resolveInFlight!: (value: { count: number }) => void;
      fetchStudioPluginDataMock.mockClear();
      fetchStudioPluginDataMock.mockImplementationOnce(
        () => new Promise<{ count: number }>((resolve) => { resolveInFlight = resolve; }),
      );
      const unsub2 = subscribe({ projectId: 'prj_inflight' }, () => {});
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(1);
      visibilityState = 'hidden';
      for (const listener of listeners.get('visibilitychange') ?? []) {
        listener(new Event('visibilitychange'));
      }
      visibilityState = 'visible';
      for (const listener of listeners.get('visibilitychange') ?? []) {
        listener(new Event('visibilitychange'));
      }
      expect(fetchStudioPluginDataMock).toHaveBeenCalledTimes(1);
      resolveInFlight({ count: 0 });
      await vi.advanceTimersByTimeAsync(10);
      unsub2();
    });
  });
});
