/**
 * @module @kb-labs/adapters-sqlite/__tests__/contract
 *
 * Runs the platform-wide contract suites against the sqlite-backed
 * implementations of `IDocumentDatabase` and `IKVStore`.
 *
 * If any of these tests fails after a code change in `document-database.ts`
 * or `kv-store.ts`, the implementation has diverged from the abstraction —
 * fix the driver, not the test. If the divergence cannot be fixed cheaply,
 * the contract itself was probably too ambitious; that is a conversation
 * to have in `core/platform`, not here.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import type { BaseDocument } from '@kb-labs/sdk';

import {
  runDocumentDatabaseContract,
  runKVStoreContract,
} from '@kb-labs/sdk/testing';

import {
  createSqliteDocumentDatabase,
  createSqliteKVStore,
} from '../index.js';

runDocumentDatabaseContract({
  name: 'sqlite (in-memory)',
  createInstance: async () =>
    createSqliteDocumentDatabase({
      filename: ':memory:',
      ttlSweepIntervalMs: 0,
    }),
});

runKVStoreContract({
  name: 'sqlite (in-memory)',
  createInstance: async () =>
    createSqliteKVStore({
      filename: ':memory:',
      ttlSweepIntervalMs: 0,
    }),
});

it.each(['commit', 'rollback'])('keeps later document writes atomic after transaction %s', async (outcome) => {
  interface TestDocument extends BaseDocument {
    name: string;
  }

  const db = await createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
  const collection = 'transaction_exit';
  try {
    await db.ensureCollection(collection, { indexes: [{ path: 'name', unique: true }] });
    await db.insertOne<TestDocument>(collection, { name: 'one' });
    await db.insertOne<TestDocument>(collection, { name: 'two' });
    const transaction = db.transaction(async (tx) => {
      await tx.count(collection, {});
      if (outcome === 'rollback') { throw new Error('test rollback'); }
    });
    if (outcome === 'rollback') {
      await expect(transaction).rejects.toThrow('test rollback');
    } else {
      await transaction;
    }

    await expect(db.updateMany<TestDocument>(collection, {}, { $set: { name: 'duplicate' } })).rejects.toThrow();
    const remaining = await db.find<TestDocument>(collection, {}, { sort: { name: 1 } });
    expect(remaining.map((record) => record.name)).toEqual(['one', 'two']);
  } finally {
    await db.close();
  }
});

it.each([true, false])('commits conditional writes independently of a rolled-back transaction (same client: %s)', async (sameClient) => {
  interface TestDocument extends BaseDocument {
    status: string;
  }

  const root = await mkdtemp(join(tmpdir(), 'kb-doc-cas-'));
  const config = { filename: join(root, 'test.sqlite'), ttlSweepIntervalMs: 0 };
  const db = createSqliteDocumentDatabase(config);
  const writer = sameClient ? db : createSqliteDocumentDatabase(config);
  const collection = 'transaction_cas';
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const held = new Promise<void>((resolve) => { resume = resolve; });
  try {
    await db.ensureCollection(collection);
    const record = await db.insertOne<TestDocument>(collection, { status: 'pending' });
    const transaction = db.transaction(async (tx) => {
      await tx.updateOne<TestDocument>(collection, { id: record.id }, { $set: { status: 'uncommitted' } });
      enter();
      await held;
      throw new Error('test rollback');
    });
    const rolledBack = expect(transaction).rejects.toThrow('test rollback');
    await Promise.race([entered, transaction]);
    const update = writer.updateOne<TestDocument>(collection,
      { id: record.id, status: 'pending' },
      { $set: { status: 'claimed' } },
    );
    const committed = expect(update).resolves.toMatchObject({ status: 'claimed' });
    resume();

    await Promise.all([rolledBack, committed]);
    await expect(db.findById<TestDocument>(collection, record.id)).resolves.toMatchObject({ status: 'claimed' });
  } finally {
    resume();
    if (!sameClient) { await writer.close(); }
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['updateById', 'updateOne'] as const)(
  'waits on busy_timeout and avoids SQLITE_BUSY during concurrent %s against a separate WAL handle',
  async (method) => {
    interface TestDocument extends BaseDocument {
      status: string;
      note: string;
    }

    const root = await mkdtemp(join(tmpdir(), 'kb-doc-busy-'));
    const filename = join(root, 'concurrent.sqlite');
    const db = createSqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
    const collection = 'concurrent_updates';
    const betterSqlite3Path = createRequire(import.meta.url).resolve('better-sqlite3');
    let worker: Worker | undefined;
    try {
      await db.ensureCollection(collection);
      const record = await db.insertOne<TestDocument>(collection, {
        status: 'pending',
        note: 'initial',
      });

      const workerCode = `
        const { parentPort, workerData } = require('node:worker_threads');
        const Database = require(workerData.betterSqlite3Path);
        const db = new Database(workerData.filename);
        try {
          db.pragma('journal_mode = WAL');
          db.pragma('busy_timeout = 5000');
          db.exec('BEGIN IMMEDIATE');
          parentPort.postMessage('locked');
          const row = db.prepare(\`SELECT data FROM doc_\${workerData.collection} WHERE id = ?\`).get(workerData.id);
          const data = JSON.parse(row.data);
          data.note = 'from-worker';
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          db.prepare(\`UPDATE doc_\${workerData.collection} SET data = ?, updated_at = ? WHERE id = ?\`)
            .run(JSON.stringify(data), Date.now(), workerData.id);
          db.exec('COMMIT');
          parentPort.postMessage('committed');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          db.close();
        }
      `;

      let onLocked!: () => void;
      const locked = new Promise<void>((resolve) => { onLocked = resolve; });
      const workerDone = new Promise<void>((resolve, reject) => {
        worker = new Worker(workerCode, {
          eval: true,
          workerData: { betterSqlite3Path, filename, collection, id: record.id },
        });
        worker.on('message', (msg) => {
          if (msg === 'locked') { onLocked(); }
          if (msg === 'committed') { resolve(); }
        });
        worker.on('error', reject);
        worker.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Worker exited with code ${code}`));
          }
        });
      });

      await locked;

      const updated = method === 'updateById'
        ? await db.updateById<TestDocument>(collection, record.id, { $set: { status: 'from-main' } })
        : await db.updateOne<TestDocument>(collection, { id: record.id }, { $set: { status: 'from-main' } });

      await workerDone;

      expect(updated).toMatchObject({
        id: record.id,
        status: 'from-main',
        note: 'from-worker',
      });
      await expect(db.findById<TestDocument>(collection, record.id)).resolves.toMatchObject({
        id: record.id,
        status: 'from-main',
        note: 'from-worker',
      });
    } finally {
      if (worker) { await worker.terminate(); }
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
