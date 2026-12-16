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
