import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import {
  ErrorEnvelopeError,
  getCatalogEntry,
  createQuotaExceededEnvelope,
  isQuotaExceededError,
} from '@kb-labs/sdk/adapters';
import {
  SqliteDocumentDatabase,
  SqliteKVStore,
  SqliteVectorStore,
  getResolvedFilename,
  areHandlesColocated,
  utf8ByteLength,
  createCapabilityUnsupportedError,
  type QuotaTxInfo,
  type QuotaBytesFreedEvent,
} from '../index.js';
import { acquireHandle } from '../shared-handle.js';

function makeQuotaExceededError(metric: 'documentDatabase.stored_bytes' | 'kvStore.stored_bytes') {
  return new ErrorEnvelopeError(
    createQuotaExceededEnvelope({
      scopeType: 'project',
      scopeId: 'proj-1',
      resource: metric.startsWith('kvStore.') ? 'kvStore' : 'documentDatabase',
      metric,
      window: 'gauge',
      effectiveLimit: '100',
      settled: '90',
      held: '0',
      available: '10',
      resetsAt: new Date(Date.now() + 60_000).toISOString(),
      parentHealth: 'healthy',
      retryable: false,
      recoveryActions: ['delete_unused_data'],
    }),
  );
}

describe('SQLite quota co-location & capability checks', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) { await fn(); }
    }
  });

  it('returns true for areHandlesColocated ONLY when both resolve to same non-:memory: file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-coloc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const shared = join(dir, 'database', 'kb.sqlite');
    const relShared = relative(process.cwd(), shared);
    const other = join(dir, 'database', 'kv.sqlite');

    expect(areHandlesColocated(shared, shared)).toBe(true);
    expect(areHandlesColocated(shared, relShared)).toBe(true);
    expect(areHandlesColocated(shared, other)).toBe(false);
    expect(areHandlesColocated(':memory:', ':memory:')).toBe(false);
    expect(areHandlesColocated(':memory:', shared)).toBe(false);
    expect(areHandlesColocated(shared, ':memory:')).toBe(false);
    expect(areHandlesColocated('', '')).toBe(false);

    const hDoc = acquireHandle({ filename: shared });
    const hKv = acquireHandle({ filename: relShared });
    const hOther = acquireHandle({ filename: other });
    const hMem = acquireHandle({ filename: ':memory:' });
    cleanups.push(() => { hDoc.release(); hKv.release(); hOther.release(); hMem.release(); });

    expect(getResolvedFilename(hDoc)).toBe(shared);
    expect(getResolvedFilename(hMem)).toBeNull();
    expect(areHandlesColocated(hDoc, hKv)).toBe(true);
    expect(areHandlesColocated(hDoc, hOther)).toBe(false);
    expect(areHandlesColocated(hDoc, hMem)).toBe(false);
  });

  it('reports hard enforcement only for co-located file handles with pre-commit hook', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-cap-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const shared = join(dir, 'kb.sqlite');
    const distinct = join(dir, 'kv.sqlite');

    const kvColocated = new SqliteKVStore({
      filename: shared,
      docFilename: shared,
      ttlSweepIntervalMs: 0,
      beforeCommit: () => undefined,
    });
    const kvDistinct = new SqliteKVStore({
      filename: distinct,
      docFilename: shared,
      ttlSweepIntervalMs: 0,
      beforeCommit: () => undefined,
    });
    const kvMem = new SqliteKVStore({
      filename: ':memory:',
      docFilename: ':memory:',
      ttlSweepIntervalMs: 0,
      beforeCommit: () => undefined,
    });
    const docMem = new SqliteDocumentDatabase({
      filename: ':memory:',
      ttlSweepIntervalMs: 0,
      beforeCommit: () => undefined,
    });
    cleanups.push(() => kvColocated.close());
    cleanups.push(() => kvDistinct.close());
    cleanups.push(() => kvMem.close());
    cleanups.push(() => docMem.close());

    expect(kvColocated.getAccountingCapabilities()[0]).toMatchObject({
      surface: 'kvStore',
      metric: 'kvStore.stored_bytes',
      mode: 'authoritative_pre_commit',
      supportsHardEnforcement: true,
      sharedSqliteHandle: true,
    });
    expect(kvDistinct.getAccountingCapabilities()[0]).toMatchObject({
      surface: 'kvStore',
      metric: 'kvStore.stored_bytes',
      mode: 'monitored_reconciled',
      supportsHardEnforcement: false,
      sharedSqliteHandle: false,
    });
    expect(kvMem.getAccountingCapabilities()[0]).toMatchObject({
      mode: 'monitored_reconciled',
      supportsHardEnforcement: false,
      sharedSqliteHandle: false,
    });
    expect(docMem.getAccountingCapabilities()[0]).toMatchObject({
      mode: 'monitored_reconciled',
      supportsHardEnforcement: false,
    });

    const err = createCapabilityUnsupportedError(
      'kvStore.stored_bytes',
      '@kb-labs/adapters-sqlite',
      'distinct filenames',
    );
    expect(err.envelope.code).toBe('KB_QUOTA_CAPABILITY_UNSUPPORTED');
    expect(err.envelope.retryable).toBe(false);
    expect(getCatalogEntry('KB_QUOTA_CAPABILITY_UNSUPPORTED').httpStatus).toBe(400);
  });
});

