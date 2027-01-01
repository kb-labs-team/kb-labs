/**
 * 100,000-operation randomized property conservation test over an indexed
 * transactional `IDocumentDatabase` contract double (zero `@kb-labs/shared-testing`
 * imports inside `core/*`).
 *
 * Verifies ADR-0075 (Rev 10) invariants:
 *   1. Exact `femto_usd` conservation (0 drift across settled, carry, held, debt)
 *   2. `heldFemto >= 0n`, `0n <= fractionalCarryFemto < 1_000_000n`, `debt >= 0n`
 *   3. Non-negative receipt floor (`KB_QUOTA_INVALID_CORRECTION` with 0 mutation)
 *   4. Debt-first reversal on downward signed corrections
 *   5. `resetGeneration` isolation (gen-G calls never contaminate gen-G+1 or its alerts)
 *   6. `activeAttemptEpoch` late-callback discard
 *   7. `expired_unstarted` late usage writes `quota_incidents` anomaly without mutating balances
 *   8. `meteringOutboxMode: 'disabled'` emits 0 metering rows
 */

import { describe, expect, it } from 'vitest';
import type {
  BaseDocument,
  BulkOp,
  BulkResult,
  DocumentFilter,
  DocumentUpdate,
  EnsureCollectionOpts,
  FilterOperators,
  FindOptions,
  IDocumentDatabase,
  IDocumentTransaction,
  ProjectOpts,
  SignalOpts,
} from '../../adapters/database.js';
import {
  FEMTO_PER_NANO,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  isQuotaExceededError,
  type BillingContext,
  type QuotaBalanceRecord,
  type QuotaIncidentRecord,
  type QuotaThresholdStateRecord,
} from '../index.js';

function matchValue(value: unknown, expectation: unknown): boolean {
  if (expectation === null || expectation === undefined || typeof expectation !== 'object') {
    return value === expectation;
  }
  const ops = expectation as FilterOperators<unknown>;
  if ('$eq' in ops && value !== ops.$eq) { return false; }
  if ('$ne' in ops && value === ops.$ne) { return false; }
  if ('$lte' in ops && ops.$lte !== undefined && !((value as number) <= (ops.$lte as number))) { return false; }
  if ('$lt' in ops && ops.$lt !== undefined && !((value as number) < (ops.$lt as number))) { return false; }
  if ('$gte' in ops && ops.$gte !== undefined && !((value as number) >= (ops.$gte as number))) { return false; }
  if ('$gt' in ops && ops.$gt !== undefined && !((value as number) > (ops.$gt as number))) { return false; }
  return true;
}

