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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// case: S-002.4, S-002.5, S-029.5
it('serializes concurrent updateOne calls across two connections without SQLITE_BUSY', async () => {
  interface CounterDocument extends BaseDocument {
    count: number;
  }

  const root = await mkdtemp(join(tmpdir(), 'kb-doc-concurrent-update-'));
  const config = { filename: join(root, 'test.sqlite'), ttlSweepIntervalMs: 0 };
  const first = createSqliteDocumentDatabase(config);
  const second = createSqliteDocumentDatabase(config);
  const collection = 'concurrent_updates';
  try {
    await first.ensureCollection(collection);
    const record = await first.insertOne<CounterDocument>(collection, { count: 0 });
    const iterations = 20;
    const updates = Array.from({ length: iterations }, (_, index) => {
      const client = index % 2 === 0 ? first : second;
      return client.updateOne<CounterDocument>(collection, { id: record.id }, { $inc: { count: 1 } });
    });

    await Promise.all(updates);
    await expect(first.findById<CounterDocument>(collection, record.id)).resolves.toMatchObject({ count: iterations });
  } finally {
    await second.close();
    await first.close();
    await rm(root, { recursive: true, force: true });
  }
});