describe('SQLite pre-commit BEGIN IMMEDIATE capacity enforcer', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) { await fn(); }
    }
  });

  it('rolls back document mutations cleanly when beforeCommit throws KB_QUOTA_EXCEEDED', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-doc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'kb.sqlite');

    let usedBytes = 0;
    const maxBytes = 80;
    const events: QuotaTxInfo[] = [];

    const db = new SqliteDocumentDatabase({
      filename: file,
      ttlSweepIntervalMs: 0,
      beforeCommit: (txInfo) => {
        events.push(txInfo);
        if (usedBytes + txInfo.netByteDelta > maxBytes) {
          throw makeQuotaExceededError('documentDatabase.stored_bytes');
        }
        usedBytes += txInfo.netByteDelta;
      },
    });
    cleanups.push(() => db.close());

    await db.ensureCollection('items');
    await db.ensureCollection('sys__internal');
    await db.ensureCollection('logs');
    await db.ensureCollection('quota_balances');
    await db.ensureCollection('execution_metering_events');

    // System collections are completely exempt.
    for (const sysColl of ['sys__internal', 'logs', 'quota_balances', 'execution_metering_events']) {
      await db.insertOne(sysColl, { payload: 'x'.repeat(200) });
    }
    expect(events).toHaveLength(0);
    expect(usedBytes).toBe(0);

    // insertOne within cap succeeds.
    const small = await db.insertOne<{ id: string; createdAt: number; updatedAt: number; name: string }>(
      'items',
      { name: 'alpha' },
    );
    expect(usedBytes).toBe(utf8ByteLength(JSON.stringify({ name: 'alpha' })));

    // insertOne exceeding cap rolls back with 0 bytes persisted.
    const beforeReject = usedBytes;
    await expect(db.insertOne('items', { name: 'z'.repeat(120) })).rejects.toSatisfy(isQuotaExceededError);
    expect(await db.count('items', {})).toBe(1);
    expect(usedBytes).toBe(beforeReject);

    // insertMany exceeding cap rolls back ALL docs in the batch.
    await expect(
      db.insertMany('items', [{ name: 'b1' }, { name: 'z'.repeat(120) }]),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect(await db.count('items', {})).toBe(1);

    type ItemDoc = { id: string; createdAt: number; updatedAt: number; name: string };
    // updateById exceeding cap rolls back.
    await expect(
      db.updateById<ItemDoc>('items', small.id, { $set: { name: 'z'.repeat(120) } }),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect((await db.findById<ItemDoc>('items', small.id))?.name).toBe('alpha');

    // updateOne exceeding cap rolls back.
    await expect(
      db.updateOne<ItemDoc>('items', { id: small.id }, { $set: { name: 'z'.repeat(120) } }),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect((await db.findById<ItemDoc>('items', small.id))?.name).toBe('alpha');

    // updateMany exceeding cap rolls back.
    await expect(
      db.updateMany<ItemDoc>('items', {}, { $set: { name: 'z'.repeat(120) } }),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect((await db.findById<ItemDoc>('items', small.id))?.name).toBe('alpha');

    // bulkWrite exceeding cap rolls back all ops in the batch.
    await expect(
      db.bulkWrite('items', [
        { type: 'insert', doc: { name: 'ok' } },
        { type: 'insert', doc: { name: 'z'.repeat(120) } },
      ]),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect(await db.count('items', {})).toBe(1);

    // transaction(tx) exceeding cap rolls back all writes inside the tx.
    const usedBeforeTx = usedBytes;
    await expect(
      db.transaction(async (tx) => {
        await tx.insertOne('items', { name: 'tx1' });
        await tx.insertOne('items', { name: 'z'.repeat(120) });
      }),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect(await db.count('items', {})).toBe(1);
    // Reset test gauge to reflect SQLite rollback.
    usedBytes = usedBeforeTx;
  });

  it('rolls back KV mutations cleanly, enforces exemptions, and handles all KV operations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-kv-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 'kb.sqlite');

    let usedBytes = 0;
    const maxBytes = 60;
    const ops: string[] = [];

    const kv = new SqliteKVStore({
      filename: file,
      docFilename: file,
      ttlSweepIntervalMs: 0,
      beforeCommit: (txInfo) => {
        ops.push(txInfo.operation);
        if (usedBytes + txInfo.netByteDelta > maxBytes) {
          throw makeQuotaExceededError('kvStore.stored_bytes');
        }
        usedBytes += txInfo.netByteDelta;
      },
    });
    cleanups.push(() => kv.close());

    // Exempt prefixes bypass beforeCommit.
    await kv.set('auth:session:1', 'x'.repeat(200));
    await kv.set('sys:flag', 'y'.repeat(200));
    expect(ops).toHaveLength(0);
    expect(usedBytes).toBe(0);

    // set
    await kv.set('k1', 'hello');
    expect(await kv.get('k1')).toBe('hello');
    expect(ops.at(-1)).toBe('set');

    // set exceeding cap rolls back cleanly.
    await expect(kv.set('k2', 'x'.repeat(100))).rejects.toSatisfy(isQuotaExceededError);
    expect(await kv.get('k2')).toBeNull();

    // setMany exceeding cap rolls back ALL keys in batch.
    await expect(
      kv.setMany([
        { key: 'm1', value: 'ok' },
        { key: 'm2', value: 'x'.repeat(100) },
      ]),
    ).rejects.toSatisfy(isQuotaExceededError);
    expect(await kv.get('m1')).toBeNull();
    expect(await kv.get('m2')).toBeNull();

    // setIfNotExists exceeding cap rolls back.
    await expect(kv.setIfNotExists('ne1', 'x'.repeat(100))).rejects.toSatisfy(isQuotaExceededError);
    expect(await kv.get('ne1')).toBeNull();

    // cas invokes beforeCommit and rolls back when exceeding cap.
    await expect(kv.cas('k1', 'hello', 'x'.repeat(100))).rejects.toSatisfy(isQuotaExceededError);
    expect(await kv.get('k1')).toBe('hello');
    expect(await kv.cas('k1', 'hello', 'hi')).toBe(true);
    expect(ops.at(-1)).toBe('cas');

    // incr invokes beforeCommit.
    expect(await kv.incr('counter', 5)).toBe(5);
    expect(ops.at(-1)).toBe('incr');

    // expire & persist invoke beforeCommit.
    expect(await kv.expire('k1', 10_000)).toBe(true);
    expect(ops.at(-1)).toBe('expire');
    expect(await kv.persist('k1')).toBe(true);
    expect(ops.at(-1)).toBe('persist');
  });
});

describe('SQLite TTL sweepers & unswept expired KV overwrite', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) { await fn(); }
    }
  });

  it('document sweepTTL reports exact freed bytes before deleting expired non-exempt rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-docttl-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const freedEvents: QuotaBytesFreedEvent[] = [];
    const db = new SqliteDocumentDatabase({
      filename: join(dir, 'kb.sqlite'),
      ttlSweepIntervalMs: 0,
      onBytesFreed: (ev) => { freedEvents.push(ev); },
    });
    cleanups.push(() => db.close());

    await db.ensureCollection('ephemeral', {
      indexes: [{ path: 'expiresAnchor', ttl: 50 }],
    });
    await db.ensureCollection('logs', {
      indexes: [{ path: 'expiresAnchor', ttl: 50 }],
    });

    const past = Date.now() - 1000;
    const future = Date.now() + 60_000;
    const expiredDoc = { expiresAnchor: past, text: 'hello world' };
    const expectedFreed = utf8ByteLength(JSON.stringify(expiredDoc));

    await db.insertOne('ephemeral', expiredDoc);
    await db.insertOne('ephemeral', { expiresAnchor: future, text: 'stay alive' });
    await db.insertOne('logs', { expiresAnchor: past, msg: 'exempt log' });

    const freed = db.sweepTTL();
    expect(freed).toBe(expectedFreed);
    expect(freedEvents).toEqual([
      { store: 'document', collection: 'ephemeral', bytesFreed: expectedFreed },
    ]);
    expect(await db.count('ephemeral', {})).toBe(1);
    expect(await db.count('logs', {})).toBe(0);
  });

  it('kv sweep reports exact freed bytes and excludes auth:* / sys:* prefixes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-kvttl-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const freedEvents: QuotaBytesFreedEvent[] = [];
    const kv = new SqliteKVStore({
      filename: join(dir, 'kb.sqlite'),
      ttlSweepIntervalMs: 0,
      onBytesFreed: (ev) => { freedEvents.push(ev); },
    });
    cleanups.push(() => kv.close());

    const val = 'é'.repeat(20); // multi-byte UTF-8
    const expectedFreed = utf8ByteLength(JSON.stringify(val));

    await kv.set('user:exp', val, { ttlMs: 25 });
    await kv.set('auth:exp', 'secret', { ttlMs: 25 });
    await kv.set('sys:exp', 'internal', { ttlMs: 25 });
    await kv.set('user:live', 'keep', { ttlMs: 60_000 });

    await new Promise((r) => { setTimeout(r, 50); });

    const freed = await kv.sweep();
    expect(freed).toBe(expectedFreed);
    expect(freedEvents).toEqual([{ store: 'kv', bytesFreed: expectedFreed }]);
    expect(await kv.get('user:live')).toBe('keep');
  });

  it('overwriting an unswept expired KV row subtracts expiredOldBytes + adds newBytes without double-subtract', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-quota-kv-exp-overwrite-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    let gauge = 0;
    const freedEvents: QuotaBytesFreedEvent[] = [];
    const kv = new SqliteKVStore({
      filename: join(dir, 'kb.sqlite'),
      ttlSweepIntervalMs: 0,
      beforeCommit: (txInfo) => {
        gauge += txInfo.netByteDelta;
      },
      onBytesFreed: (ev) => {
        freedEvents.push(ev);
        gauge -= ev.bytesFreed;
      },
    });
    cleanups.push(() => kv.close());

    const oldVal = 'A'.repeat(98); // JSON encoded = 100 bytes
    const newVal = 'B'.repeat(38); // JSON encoded = 40 bytes
    const oldBytes = utf8ByteLength(JSON.stringify(oldVal));
    const newBytes = utf8ByteLength(JSON.stringify(newVal));
    expect(oldBytes).toBe(100);
    expect(newBytes).toBe(40);

    await kv.set('session:1', oldVal, { ttlMs: 25 });
    expect(gauge).toBe(100);

    // Wait for expiry WITHOUT running sweep().
    await new Promise((r) => { setTimeout(r, 50); });

    // Overwrite expired unswept key: delta must be 40 - 100 = -60, gauge = 40.
    await kv.set('session:1', newVal, { ttlMs: 60_000 });
    expect(gauge).toBe(40);

    // Subsequent sweep MUST NOT double-subtract the expired 100 bytes.
    const freed = await kv.sweep();
    expect(freed).toBe(0);
    expect(freedEvents).toHaveLength(0);
    expect(gauge).toBe(40);

    // Also verify setIfNotExists reclaiming an expired unswept row.
    await kv.set('session:2', oldVal, { ttlMs: 25 });
    expect(gauge).toBe(140);
    await new Promise((r) => { setTimeout(r, 50); });
    const reclaimed = await kv.setIfNotExists('session:2', newVal, { ttlMs: 60_000 });
    expect(reclaimed).toBe(true);
    expect(gauge).toBe(80);
    expect(await kv.sweep()).toBe(0);
    expect(gauge).toBe(80);
  });
});

