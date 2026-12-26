/**
 * @module @kb-labs/adapters-sqlite/__tests__/transaction-isolation
 *
 * Regression tests for P0-2: independent top-level mutations must not run
 * inside (or be rolled back with) an unrelated open SQLite transaction,
 * while operations executed via the transaction facade remain atomic and
 * never deadlock.
 */

import { describe, expect, it } from 'vitest';
import type { BaseDocument } from '@kb-labs/sdk';

import { createSqliteDocumentDatabase } from '../index.js';

interface LeaseDoc extends BaseDocument {
  group: string;
  owner: string;
}

interface WorkDoc extends BaseDocument {
  label: string;
  status: string;
}

describe('SqliteDocumentDatabase transaction isolation (P0-2)', () => {
  it.each(['rollback', 'commit'] as const)(
    'isolates independent insertOne and deleteMany from an unrelated transaction %s',
    async (outcome) => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      let enter!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const held = new Promise<void>((resolve) => { resume = resolve; });

      try {
        await db.ensureCollection('leases', { indexes: [{ path: 'group', unique: true }] });
        await db.ensureCollection('work');

        const existingLease = await db.insertOne<LeaseDoc>('leases', {
          group: 'release-group',
          owner: 'old-owner',
        });

        // Open an unrelated transaction and pause inside its callback.
        const txPromise = db.transaction(async (tx) => {
          await tx.insertOne<WorkDoc>('work', { label: 'tx-item', status: 'in-tx' });
          enter();
          await held;
          if (outcome === 'rollback') {
            throw new Error('unrelated rollback');
          }
          return 'committed';
        });

        const txAssertion = outcome === 'rollback'
          ? expect(txPromise).rejects.toThrow('unrelated rollback')
          : expect(txPromise).resolves.toBe('committed');

        await Promise.race([entered, txPromise]);

        // Issue independent mutations concurrently while the transaction is paused.
        const acquirePromise = db.insertOne<LeaseDoc>('leases', {
          group: 'acquire-group',
          owner: 'owner-a',
        });
        const releasePromise = db.deleteMany<LeaseDoc>('leases', {
          group: 'release-group',
        });

        // Neither independent write should have executed inside the open tx.
        let acquireSettled = false;
        let releaseSettled = false;
        void acquirePromise.finally(() => { acquireSettled = true; });
        void releasePromise.finally(() => { releaseSettled = true; });
        await Promise.resolve();
        await Promise.resolve();
        expect(acquireSettled).toBe(false);
        expect(releaseSettled).toBe(false);

        // Let the unrelated transaction finish.
        resume();

        const [, inserted, deletedCount] = await Promise.all([
          txAssertion,
          acquirePromise,
          releasePromise,
        ]);

        // Independent insertOne survived regardless of transaction outcome.
        expect(inserted.owner).toBe('owner-a');
        await expect(db.find<LeaseDoc>('leases', { group: 'acquire-group' }))
          .resolves.toMatchObject([{ group: 'acquire-group', owner: 'owner-a' }]);

        // Independent deleteMany took effect regardless of transaction outcome.
        expect(deletedCount).toBe(1);
        await expect(db.findById<LeaseDoc>('leases', existingLease.id)).resolves.toBeNull();

        // Operations executed inside the transaction obeyed commit/rollback atomicity.
        const txDocs = await db.find<WorkDoc>('work', { label: 'tx-item' });
        expect(txDocs).toHaveLength(outcome === 'commit' ? 1 : 0);
      } finally {
        resume();
        await db.close();
      }
    },
  );

  it.each(['rollback', 'commit'] as const)(
    'isolates insertMany, updateById, updateMany, deleteById, and bulkWrite from an unrelated transaction %s',
    async (outcome) => {
      const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
      let enter!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const held = new Promise<void>((resolve) => { resume = resolve; });

      try {
        await db.ensureCollection('work');
        const toUpdateById = await db.insertOne<WorkDoc>('work', { label: 'by-id', status: 'initial' });
        const toUpdateMany = await db.insertOne<WorkDoc>('work', { label: 'many', status: 'initial' });
        const toDeleteById = await db.insertOne<WorkDoc>('work', { label: 'del-id', status: 'initial' });

        const txPromise = db.transaction(async (tx) => {
          await tx.insertOne<WorkDoc>('work', { label: 'tx-only', status: 'in-tx' });
          enter();
          await held;
          if (outcome === 'rollback') {
            throw new Error('unrelated rollback');
          }
        });
        const txAssertion = outcome === 'rollback'
          ? expect(txPromise).rejects.toThrow('unrelated rollback')
          : expect(txPromise).resolves.toBeUndefined();

        await Promise.race([entered, txPromise]);

        const insertManyPromise = db.insertMany<WorkDoc>('work', [
          { label: 'batch-1', status: 'created' },
          { label: 'batch-2', status: 'created' },
        ]);
        const updateByIdPromise = db.updateById<WorkDoc>('work', toUpdateById.id, {
          $set: { status: 'updated-by-id' },
        });
        const updateManyPromise = db.updateMany<WorkDoc>(
          'work',
          { label: 'many' },
          { $set: { status: 'updated-many' } },
        );
        const deleteByIdPromise = db.deleteById('work', toDeleteById.id);
        const bulkWritePromise = db.bulkWrite<WorkDoc>('work', [
          { type: 'insert', doc: { label: 'bulk-inserted', status: 'created' } },
        ]);

        resume();

        const [, insertedBatch, updatedById, updatedMany, deletedById, bulkResult] = await Promise.all([
          txAssertion,
          insertManyPromise,
          updateByIdPromise,
          updateManyPromise,
          deleteByIdPromise,
          bulkWritePromise,
        ]);

        expect(insertedBatch).toHaveLength(2);
        expect(updatedById?.status).toBe('updated-by-id');
        expect(updatedMany).toBe(1);
        expect(deletedById).toBe(true);
        expect(bulkResult.inserted).toBe(1);

        await expect(db.find<WorkDoc>('work', { status: 'created' })).resolves.toHaveLength(3);
        await expect(db.findById<WorkDoc>('work', toUpdateById.id))
          .resolves.toMatchObject({ status: 'updated-by-id' });
        await expect(db.findById<WorkDoc>('work', toUpdateMany.id))
          .resolves.toMatchObject({ status: 'updated-many' });
        await expect(db.findById<WorkDoc>('work', toDeleteById.id)).resolves.toBeNull();
        await expect(db.find<WorkDoc>('work', { label: 'tx-only' }))
          .resolves.toHaveLength(outcome === 'commit' ? 1 : 0);
      } finally {
        resume();
        await db.close();
      }
    },
  );

  it('keeps all tx facade mutations atomic on rollback without deadlocking', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    try {
      await db.ensureCollection('work');
      const kept = await db.insertOne<WorkDoc>('work', { label: 'kept', status: 'initial' });
      const doomed = await db.insertOne<WorkDoc>('work', { label: 'doomed', status: 'initial' });
      const patched = await db.insertOne<WorkDoc>('work', { label: 'patched', status: 'initial' });
      const mass = await db.insertOne<WorkDoc>('work', { label: 'mass', status: 'initial' });

      await expect(
        db.transaction(async (tx) => {
          await tx.insertOne<WorkDoc>('work', { label: 'tx-one', status: 'temp' });
          await tx.insertMany<WorkDoc>('work', [
            { label: 'tx-many-1', status: 'temp' },
            { label: 'tx-many-2', status: 'temp' },
          ]);
          await tx.updateById<WorkDoc>('work', kept.id, { $set: { status: 'dirty' } });
          await tx.updateOne<WorkDoc>('work', { id: patched.id }, { $set: { status: 'dirty' } });
          await tx.updateMany<WorkDoc>('work', { id: mass.id }, { $set: { status: 'dirty' } });
          await tx.deleteById('work', doomed.id);
          await tx.deleteMany<WorkDoc>('work', { label: 'kept' });
          throw new Error('force rollback');
        }),
      ).rejects.toThrow('force rollback');

      await expect(db.find<WorkDoc>('work', { status: 'temp' })).resolves.toHaveLength(0);
      await expect(db.findById<WorkDoc>('work', kept.id)).resolves.toMatchObject({ status: 'initial' });
      await expect(db.findById<WorkDoc>('work', doomed.id)).resolves.toMatchObject({ status: 'initial' });
      await expect(db.findById<WorkDoc>('work', patched.id)).resolves.toMatchObject({ status: 'initial' });
      await expect(db.findById<WorkDoc>('work', mass.id)).resolves.toMatchObject({ status: 'initial' });
    } finally {
      await db.close();
    }
  });

  it('allows re-entrant db writes inside transaction() without deadlocking while serializing concurrent siblings', async () => {
    const db = createSqliteDocumentDatabase({ filename: ':memory:', ttlSweepIntervalMs: 0 });
    try {
      await db.ensureCollection('work');
      const events: string[] = [];
      let releaseTx!: () => void;
      const txGate = new Promise<void>((resolve) => {
        releaseTx = resolve;
      });
      let insideTxEntered!: () => void;
      const enteredTx = new Promise<void>((resolve) => {
        insideTxEntered = resolve;
      });

      const txPromise = db.transaction(async (tx) => {
        await tx.insertOne<WorkDoc>('work', { label: 'from-tx', status: 'ok' });
        await db.insertOne<WorkDoc>('work', { label: 'reentrant', status: 'ok' });
        events.push('reentrant-done');
        insideTxEntered();
        await txGate;
        events.push('tx-finishing');
      });

      await enteredTx;
      const siblingPromise = db.insertOne<WorkDoc>('work', { label: 'sibling', status: 'ok' }).then((doc) => {
        events.push('sibling-done');
        return doc;
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(events).toEqual(['reentrant-done']);

      releaseTx();
      await Promise.all([txPromise, siblingPromise]);
      expect(events).toEqual(['reentrant-done', 'tx-finishing', 'sibling-done']);
      await expect(db.find<WorkDoc>('work', {})).resolves.toHaveLength(3);
    } finally {
      await db.close();
    }
  });
});
