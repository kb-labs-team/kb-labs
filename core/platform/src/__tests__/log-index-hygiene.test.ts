import { describe, expect, it } from 'vitest';
import {
  LOG_COLLECTION_INDEXES,
  LOG_COLLECTION_OBSOLETE_INDEXES,
  LOG_CONTEXT_FIELDS,
  normalizeIndexPath,
} from '../adapters/index.js';
import { InMemoryDocumentDatabase } from '../inmemory/adapters/document-database.js';
import { PlatformAuditStore } from '../audit-store.js';

describe('log index hygiene, obsoleteIndexes, and PlatformAuditStore retention (S-481.3, S-481.4)', () => {
  // case: S-481.3
  it('keeps LOG_CONTEXT_FIELDS unique and partitions 26 canonical vs 16 obsolete logs indexes with zero overlap', () => {
    expect(new Set(LOG_CONTEXT_FIELDS).size).toBe(LOG_CONTEXT_FIELDS.length);
    expect(LOG_COLLECTION_INDEXES).toHaveLength(26);
    expect(LOG_COLLECTION_OBSOLETE_INDEXES).toHaveLength(16);

    const desired = new Set(LOG_COLLECTION_INDEXES.map((i) => normalizeIndexPath(i.path)));
    const obsolete = new Set(LOG_COLLECTION_OBSOLETE_INDEXES.map((i) => normalizeIndexPath(i.path)));
    expect(desired.size).toBe(26);
    expect(obsolete.size).toBe(16);
    for (const p of obsolete) {
      expect(desired.has(p)).toBe(false);
    }
  });

  // case: S-481.3
  it('validates and safely prunes ordinary obsolete indexes in InMemoryDocumentDatabase', async () => {
    const db = new InMemoryDocumentDatabase();
    await db.ensureCollection('items', {
      indexes: [{ path: 'code', unique: true }, { path: 'legacy' }],
    });
    await expect(
      db.ensureCollection('items', {
        indexes: [{ path: 'legacy' }],
        obsoleteIndexes: [{ path: 'legacy' }],
      }),
    ).rejects.toThrow(/both indexes and obsoleteIndexes/);
    await expect(
      db.ensureCollection('items', {
        indexes: [],
        obsoleteIndexes: [{ path: 'code', unique: true }],
      }),
    ).rejects.toThrow(/protected index/);

    await db.ensureCollection('items', {
      indexes: [],
      obsoleteIndexes: [{ path: 'legacy' }, { path: 'code' }],
    });
    // Unique index still enforced after attempting to prune matching path.
    await db.insertOne('items', { code: 'dup' });
    await expect(db.insertOne('items', { code: 'dup' })).rejects.toThrow();
  });

  // case: S-481.4
  it('computes PlatformAuditStore expiresAt from declarative retention rules when configured', async () => {
    const db = new InMemoryDocumentDatabase();
    const fixedNow = 1_700_000_000_000;
    const store = new PlatformAuditStore(db, {
      now: () => fixedNow,
      retention: {
        rules: [{ match: { event: ['mcp.*'] }, maxAgeMs: 123_456 }],
      },
    });
    await store.record({
      kind: 'mcp.tool.call',
      actorUserId: 'usr-1',
      tokenId: 'tok-1',
      tenantId: 'ten-1',
      project: 'prj-1',
      tool: 'kb_search',
      outcome: 'success',
      correlationId: 'corr-1',
    });

    const rows = await db.find<{ id: string; createdAt: number; updatedAt: number; expiresAt?: number }>('logs', {});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expiresAt).toBe(fixedNow + 123_456);
  });

  // case: S-481.4
  it('marks fields.retentionUnlimited when retention resolves expiresAt to undefined', async () => {
    const db = new InMemoryDocumentDatabase();
    const store = new PlatformAuditStore(db, {
      now: () => 1_700_000_000_000,
      retention: {
        rules: [{ match: { event: ['user.*'] }, maxAgeMs: -1 }],
      },
    });
    await store.record({
      action: 'user.login',
      actorUserId: 'usr-1',
      targetUserId: 'usr-1',
      tenantId: 'ten-1',
    });

    const rows = await db.find<{
      id: string;
      createdAt: number;
      updatedAt: number;
      expiresAt?: number;
      fields: Record<string, unknown>;
    }>('logs', {});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expiresAt).toBeUndefined();
    expect(rows[0]!.fields.retentionUnlimited).toBe(true);
  });
});
