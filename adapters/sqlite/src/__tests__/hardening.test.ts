import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { BaseDocument } from '@kb-labs/sdk';
import { acquireHandle } from '../shared-handle.js';
import { createSqliteDocumentDatabase } from '../document-database.js';
import { createSqliteKVStore } from '../kv-store.js';
import { manifest } from '../manifest.js';

interface TestDoc extends BaseDocument {
  key: string;
  count?: number;
  tag?: string;
  dropMe?: string;
  expiresBasis?: number;
}

describe('adapters/sqlite hardening regressions', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDbPath(name = 'test.sqlite'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'kb-sqlite-harden-'));
    dirs.push(dir);
    return join(dir, name);
  }

  describe('shared-handle', () => {
    it('deduplicates handles across relative and absolute paths', async () => {
      const absPath = await makeTempDbPath('dedup.sqlite');
      const relPath = relative(process.cwd(), absPath);

      const h1 = acquireHandle({ filename: absPath });
      const h2 = acquireHandle({ filename: relPath });
      try {
        expect(h1.handle).toBe(h2.handle);
        expect(h1.mutex).toBe(h2.mutex);
      } finally {
        h1.release();
        h2.release();
      }
    });

    it('rejects incompatible readonly mode when handle is already cached', async () => {
      const absPath = await makeTempDbPath('readonly-mismatch.sqlite');
      const rw = acquireHandle({ filename: absPath, readonly: false });
      try {
        expect(() => acquireHandle({ filename: absPath, readonly: true })).toThrow(/readonly/);
      } finally {
        rw.release();
      }

      // Now open readonly first, then attempt read-write.
      const ro = acquireHandle({ filename: absPath, readonly: true });
      try {
        expect(() => acquireHandle({ filename: absPath, readonly: false })).toThrow(/readonly/);
      } finally {
        ro.release();
      }
    });

    it('makes release() strictly idempotent per wrapper', async () => {
      const absPath = await makeTempDbPath('idempotent-release.sqlite');
      const h1 = acquireHandle({ filename: absPath });
      const h2 = acquireHandle({ filename: absPath });

      // Double-releasing h1 must NOT decrement h2's refCount and close the handle.
      h1.release();
      h1.release();
      expect(h2.handle.open).toBe(true);
      expect(() => h2.handle.prepare('SELECT 1').get()).not.toThrow();

      h2.release();
      expect(h2.handle.open).toBe(false);
    });
  });

  describe('cross-adapter doc transaction + KV synchronization', () => {
    it('serializes concurrent KV setMany/cas/incr with an active document transaction without nested tx error', async () => {
      const filename = await makeTempDbPath('doc-kv-concurrent.sqlite');
      const doc = createSqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      const kv = createSqliteKVStore({ filename, ttlSweepIntervalMs: 0 });
      let enter!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const held = new Promise<void>((resolve) => { resume = resolve; });

      try {
        await doc.ensureCollection('items');
        await kv.set('cas-key', 'v1');
        await kv.set('counter', 10);

        const txPromise = doc.transaction(async (tx) => {
          await tx.insertOne<TestDoc>('items', { key: 'tx-row' });
          enter();
          await held;
          throw new Error('doc rollback');
        });

        await Promise.race([entered, txPromise]);

        // Issue concurrent KV multi-statement write/tx operations while doc tx is paused.
        const setManyPromise = kv.setMany([{ key: 'm1', value: 1 }, { key: 'm2', value: 2 }]);
        const casPromise = kv.cas('cas-key', 'v1', 'v2');
        const incrPromise = kv.incr('counter', 5);

        let settled = false;
        void Promise.all([setManyPromise, casPromise, incrPromise]).finally(() => { settled = true; });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        resume();

        await expect(txPromise).rejects.toThrow('doc rollback');
        await setManyPromise;
        expect(await casPromise).toBe(true);
        expect(await incrPromise).toBe(15);

        // Doc tx rolled back, while KV operations executed independently and survived.
        expect(await doc.count('items', {})).toBe(0);
        expect(await kv.get('m1')).toBe(1);
        expect(await kv.get('m2')).toBe(2);
        expect(await kv.get('cas-key')).toBe('v2');
        expect(await kv.get('counter')).toBe(15);
      } finally {
        resume();
        await kv.close();
        await doc.close();
      }
    });

    it('supports re-entrant KV setMany/cas/incr inside doc.transaction() atomically', async () => {
      const filename = await makeTempDbPath('doc-kv-reentrant.sqlite');
      const doc = createSqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
      const kv = createSqliteKVStore({ filename, ttlSweepIntervalMs: 0 });

      try {
        await doc.ensureCollection('items');
        await kv.set('cas-key', 'init');
        await kv.set('counter', 1);

        await expect(
          doc.transaction(async (tx) => {
            await tx.insertOne<TestDoc>('items', { key: 'rolled-back' });
            await kv.setMany([{ key: 'k-re', value: 'inside' }]);
            expect(await kv.cas('cas-key', 'init', 'updated')).toBe(true);
            expect(await kv.incr('counter', 4)).toBe(5);
            throw new Error('force rollback');
          }),
        ).rejects.toThrow('force rollback');

        expect(await doc.count('items', {})).toBe(0);
        expect(await kv.get('k-re')).toBeNull();
        expect(await kv.get('cas-key')).toBe('init');
        expect(await kv.get('counter')).toBe(1);
      } finally {
        await kv.close();
        await doc.close();
      }
    });
  });

  describe('KV hardening', () => {
    it('preserves existing TTL on cas() when ttlMs is omitted', async () => {
      const kv = createSqliteKVStore({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await kv.set('k', 'v1', { ttlMs: 60_000 });
        const ttlBefore = await kv.ttl('k');
        expect(ttlBefore).not.toBeNull();
        expect(ttlBefore!).toBeGreaterThan(10_000);

        expect(await kv.cas('k', 'v1', 'v2')).toBe(true);
        const ttlAfter = await kv.ttl('k');
        expect(ttlAfter).not.toBeNull();
        expect(ttlAfter!).toBeGreaterThan(10_000);
        expect(await kv.get('k')).toBe('v2');
      } finally {
        await kv.close();
      }
    });

    it('validates finite positive ttlMs across write methods', async () => {
      const kv = createSqliteKVStore({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await kv.set('existing', 'ok');
        for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          await expect(kv.set('k', 'v', { ttlMs: bad })).rejects.toThrow(RangeError);
          await expect(kv.setMany([{ key: 'a', value: 1 }, { key: 'b', value: 2, ttlMs: bad }])).rejects.toThrow(RangeError);
          await expect(kv.cas('existing', 'ok', 'next', { ttlMs: bad })).rejects.toThrow(RangeError);
          await expect(kv.incr('num', 1, { ttlMs: bad })).rejects.toThrow(RangeError);
          await expect(kv.expire('existing', bad)).rejects.toThrow(RangeError);
        }
        // setMany validation must be atomic (key 'a' must not have been written).
        expect(await kv.get('a')).toBeNull();
        expect(await kv.get('existing')).toBe('ok');
      } finally {
        await kv.close();
      }
    });

    it('chunks getMany() beyond 500 keys', async () => {
      const kv = createSqliteKVStore({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        const count = 1200;
        const entries = Array.from({ length: count }, (_, i) => ({ key: `k-${i}`, value: i }));
        await kv.setMany(entries);
        const keys = entries.map((e) => e.key);
        const result = await kv.getMany<number>(keys);
        expect(result).toHaveLength(count);
        expect(result[0]).toBe(0);
        expect(result[500]).toBe(500);
        expect(result[1199]).toBe(1199);
      } finally {
        await kv.close();
      }
    });
  });

  describe('document database hardening', () => {
    it('chunks $in and $nin filters beyond 500 values and preserves NULL semantics', async () => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await db.ensureCollection('chunk_test');
        await db.insertMany<TestDoc>('chunk_test', [
          { key: 'k-0', tag: 't-0' },
          { key: 'k-600', tag: 't-600' },
          { key: 'k-1199', tag: 't-1199' },
          { key: 'k-null' },
        ]);

        const bigList = Array.from({ length: 1200 }, (_, i) => `k-${i}`);
        const inDocs = await db.find<TestDoc>('chunk_test', { key: { $in: bigList } });
        expect(inDocs.map((d) => d.key).sort()).toEqual(['k-0', 'k-1199', 'k-600']);

        const tagList = Array.from({ length: 1200 }, (_, i) => `t-${i}`);
        const ninDocs = await db.find<TestDoc>('chunk_test', { tag: { $nin: tagList } });
        expect(ninDocs.map((d) => d.key)).toEqual(['k-null']);
      } finally {
        await db.close();
      }
    });

    it('rejects invalid limit/skip in find() and findStream(), and applies them in findStream()', async () => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await db.ensureCollection('page_test');
        await db.insertMany<TestDoc>('page_test', [
          { key: 'a', count: 1 },
          { key: 'b', count: 2 },
          { key: 'c', count: 3 },
          { key: 'd', count: 4 },
        ]);

        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(db.find<TestDoc>('page_test', {}, { limit: bad })).rejects.toThrow(RangeError);
          await expect(db.find<TestDoc>('page_test', {}, { skip: bad })).rejects.toThrow(RangeError);
        }

        const streamed: TestDoc[] = [];
        for await (const doc of db.findStream<TestDoc>('page_test', {}, { sort: { count: 1 }, skip: 1, limit: 2 })) {
          streamed.push(doc);
        }
        expect(streamed.map((d) => d.key)).toEqual(['b', 'c']);
      } finally {
        await db.close();
      }
    });

    it('applies TTL liveFilter in deleteMany, bulkWrite delete, and updateById', async () => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await db.ensureCollection('ttl_ops', {
          indexes: [{ path: 'expiresBasis', ttl: 1000 }],
        });
        const expired = await db.insertOne<TestDoc>('ttl_ops', {
          key: 'expired',
          expiresBasis: Date.now() - 10_000,
        });
        const live = await db.insertOne<TestDoc>('ttl_ops', {
          key: 'live',
          expiresBasis: Date.now() + 60_000,
        });

        expect(await db.updateById<TestDoc>('ttl_ops', expired.id, { $set: { tag: 'revived' } })).toBeNull();
        expect(await db.deleteMany<TestDoc>('ttl_ops', { key: 'expired' })).toBe(0);

        const bulkRes = await db.bulkWrite<TestDoc>('ttl_ops', [
          { type: 'delete', filter: { key: 'expired' } },
        ]);
        expect(bulkRes.deleted).toBe(0);

        expect(await db.deleteMany<TestDoc>('ttl_ops', { key: 'live' })).toBe(1);
        expect(await db.findById<TestDoc>('ttl_ops', live.id)).toBeNull();
      } finally {
        await db.close();
      }
    });

    it('preserves TTL metadata when ensureCollection is re-called without a TTL index', async () => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await db.ensureCollection('ttl_keep', {
          indexes: [{ path: 'expiresBasis', ttl: 5000 }],
        });
        await db.ensureCollection('ttl_keep', {
          indexes: [{ path: 'key' }],
        });

        await db.insertOne<TestDoc>('ttl_keep', {
          key: 'old',
          expiresBasis: Date.now() - 20_000,
        });
        expect(await db.find<TestDoc>('ttl_keep', {})).toHaveLength(0);
      } finally {
        await db.close();
      }
    });

    it('honors $inc and $unset on updateOne upsert path', async () => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      try {
        await db.ensureCollection('upsert_ops');
        const created = await db.updateOne<TestDoc>(
          'upsert_ops',
          { key: 'counter-1', dropMe: 'from-filter' },
          {
            $set: { tag: 'created' },
            $inc: { count: 3 },
            $unset: { dropMe: '' },
          },
          { upsert: true },
        );
        expect(created).toMatchObject({
          key: 'counter-1',
          tag: 'created',
          count: 3,
        });
        expect(created?.dropMe).toBeUndefined();
      } finally {
        await db.close();
      }
    });
  });

  describe('manifest', () => {
    it('documents IVectorStore, sets pathBase on vectorFilename, and syncs version', () => {
      expect(manifest.version).toBe('2.123.0');
      expect(manifest.name).toMatch(/vector/i);
      expect(manifest.description).toMatch(/IVectorStore/);
      expect(manifest.configSchema?.vectorFilename).toMatchObject({
        pathBase: 'platformData',
      });
    });
  });
});