describe('SqliteVectorStore metadata-only counts', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) { await fn(); }
    }
  });

  it('countExistingIds and countByNamespacePrefix return exact counts without loading vectors', async () => {
    const store = new SqliteVectorStore({ filename: ':memory:' });
    cleanups.push(() => store.close());

    await store.upsert(
      [
        { id: 'v1', vector: [1, 0, 0] },
        { id: 'v2', vector: [0, 1, 0] },
        { id: 'v3', vector: [0, 0, 1] },
      ],
      'proj:a:docs',
    );
    await store.upsert([{ id: 'v1', vector: [1, 1, 0] }], 'proj:a:code');
    await store.upsert([{ id: 'v1', vector: [1, 0, 1] }], 'proj:b:docs');
    await store.upsert([{ id: 'special', vector: [0, 1, 1] }], 'proj_x:a');

    // Exact existing ID count (deduplicating input IDs and ignoring missing).
    expect(await store.countExistingIds('proj:a:docs', [])).toBe(0);
    expect(await store.countExistingIds('proj:a:docs', ['v1', 'v1', 'v3', 'missing'])).toBe(2);
    expect(await store.countExistingIds('proj:b:docs', ['v2'])).toBe(0);

    // Chunk boundary (> 500 IDs).
    const bigIds = Array.from({ length: 650 }, (_, i) => (i === 10 ? 'v1' : i === 610 ? 'v2' : `miss-${i}`));
    expect(await store.countExistingIds('proj:a:docs', bigIds)).toBe(2);

    // Prefix counts (case-sensitive and LIKE-escaped).
    expect(await store.countByNamespacePrefix('proj:a:')).toBe(4);
    expect(await store.countByNamespacePrefix('proj:')).toBe(5);
    expect(await store.countByNamespacePrefix('proj_')).toBe(1);
    expect(await store.countByNamespacePrefix('PROJ:')).toBe(0);
    expect(await store.countByNamespacePrefix('')).toBe(6);
  });
});
