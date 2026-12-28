import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BaseDocument } from '@kb-labs/sdk/adapters';
import { SqliteDocumentDatabase } from '../document-database.js';
import { SqliteKVStore } from '../kv-store.js';

interface TestDoc extends BaseDocument {
  name: string;
}

describe('SQLite transactional isolation', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents independent reads (doc + kv) from observing uncommitted rows inside a paused transaction', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kb-sqlite-iso-'));
    dirs.push(dir);
    const filename = path.join(dir, 'shared.sqlite');

    const docs = new SqliteDocumentDatabase({ filename });
    const kv = new SqliteKVStore({ filename });
    await docs.ensureCollection('items');

    let insertedId = '';
    let releaseTx: () => void = () => {};
    let txInserted: () => void = () => {};
    const insertedGate = new Promise<void>((resolve) => { txInserted = resolve; });
    const holdTx = new Promise<void>((resolve) => { releaseTx = resolve; });

    const txPromise = docs.transaction(async (tx) => {
      const inserted = await tx.insertOne<TestDoc>('items', { name: 'uncommitted' });
      insertedId = inserted.id;
      txInserted();
      await holdTx;
      throw new Error('force rollback');
    });

    await insertedGate;

    // Schedule independent reads while the transaction is paused BEFORE rollback.
    const seenByFind = docs.find<TestDoc>('items', {});
    const seenByFindById = docs.findById<TestDoc>('items', insertedId);
    const seenByCount = docs.count<TestDoc>('items', {});
    const seenByStream = (async () => {
      const out: TestDoc[] = [];
      for await (const row of docs.findStream<TestDoc>('items', {})) {
        out.push(row);
      }
      return out;
    })();
    const seenByKv = kv.get('k1');

    // Allow the transaction to roll back; queued reads must only execute after rollback.
    await Promise.resolve();
    releaseTx();

    await expect(txPromise).rejects.toThrow('force rollback');
    expect(await seenByFind).toHaveLength(0);
    expect(await seenByFindById).toBeNull();
    expect(await seenByCount).toBe(0);
    expect(await seenByStream).toHaveLength(0);
    expect(await seenByKv).toBeNull();

    await kv.close();
    await docs.close();
  });

  it('does not let a detached task spawned inside tx1 bypass the lock during tx2', async () => {
    const docs = new SqliteDocumentDatabase({ filename: ':memory:' });
    await docs.ensureCollection('items');

    let startDetachedRead: () => void = () => {};
    const detachedStart = new Promise<void>((resolve) => { startDetachedRead = resolve; });
    let detachedReadPromise: Promise<TestDoc[]> | undefined;

    await docs.transaction(async (tx) => {
      await tx.insertOne<TestDoc>('items', { name: 'committed-tx1' });
      // Spawn a detached async task that inherits tx1's AsyncLocalStorage context.
      detachedReadPromise = (async () => {
        await detachedStart;
        return docs.find<TestDoc>('items', {});
      })();
    });

    let releaseTx2: () => void = () => {};
    let tx2Inserted: () => void = () => {};
    const tx2Ready = new Promise<void>((resolve) => { tx2Inserted = resolve; });
    const holdTx2 = new Promise<void>((resolve) => { releaseTx2 = resolve; });

    const tx2Promise = docs.transaction(async (tx) => {
      await tx.insertOne<TestDoc>('items', { name: 'uncommitted-tx2' });
      tx2Inserted();
      await holdTx2;
      throw new Error('rollback tx2');
    });

    await tx2Ready;
    startDetachedRead();
    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    releaseTx2();

    await expect(tx2Promise).rejects.toThrow('rollback tx2');
    const results = await detachedReadPromise!;
    expect(results.map((r) => r.name)).toEqual(['committed-tx1']);

    await docs.close();
  });
});