function matchDoc<T extends BaseDocument>(doc: T, filter: DocumentFilter<T>): boolean {
  const rec = doc as unknown as Record<string, unknown>;
  for (const key of Object.keys(filter)) {
    if (key === '$and' || key === '$or') { continue; }
    if (!matchValue(rec[key], (filter as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}

function applyDocUpdate<T extends BaseDocument>(doc: T, update: DocumentUpdate<T>): T {
  const next = { ...doc } as Record<string, unknown>;
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      next[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete next[k];
    }
  }
  next.updatedAt = 0;
  return next as T;
}

/**
 * Fast O(1)-keyed undo-log transactional `IDocumentDatabase` test double for
 * executing 100,000+ real `QuotaGovernanceEngine` ops in seconds.
 */
class IndexedTransactionalDocDB implements IDocumentDatabase {
  private seq = 0;
  private readonly cols = new Map<string, Map<string, BaseDocument>>();
  private readonly keyIndexes = new Map<string, Map<string, string>>();
  private readonly keyFields: Record<string, string> = {
    [QUOTA_COLLECTIONS.policies]: 'policyId',
    [QUOTA_COLLECTIONS.policyRevisions]: 'revisionKey',
    [QUOTA_COLLECTIONS.balances]: 'balanceId',
    [QUOTA_COLLECTIONS.reservations]: 'reservationId',
    [QUOTA_COLLECTIONS.usageReceipts]: 'receiptId',
    [QUOTA_COLLECTIONS.thresholdStates]: 'thresholdStateKey',
  };
  private readonly appendOnly = new Set<string>([
    QUOTA_COLLECTIONS.ledgerEvents,
    QUOTA_COLLECTIONS.alertOutbox,
    QUOTA_COLLECTIONS.incidents,
    QUOTA_COLLECTIONS.meteringOutbox,
  ]);

  private getCol(name: string): Map<string, BaseDocument> {
    let m = this.cols.get(name);
    if (!m) {
      m = new Map();
      this.cols.set(name, m);
    }
    return m;
  }

  private getIdx(name: string): Map<string, string> | undefined {
    const field = this.keyFields[name];
    if (!field) { return undefined; }
    let idx = this.keyIndexes.get(name);
    if (!idx) {
      idx = new Map();
      this.keyIndexes.set(name, idx);
    }
    return idx;
  }

  async ensureCollection(name: string, _opts?: EnsureCollectionOpts): Promise<void> {
    this.getCol(name);
    this.getIdx(name);
  }

  async find<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
    options?: FindOptions & ProjectOpts<T, P> & SignalOpts,
  ): Promise<P[]> {
    const col = this.getCol(collection);
    const keyField = this.keyFields[collection];
    const f = filter as Record<string, unknown>;
    if (keyField && typeof f[keyField] === 'string') {
      const id = this.getIdx(collection)?.get(f[keyField] as string);
      if (!id) { return []; }
      const doc = col.get(id) as T | undefined;
      if (!doc || !matchDoc(doc, filter)) { return []; }
      return [doc as unknown as P];
    }
    if (this.appendOnly.has(collection) && Object.keys(f).length > 0) {
      // Avoid scanning 100k+ ledger rows during property fuzz; final audit inspects raw counts.
      const out: P[] = [];
      for (const doc of col.values()) {
        if (matchDoc(doc as T, filter)) {
          out.push(doc as unknown as P);
          if (options?.limit && out.length >= options.limit) { break; }
        }
      }
      return out;
    }
    const out: P[] = [];
    for (const doc of col.values()) {
      if (matchDoc(doc as T, filter)) {
        out.push(doc as unknown as P);
        if (options?.limit && out.length >= options.limit) { break; }
      }
    }
    return out;
  }

  findStream<T extends BaseDocument, P = T>(
    collection: string,
    filter: DocumentFilter<T>,
  ): AsyncIterable<P> {
    const loadItems = () => this.find<T, P>(collection, filter);
    return {
      async *[Symbol.asyncIterator]() {
        const items = await loadItems();
        for (const item of items) { yield item; }
      },
    };
  }

  async findById<T extends BaseDocument>(collection: string, id: string): Promise<T | null> {
    return (this.getCol(collection).get(id) as T | undefined) ?? null;
  }

  async count<T extends BaseDocument>(collection: string, filter: DocumentFilter<T>): Promise<number> {
    if (Object.keys(filter).length === 0) {
      return this.getCol(collection).size;
    }
    return (await this.find(collection, filter)).length;
  }

  private recordUndo(
    undo: Array<() => void> | null,
    collection: string,
    id: string,
    prev: BaseDocument | undefined,
  ): void {
    if (!undo) { return; }
    undo.push(() => {
      const col = this.getCol(collection);
      const idx = this.getIdx(collection);
      const keyField = this.keyFields[collection];
      const cur = col.get(id);
      if (cur && idx && keyField) {
        idx.delete((cur as unknown as Record<string, unknown>)[keyField] as string);
      }
      if (prev) {
        col.set(id, prev);
        if (idx && keyField) {
          idx.set((prev as unknown as Record<string, unknown>)[keyField] as string, id);
        }
      } else {
        col.delete(id);
      }
    });
  }

  private makeTx(undo: Array<() => void> | null): IDocumentTransaction {
    return {
      find: this.find.bind(this),
      findById: this.findById.bind(this),
      count: this.count.bind(this),
      insertOne: async <T extends BaseDocument>(
        collection: string,
        doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
      ): Promise<T> => {
        const id = `d${++this.seq}`;
        const full = { ...(doc as object), id, createdAt: 0, updatedAt: 0 } as T;
        this.recordUndo(undo, collection, id, undefined);
        this.getCol(collection).set(id, full);
        const keyField = this.keyFields[collection];
        const idx = this.getIdx(collection);
        if (keyField && idx) {
          idx.set((full as unknown as Record<string, unknown>)[keyField] as string, id);
        }
        return full;
      },
      insertMany: async <T extends BaseDocument>(
        collection: string,
        docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
      ): Promise<T[]> => {
        const out: T[] = [];
        for (const d of docs) {
          out.push(await this.makeTx(undo).insertOne<T>(collection, d));
        }
        return out;
      },
      updateOne: async <T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        update: DocumentUpdate<T>,
      ): Promise<T | null> => {
        const matches = await this.find<T>(collection, filter, { limit: 1 });
        const existing = matches[0];
        if (!existing) { return null; }
        this.recordUndo(undo, collection, existing.id, existing);
        const next = applyDocUpdate(existing, update);
        this.getCol(collection).set(existing.id, next);
        return next;
      },
      updateMany: async <T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
        update: DocumentUpdate<T>,
      ): Promise<number> => {
        const matches = await this.find<T>(collection, filter);
        for (const m of matches) {
          this.recordUndo(undo, collection, m.id, m);
          this.getCol(collection).set(m.id, applyDocUpdate(m, update));
        }
        return matches.length;
      },
      updateById: async <T extends BaseDocument>(
        collection: string,
        id: string,
        update: DocumentUpdate<T>,
      ): Promise<T | null> => {
        const existing = this.getCol(collection).get(id) as T | undefined;
        if (!existing) { return null; }
        this.recordUndo(undo, collection, id, existing);
        const next = applyDocUpdate(existing, update);
        this.getCol(collection).set(id, next);
        return next;
      },
      deleteMany: async <T extends BaseDocument>(
        collection: string,
        filter: DocumentFilter<T>,
      ): Promise<number> => {
        const matches = await this.find<T>(collection, filter);
        for (const m of matches) {
          this.recordUndo(undo, collection, m.id, m);
          this.getCol(collection).delete(m.id);
        }
        return matches.length;
      },
      deleteById: async (collection: string, id: string): Promise<boolean> => {
        const existing = this.getCol(collection).get(id);
        if (!existing) { return false; }
        this.recordUndo(undo, collection, id, existing);
        this.getCol(collection).delete(id);
        return true;
      },
    };
  }

  async insertOne<T extends BaseDocument>(
    collection: string,
    doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<T> {
    return this.makeTx(null).insertOne<T>(collection, doc);
  }
  async insertMany<T extends BaseDocument>(
    collection: string,
    docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<T[]> {
    return this.makeTx(null).insertMany<T>(collection, docs);
  }
  async updateOne<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
  ): Promise<T | null> {
    return this.makeTx(null).updateOne<T>(collection, filter, update);
  }
  async updateMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
    update: DocumentUpdate<T>,
  ): Promise<number> {
    return this.makeTx(null).updateMany<T>(collection, filter, update);
  }
  async updateById<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
  ): Promise<T | null> {
    return this.makeTx(null).updateById<T>(collection, id, update);
  }
  async deleteMany<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
  ): Promise<number> {
    return this.makeTx(null).deleteMany<T>(collection, filter);
  }
  async deleteById(collection: string, id: string): Promise<boolean> {
    return this.makeTx(null).deleteById(collection, id);
  }
  async bulkWrite<T extends BaseDocument>(_col: string, _ops: Array<BulkOp<T>>): Promise<BulkResult> {
    throw new Error('not needed');
  }
  async transaction<T>(fn: (tx: IDocumentTransaction) => Promise<T>): Promise<T> {
    const undo: Array<() => void> = [];
    try {
      return await fn(this.makeTx(undo));
    } catch (err) {
      for (let i = undo.length - 1; i >= 0; i--) {
        undo[i]!();
      }
      throw err;
    }
  }
  async ping(): Promise<{ ok: boolean; latencyMs: number }> {
    return { ok: true, latencyMs: 0 };
  }
  async close(): Promise<void> {}
}

