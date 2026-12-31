/**
 * Real SQLite-backed integration tests for declarative `retention.rules` (`expiresAt`),
 * transactional `append(record, { tx })`, cursor pagination past 2,000 rows,
 * and single-owner batched cleanup in DocumentLogPersistence.
 *
 * ZERO mocked databases or logger fakes.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSqliteDocumentDatabase } from '@kb-labs/adapters-sqlite';
import type { IDocumentDatabase, IDocumentTransaction, LogRecord } from '@kb-labs/sdk/adapters';
import { DocumentLogPersistence } from '../index.js';

type TransactionalLogPersistence = DocumentLogPersistence & {
  append?: (record: LogRecord, options?: { tx?: IDocumentTransaction }) => Promise<void>;
  runRetentionOnce?: (now?: number) => Promise<number>;
  queryCursor?: (
    query: Record<string, unknown>,
    options?: { limit?: number; cursor?: string },
  ) => Promise<{ logs: LogRecord[]; nextCursor?: string; hasMore: boolean }>;
};

const makeRecord = (over: Partial<LogRecord>): LogRecord => ({
  id: over.id ?? `log-${Math.random().toString(36).slice(2)}`,
  timestamp: over.timestamp ?? Date.now(),
  level: over.level ?? 'info',
  message: over.message ?? 'msg',
  fields: over.fields ?? {},
  source: over.source ?? 'gateway',
});

describe('DocumentLogPersistence retention.rules, transactional append, and cursor pagination (real SQLite)', () => {
  let tempDir: string;
  let dbPath: string;
  let docs: IDocumentDatabase;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kb-log-doc-audit-'));
    dbPath = join(tempDir, 'kb.sqlite');
    docs = createSqliteDocumentDatabase({ filename: dbPath, ttlSweepIntervalMs: 0 });
  });

  afterEach(async () => {
    await docs.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  // case: S-479.9
  it('computes expiresAt via first-match-wins retention.rules so short info TTL never deletes auth/rbac info events', async () => {
    const now = Date.now();
    const persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs',
      batchSize: 100,
      flushInterval: 60_000,
      retention: {
        cleanupIntervalMs: 60_000,
        rules: [
          { match: { event: ['auth.*', 'rbac.*'] }, maxAgeMs: 90 * 24 * 60 * 60 * 1000, immediateFlush: true },
          { match: { level: ['info'] }, maxAgeMs: 30 * 60 * 1000 },
        ],
      } as never,
    }) as TransactionalLogPersistence;

    try {
      await persistence.write(makeRecord({
        id: 'audit-login-old',
        timestamp: now - 2 * 60 * 60 * 1000, // 2h ago (older than info 30m TTL)
        level: 'info',
        message: 'auth.login',
        fields: { origin: 'platform', event: 'auth.login', tenantId: 'tenant-a', actorId: 'usr-1' },
      }));
      await persistence.write(makeRecord({
        id: 'ordinary-info-old',
        timestamp: now - 2 * 60 * 60 * 1000, // 2h ago
        level: 'info',
        message: 'routine get',
        fields: { origin: 'platform', tenantId: 'tenant-a' },
      }));

      await persistence.close();

      // Re-open against the exact same SQLite file to verify durability and retention rules.
      const reopened = new DocumentLogPersistence({
        documentDatabase: docs,
        collection: 'logs',
        batchSize: 100,
        flushInterval: 60_000,
        retention: {
          cleanupIntervalMs: 60_000,
          rules: [
            { match: { event: ['auth.*', 'rbac.*'] }, maxAgeMs: 90 * 24 * 60 * 60 * 1000, immediateFlush: true },
            { match: { level: ['info'] }, maxAgeMs: 30 * 60 * 1000 },
          ],
        } as never,
      }) as TransactionalLogPersistence;

      try {
        expect(typeof reopened.runRetentionOnce).toBe('function');
        await reopened.runRetentionOnce!(now);

        expect(await reopened.getById('audit-login-old')).not.toBeNull();
        expect(await reopened.getById('ordinary-info-old')).toBeNull();
      } finally {
        await reopened.close();
      }
    } finally {
      await persistence.close().catch(() => {});
    }
  });

  // case: S-479.9
  it('supports awaitable transactional append({ tx }) preserving commit, rollback, and post-rollback denial writes', async () => {
    const persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs',
      batchSize: 100,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    }) as TransactionalLogPersistence;

    try {
      expect(typeof persistence.append).toBe('function');

      // Committed tx persists synchronously
      await docs.transaction(async (tx) => {
        await persistence.append!(
          makeRecord({
            id: 'tx-commit-event',
            fields: { origin: 'platform', event: 'rbac.role.created', tenantId: 'tenant-a', outcome: 'success' },
          }),
          { tx },
        );
      });
      expect(await persistence.getById('tx-commit-event')).not.toBeNull();

      // Rolled-back tx must NOT persist the event
      await expect(
        docs.transaction(async (tx) => {
          await persistence.append!(
            makeRecord({
              id: 'tx-rollback-event',
              fields: { origin: 'platform', event: 'rbac.role.deleted', tenantId: 'tenant-a', outcome: 'success' },
            }),
            { tx },
          );
          throw new Error('simulated abort');
        }),
      ).rejects.toThrow('simulated abort');
      expect(await persistence.getById('tx-rollback-event')).toBeNull();

      // Post-rollback denial written outside tx persists
      await persistence.append!(
        makeRecord({
          id: 'tx-denial-outside',
          fields: { origin: 'platform', event: 'owner.mutation.blocked', tenantId: 'tenant-a', outcome: 'denied' },
        }),
      );
      expect(await persistence.getById('tx-denial-outside')).not.toBeNull();
    } finally {
      await persistence.close();
    }
  });

  // case: S-479.7
  it('paginates deterministically past 2,500 persisted records using cursor (timestamp DESC, logId DESC)', async () => {
    const persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs',
      batchSize: 500,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    }) as TransactionalLogPersistence;

    try {
      expect(typeof persistence.queryCursor).toBe('function');
      const baseTs = Date.now() - 10_000;
      const batch: LogRecord[] = [];
      for (let i = 0; i < 2500; i++) {
        batch.push(
          makeRecord({
            id: `evt-${String(i).padStart(4, '0')}`,
            timestamp: baseTs + Math.floor(i / 5), // intentionally create timestamp ties
            fields: { origin: 'platform', event: 'rbac.role.updated', tenantId: 'tenant-a' },
          }),
        );
      }
      await persistence.writeBatch(batch);
      await persistence.flush();

      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await persistence.queryCursor!({ tenantId: 'tenant-a' }, { limit: 500, cursor });
        for (const row of page.logs) {
          expect(seen.has(row.id)).toBe(false);
          seen.add(row.id);
        }
        cursor = page.nextCursor;
        pages++;
      } while (cursor && pages < 10);

      expect(seen.size).toBe(2500);
    } finally {
      await persistence.close();
    }
  });

  // case: S-479.9
  it('runs cleanup safely across two concurrent SQLite handles on the same database file', async () => {
    const docs2 = createSqliteDocumentDatabase({ filename: dbPath, ttlSweepIntervalMs: 0 });
    const p1 = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs',
      batchSize: 100,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    }) as TransactionalLogPersistence;
    const p2 = new DocumentLogPersistence({
      documentDatabase: docs2,
      collection: 'logs',
      batchSize: 100,
      flushInterval: 60_000,
      retention: { cleanupIntervalMs: 60_000 },
    }) as TransactionalLogPersistence;

    try {
      expect(typeof p1.runRetentionOnce).toBe('function');
      await Promise.all([p1.runRetentionOnce!(Date.now()), p2.runRetentionOnce!(Date.now())]);
    } finally {
      await p1.close();
      await p2.close();
      await docs2.close();
    }
  });

  // case: S-479.9
  it('marks newly written unlimited records with retentionUnlimited and migrates legacy docs using their true rule', async () => {
    const now = Date.now();
    const persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      collection: 'logs',
      batchSize: 100,
      flushInterval: 60_000,
      retention: {
        cleanupIntervalMs: 60_000,
        rules: [
          { match: { event: ['compliance.*'] }, maxAgeMs: -1 },
          { match: { event: ['rbac.*'] }, maxAgeMs: 90 * 24 * 60 * 60 * 1000 },
          { match: { level: ['info'] }, maxAgeMs: 30 * 60 * 1000 },
        ],
      } as never,
    }) as TransactionalLogPersistence;

    try {
      // Newly written unlimited record must carry fields.retentionUnlimited: true
      await persistence.append!(makeRecord({
        id: 'unlimited-new-1',
        timestamp: now - 365 * 24 * 60 * 60 * 1000,
        level: 'info',
        message: 'compliance forever',
        fields: { origin: 'platform', event: 'compliance.hold' },
      }));

      // Legacy unlimited doc missing expiresAt (365d old -> must survive and gain fields.retentionUnlimited: true)
      await docs.insertOne('logs', {
        logId: 'legacy-compliance-unlimited',
        timestamp: now - 365 * 24 * 60 * 60 * 1000,
        level: 'info',
        message: 'legacy compliance forever',
        source: 'gateway',
        fields: { origin: 'platform', event: 'compliance.hold' },
      });

      // Legacy RBAC doc missing expiresAt (2h old -> must NOT be deleted after maxAgeInfo 30m)
      await docs.insertOne('logs', {
        logId: 'legacy-rbac-2h',
        timestamp: now - 2 * 60 * 60 * 1000,
        level: 'info',
        message: 'rbac.role.updated',
        source: 'gateway',
        fields: { origin: 'platform', event: 'rbac.role.updated' },
      });

      // Legacy ordinary info doc missing expiresAt (2h old -> SHOULD be deleted)
      await docs.insertOne('logs', {
        logId: 'legacy-info-2h',
        timestamp: now - 2 * 60 * 60 * 1000,
        level: 'info',
        message: 'old info',
        source: 'gateway',
        fields: { origin: 'plugin' },
      });

      await persistence.runRetentionOnce!(now);

      const unlimitedDoc = (await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; fields?: Record<string, unknown> }>('logs', { logId: 'unlimited-new-1' }))[0] ?? null;
      expect(unlimitedDoc).not.toBeNull();
      expect(unlimitedDoc?.fields?.retentionUnlimited).toBe(true);

      const legacyUnlimitedDoc = (await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; fields?: Record<string, unknown> }>('logs', { logId: 'legacy-compliance-unlimited' }))[0] ?? null;
      expect(legacyUnlimitedDoc).not.toBeNull();
      expect(legacyUnlimitedDoc?.fields?.retentionUnlimited).toBe(true);

      const rbacDoc = (await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string; expiresAt?: number }>('logs', { logId: 'legacy-rbac-2h' }))[0] ?? null;
      expect(rbacDoc).not.toBeNull();
      expect(typeof rbacDoc?.expiresAt).toBe('number');
      expect(rbacDoc!.expiresAt!).toBeGreaterThan(now);

      expect((await docs.find<{ id: string; createdAt: number; updatedAt: number; logId: string }>('logs', { logId: 'legacy-info-2h' }))[0] ?? null).toBeNull();
    } finally {
      await persistence.close();
    }
  });

  // case: S-481.4
  it('filters wildcard event patterns (e.g. rbac.*) without injecting a contradictory equality clause', async () => {
    const persistence = new DocumentLogPersistence({
      documentDatabase: docs,
      retentionOwner: false,
      batchSize: 10,
      flushInterval: 60_000,
    });
    try {
      const now = Date.now();
      await persistence.append!(makeRecord({
        id: 'evt-rbac-1',
        timestamp: now,
        level: 'info',
        message: 'rbac.role.updated',
        source: 'gateway',
        fields: { origin: 'platform', event: 'rbac.role.updated', tenantId: 't1' },
      }));
      await persistence.append!(makeRecord({
        id: 'evt-auth-1',
        timestamp: now + 1,
        level: 'info',
        message: 'auth.login',
        source: 'gateway',
        fields: { origin: 'platform', event: 'auth.login', tenantId: 't1' },
      }));

      const result = await persistence.query({ event: 'rbac.*' } as never);
      expect(result.logs.map((r) => r.id)).toEqual(['evt-rbac-1']);
      expect(result.total).toBe(1);
    } finally {
      await persistence.close();
    }
  });
});