/** Deterministic xorshift32 PRNG for reproducible fuzz runs. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
}

describe('financial conservation property test (100,000 randomized ops)', () => {
  it('maintains exact femto_usd conservation with 0 drift across 100,000 randomized ops', async () => {
    const docs = new IndexedTransactionalDocDB();
    let nowMs = Date.UTC(2027, 0, 15, 10, 0, 0);
    const engine = new QuotaGovernanceEngine({
      docs,
      now: () => nowMs,
      meteringOutboxMode: 'disabled',
    });

    const limitNano = 1_000_000_000_000n; // $1000
    const policy = await engine.upsertPolicy({
      installationId: 'inst-fuzz',
      tenantId: 'ten-fuzz',
      projectId: 'prj-fuzz',
      scopeType: 'user',
      scopeId: 'usr-fuzz',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'calendar_month',
      mode: 'hard',
      limitCanonical: limitNano.toString(),
      thresholdsPct: [50, 80, 100],
      nowMs,
    });

    const baseBilling: BillingContext = {
      installationId: 'inst-fuzz',
      mode: 'secured',
      tenantId: 'ten-fuzz',
      projectId: 'prj-fuzz',
      subjectKind: 'user',
      subjectId: 'usr-fuzz',
      credentialKind: 'session',
      credentialId: 'cred-fuzz',
      executingPluginId: 'agents',
      executionId: 'exec-fuzz',
      operationId: 'op-0',
      fundingClass: 'caller',
      settlementOwner: true,
    };

    interface ShadowReservation {
      id: string;
      balanceId: string;
      state: 'reserved' | 'dispatched' | 'pending_reconciliation';
      ownerEpoch: number;
      attemptEpoch: number;
      hold: bigint;
      leaseExpiresAtMs: number;
    }
    interface ShadowReceipt {
      id: string;
      balanceId: string;
      held: bigint;
      settled: bigint;
      overage: bigint;
      epoch: number;
      applied: Set<string>;
    }

    const activeRes: ShadowReservation[] = [];
    const receipts: ShadowReceipt[] = [];
    const expectedBaseSettledByBal = new Map<string, bigint>();
    const expectedDebtByBal = new Map<string, bigint>();
    const expectedHeldByBal = new Map<string, bigint>();
    const add = (map: Map<string, bigint>, k: string, delta: bigint) => {
      map.set(k, (map.get(k) ?? 0n) + delta);
    };

    const rng = makeRng(0x0ad0075);
    const TOTAL_OPS = 100_000;
    let opsExecuted = 0;

    for (let i = 0; opsExecuted < TOTAL_OPS; i++) {
      nowMs += 10;
      const roll = rng();

      if (roll < 0.30 || (activeRes.length === 0 && receipts.length === 0)) {
        // Reserve with fractional femto_usd hold (including sub-nano fractions).
        const hold = BigInt(Math.floor(rng() * 50_000_000) + 1);
        try {
          const r = await engine.admitAndReserve({
            billing: { ...baseBilling, operationId: `op-${i}` },
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            requestedHoldFemto: hold,
            pricingRevision: 'p1',
            nowMs,
          });
          const res = r.reservation!;
          const balId = res.allocations[0]!.balanceId;
          activeRes.push({
            id: res.reservationId,
            balanceId: balId,
            state: 'reserved',
            ownerEpoch: res.ownerEpoch,
            attemptEpoch: res.activeAttemptEpoch,
            hold,
            leaseExpiresAtMs: res.leaseExpiresAtMs,
          });
          add(expectedHeldByBal, balId, hold);
        } catch (err) {
          expect(isQuotaExceededError(err)).toBe(true);
        }
        opsExecuted++;
      } else if (roll < 0.50 && activeRes.length > 0) {
        // Dispatch (or authorized retry bumping activeAttemptEpoch).
        const idx = Math.floor(rng() * activeRes.length);
        const target = activeRes[idx]!;
        if (target.state === 'reserved') {
          if (nowMs >= target.leaseExpiresAtMs) {
            await expect(
              engine.authorizeDispatchAttempt({
                reservationId: target.id,
                expectedOwnerEpoch: target.ownerEpoch,
                expectedAttemptEpoch: target.attemptEpoch,
                nowMs,
              }),
            ).rejects.toMatchObject({
              envelope: { code: 'KB_AUTH_REQUIRED' },
            });
            add(expectedHeldByBal, target.balanceId, -target.hold);
            activeRes.splice(idx, 1);
          } else {
            const d = await engine.authorizeDispatchAttempt({
              reservationId: target.id,
              expectedOwnerEpoch: target.ownerEpoch,
              expectedAttemptEpoch: target.attemptEpoch,
              nowMs,
            });
            target.state = 'dispatched';
            target.ownerEpoch = d.ownerEpoch;
            target.attemptEpoch = d.activeAttemptEpoch;
          }
          opsExecuted++;
        } else if (target.state === 'dispatched') {
          if (nowMs >= target.leaseExpiresAtMs) {
            await expect(
              engine.authorizeDispatchAttempt({
                reservationId: target.id,
                expectedOwnerEpoch: target.ownerEpoch,
                expectedAttemptEpoch: target.attemptEpoch,
                isRetry: true,
                nowMs,
              }),
            ).rejects.toMatchObject({
              envelope: { code: 'KB_AUTH_REQUIRED' },
            });
          } else {
            const d = await engine.authorizeDispatchAttempt({
              reservationId: target.id,
              expectedOwnerEpoch: target.ownerEpoch,
              expectedAttemptEpoch: target.attemptEpoch,
              isRetry: true,
              nowMs,
            });
            target.ownerEpoch = d.ownerEpoch;
            target.attemptEpoch = d.activeAttemptEpoch;
          }
          opsExecuted++;
        }
      } else if (roll < 0.72 && activeRes.length > 0) {
        // Settle (25% chance to trigger pricing mismatch overage > hold!).
        const idx = Math.floor(rng() * activeRes.length);
        const target = activeRes[idx]!;
        if (target.state === 'dispatched' || target.state === 'pending_reconciliation') {
          // Periodically fire a stale superseded callback and verify zero mutation.
          if (target.attemptEpoch > 1 && rng() < 0.15) {
            const stale = await engine.settleReservation({
              reservationId: target.id,
              expectedState: target.state,
              expectedOwnerEpoch: target.ownerEpoch,
              expectedAttemptEpoch: target.attemptEpoch - 1,
              settledFemto: 123_456n,
              nowMs,
            });
            expect(stale.status).toBe('stale_callback_discarded');
          }

          const overrun = rng() < 0.25;
          const settledFemto = overrun
            ? target.hold + BigInt(Math.floor(rng() * 10_000_000) + 1)
            : BigInt(Math.floor(rng() * Number(target.hold)));
          const s = await engine.settleReservation({
            reservationId: target.id,
            expectedState: target.state,
            expectedOwnerEpoch: target.ownerEpoch,
            expectedAttemptEpoch: target.attemptEpoch,
            settledFemto,
            nowMs,
          });
          expect(s.status).toBe('settled');
          if (s.status === 'settled') {
            const base = settledFemto > target.hold ? target.hold : settledFemto;
            const ov = settledFemto > target.hold ? settledFemto - target.hold : 0n;
            add(expectedHeldByBal, target.balanceId, -target.hold);
            add(expectedBaseSettledByBal, target.balanceId, base);
            add(expectedDebtByBal, target.balanceId, ov);
            receipts.push({
              id: s.receipt.receiptId,
              balanceId: target.balanceId,
              held: target.hold,
              settled: base,
              overage: ov,
              epoch: 0,
              applied: new Set(),
            });
            // Bound memory for 100k fuzz run.
            if (receipts.length > 500) {
              receipts.shift();
            }
          }
          activeRes.splice(idx, 1);
          opsExecuted++;
        }
      } else if (roll < 0.80 && activeRes.length > 0) {
        // Release zero liability.
        const idx = Math.floor(rng() * activeRes.length);
        const target = activeRes[idx]!;
        if (target.state === 'reserved' || target.state === 'dispatched') {
          const rel = await engine.releaseZeroLiability(
            target.id,
            target.attemptEpoch,
            'confirmed_zero_liability',
            nowMs,
          );
          expect(rel?.state).toBe('released');
          add(expectedHeldByBal, target.balanceId, -target.hold);
          activeRes.splice(idx, 1);
          opsExecuted++;
        }
      } else if (roll < 0.84 && activeRes.length > 0) {
        // Pending reconciliation (retains full heldFemto).
        const idx = Math.floor(rng() * activeRes.length);
        const target = activeRes[idx]!;
        if (target.state === 'dispatched') {
          const moved = await engine.markPendingReconciliation(
            target.id,
            target.attemptEpoch,
            'ambiguous_timeout',
            nowMs,
          );
          expect(moved?.state).toBe('pending_reconciliation');
          target.state = 'pending_reconciliation';
          target.ownerEpoch = moved!.ownerEpoch;
          opsExecuted++;
        }
      } else if (receipts.length > 0) {
        // Signed receipt correction (tests debt-first reversal, idempotency, & negative floor rejection).
        const rec = receipts[Math.floor(rng() * receipts.length)]!;
        const currentTotal = rec.settled + rec.overage;
        const choice = rng();
        let delta: bigint;
        if (choice < 0.2) {
          // Deliberately try to refund more than the receipt total (must fail with 0 mutation!).
          delta = -(currentTotal + BigInt(Math.floor(rng() * 5_000_000) + 1));
        } else if (choice < 0.7) {
          // Valid downward correction (often reverses debt first!).
          delta = -BigInt(Math.floor(rng() * (Number(currentTotal) + 1)));
        } else {
          // Upward correction (may push over held ceiling into debt).
          delta = BigInt(Math.floor(rng() * 20_000_000) + 1);
        }
        const corrId = `corr-${i}`;
        if (currentTotal + delta < 0n) {
          await expect(
            engine.applyReceiptCorrection({
              receiptId: rec.id,
              correctionId: corrId,
              expectedCorrectionEpoch: rec.epoch,
              signedDeltaFemto: delta,
              reason: 'invalid_negative_floor',
              nowMs,
            }),
          ).rejects.toMatchObject({
            envelope: { code: 'KB_QUOTA_INVALID_CORRECTION' },
          });
        } else {
          const res = await engine.applyReceiptCorrection({
            receiptId: rec.id,
            correctionId: corrId,
            expectedCorrectionEpoch: rec.epoch,
            signedDeltaFemto: delta,
            reason: 'fuzz_adjustment',
            nowMs,
          });
          expect(res.status).toBe('applied');
          // Verify debt-first reversal & shadow model match!
          if (delta < 0n) {
            const reduction = -delta;
            const rev = reduction <= rec.overage ? reduction : rec.overage;
            const settledRed = reduction - rev;
            expect(res.overageReversalFemto).toBe(rev);
            expect(res.settledDeltaFemto).toBe(-settledRed);
            rec.overage -= rev;
            rec.settled -= settledRed;
            add(expectedDebtByBal, rec.balanceId, -rev);
            add(expectedBaseSettledByBal, rec.balanceId, -settledRed);
          } else if (delta > 0n) {
            const headroom = rec.held > rec.settled ? rec.held - rec.settled : 0n;
            const baseAdd = delta <= headroom ? delta : headroom;
            const ovAdd = delta - baseAdd;
            expect(res.settledDeltaFemto).toBe(baseAdd);
            expect(res.overageAddedFemto).toBe(ovAdd);
            rec.settled += baseAdd;
            rec.overage += ovAdd;
            add(expectedBaseSettledByBal, rec.balanceId, baseAdd);
            add(expectedDebtByBal, rec.balanceId, ovAdd);
          }
          rec.epoch += 1;
          rec.applied.add(corrId);

          // Replay same correctionId -> idempotent 0 mutation!
          if (rng() < 0.05) {
            const dup = await engine.applyReceiptCorrection({
              receiptId: rec.id,
              correctionId: corrId,
              expectedCorrectionEpoch: rec.epoch - 1,
              signedDeltaFemto: delta,
              reason: 'duplicate_replay',
              nowMs,
            });
            expect(dup.status).toBe('already_applied');
          }
        }
        opsExecuted++;
      }

      // Periodically verify exact balance conservation mid-flight!
      if (opsExecuted > 0 && opsExecuted % 25_000 === 0) {
        const balances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {});
        for (const b of balances) {
          const settledNano = BigInt(b.settledNano);
          const carry = BigInt(b.fractionalCarryFemto);
          const held = BigInt(b.heldFemto);
          const debt = BigInt(b.providerMismatchDebtFemto);
          expect(carry >= 0n && carry < FEMTO_PER_NANO).toBe(true);
          expect(held >= 0n).toBe(true);
          expect(debt >= 0n).toBe(true);
          expect(settledNano * FEMTO_PER_NANO + carry).toBe(
            expectedBaseSettledByBal.get(b.balanceId) ?? 0n,
          );
          expect(debt).toBe(expectedDebtByBal.get(b.balanceId) ?? 0n);
          expect(held).toBe(expectedHeldByBal.get(b.balanceId) ?? 0n);
        }
      }
    }

    expect(opsExecuted).toBe(TOTAL_OPS);
    expect(await docs.count(QUOTA_COLLECTIONS.meteringOutbox, {})).toBe(0);

    // Final exact conservation check across every balance row.
    const finalBalances = await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {});
    for (const b of finalBalances) {
      const settledNano = BigInt(b.settledNano);
      const carry = BigInt(b.fractionalCarryFemto);
      const held = BigInt(b.heldFemto);
      const debt = BigInt(b.providerMismatchDebtFemto);
      expect(carry >= 0n && carry < FEMTO_PER_NANO).toBe(true);
      expect(held >= 0n).toBe(true);
      expect(debt >= 0n).toBe(true);
      expect(settledNano * FEMTO_PER_NANO + carry).toBe(
        expectedBaseSettledByBal.get(b.balanceId) ?? 0n,
      );
      expect(debt).toBe(expectedDebtByBal.get(b.balanceId) ?? 0n);
      expect(held).toBe(expectedHeldByBal.get(b.balanceId) ?? 0n);
    }

    // Also validate resetGeneration isolation & expired_unstarted anomaly on same engine.
    const beforeReset = await engine.admitAndReserve({
      billing: { ...baseBilling, operationId: 'pre-reset-op' },
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 1_000_000_000n,
      pricingRevision: 'p1',
      nowMs,
    });
    const dPre = await engine.authorizeDispatchAttempt({
      reservationId: beforeReset.reservation!.reservationId,
      expectedOwnerEpoch: 0,
      nowMs,
    });

    const gen1Bal = await engine.resetWindow({
      policyId: policy.policyId,
      actorId: 'admin',
      nowMs: nowMs + 1000,
    });
    expect(gen1Bal.resetGeneration).toBe(1);

    // Settle the pre-reset (gen 0) call -> must land in gen 0 and NEVER touch gen 1 or gen 1 thresholds!
    await engine.settleReservation({
      reservationId: dPre.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: dPre.ownerEpoch,
      expectedAttemptEpoch: dPre.activeAttemptEpoch,
      settledFemto: 1_000_000_000n,
      nowMs: nowMs + 2000,
    });
    const freshGen1 = (
      await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        balanceId: gen1Bal.balanceId,
      })
    )[0]!;
    expect(freshGen1.settledNano).toBe('0');
    expect(freshGen1.heldFemto).toBe('0');
    const gen1Thresholds = (
      await docs.find<QuotaThresholdStateRecord>(QUOTA_COLLECTIONS.thresholdStates, {})
    ).filter((t) => t.resetGeneration === 1);
    expect(gen1Thresholds).toHaveLength(0);

    // Expired unstarted + late usage -> writes reconciliation_anomaly incident without mutating balance!
    const expRes = await engine.admitAndReserve({
      billing: { ...baseBilling, operationId: 'exp-op' },
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: 500_000_000n,
      pricingRevision: 'p1',
      leaseMs: 100,
      nowMs: nowMs + 3000,
    });
    const sweep = await engine.sweepExpiredLeases(nowMs + 5000);
    expect(sweep.expiredUnstarted).toContain(expRes.reservation!.reservationId);

    const anomaly = await engine.settleReservation({
      reservationId: expRes.reservation!.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: 1,
      expectedAttemptEpoch: 1,
      settledFemto: 500_000_000n,
      nowMs: nowMs + 6000,
    });
    expect(anomaly.status).toBe('reconciliation_anomaly');
    const incidents = await docs.find<QuotaIncidentRecord>(QUOTA_COLLECTIONS.incidents, {
      kind: 'reconciliation_anomaly',
    });
    expect(incidents.length).toBeGreaterThanOrEqual(1);
    const afterAnomalyGen1 = (
      await docs.find<QuotaBalanceRecord>(QUOTA_COLLECTIONS.balances, {
        balanceId: gen1Bal.balanceId,
      })
    )[0]!;
    expect(afterAnomalyGen1.settledNano).toBe('0');
    expect(afterAnomalyGen1.providerMismatchDebtFemto).toBe('0');
  }, 60_000);
});
