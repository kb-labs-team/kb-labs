/**
 * Query-plan verification for `event_inbox` and `event_deliveries` SQLite
 * collections created through `createSqliteDocumentDatabase`.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { createSqliteDocumentDatabase } from '../index.js';

interface QueryPlanRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

describe('event_inbox & event_deliveries SQLite EXPLAIN QUERY PLAN', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('uses indexed lookups without full table scans or temp B-trees for inbox & delivery hot queries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-sqlite-eqp-'));
    dirs.push(dir);
    const filename = join(dir, 'inbox.sqlite');

    const docs = createSqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
    try {
      await docs.ensureCollection('event_inbox', {
        indexes: [
          { path: 'eventId', unique: true },
          { path: 'dedupKey', unique: true },
          { path: 'bodyHashKey', unique: true, sparse: true },
          { path: 'fanoutState' },
          { path: ['source', 'bodyHash'] },
        ],
      });
      await docs.ensureCollection('event_deliveries', {
        indexes: [
          { path: 'deliveryId', unique: true },
          { path: 'dedupDeliveryKey', unique: true },
          { path: 'eventId' },
          { path: ['status', 'nextAttemptAt'] },
          { path: ['tenantId', 'projectId', 'subscriptionId'] },
        ],
      });

      // Seed enough rows that SQLite prefers index plans cleanly.
      for (let i = 0; i < 50; i += 1) {
        await docs.insertOne('event_inbox', {
          eventId: `evt_${i}`,
          dedupKey: `dk_${i}`,
          source: 'plugin:@kb-labs/release',
          bodyHash: `bh_${i}`,
          bodyHashKey: `hash:${i}`,
          fanoutState: i < 5 ? 'pending' : 'complete',
          receivedAt: 1_700_000_000_000 + i,
        });
        await docs.insertOne('event_deliveries', {
          deliveryId: `dlv_${i}`,
          dedupDeliveryKey: `ddk_${i}`,
          eventId: `evt_${i}`,
          tenantId: 'tenant-1',
          projectId: i % 2 === 0 ? 'proj-1' : 'proj-2',
          subscriptionId: `sub_${i % 5}`,
          status: i < 5 ? 'pending' : 'admitted',
          nextAttemptAt: 1_700_000_000_000 + i,
          deliveryCreatedAt: 1_700_000_000_000 + i,
        });
      }
    } finally {
      await docs.close();
    }

    const raw = new Database(filename, { readonly: true });
    try {
      const explain = (sql: string, ...params: unknown[]): string[] => {
        const rows = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as QueryPlanRow[];
        return rows.map((r) => r.detail);
      };

      const dedupPlan = explain(
        `SELECT id, data FROM doc_event_inbox WHERE json_extract(data, '$.dedupKey') = ? LIMIT 1`,
        'dk_10',
      );
      expect(dedupPlan.join(' ')).toContain('USING INDEX idx_doc_event_inbox__dedupKey__u');
      expect(dedupPlan.join(' ')).not.toContain('SCAN doc_event_inbox');

      const eventIdPlan = explain(
        `SELECT id, data FROM doc_event_inbox WHERE json_extract(data, '$.eventId') = ? LIMIT 1`,
        'evt_10',
      );
      expect(eventIdPlan.join(' ')).toContain('USING INDEX idx_doc_event_inbox__eventId__u');

      const fanoutPlan = explain(
        `SELECT id, data FROM doc_event_inbox WHERE json_extract(data, '$.fanoutState') = ?`,
        'pending',
      );
      expect(fanoutPlan.join(' ')).toContain('USING INDEX idx_doc_event_inbox__fanoutState');

      const deliveryIdPlan = explain(
        `SELECT id, data FROM doc_event_deliveries WHERE json_extract(data, '$.deliveryId') = ? LIMIT 1`,
        'dlv_10',
      );
      expect(deliveryIdPlan.join(' ')).toContain('USING INDEX idx_doc_event_deliveries__deliveryId__u');

      const dueDeliveriesPlan = explain(
        `SELECT id, data FROM doc_event_deliveries WHERE json_extract(data, '$.status') = ? AND json_extract(data, '$.nextAttemptAt') <= ? ORDER BY json_extract(data, '$.nextAttemptAt') ASC LIMIT 25`,
        'pending',
        1_700_000_000_100,
      );
      expect(dueDeliveriesPlan.join(' ')).toContain('USING INDEX idx_doc_event_deliveries__status__nextAttemptAt');
      expect(dueDeliveriesPlan.join(' ')).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const tenantSubPlan = explain(
        `SELECT id, data FROM doc_event_deliveries WHERE json_extract(data, '$.tenantId') = ? AND json_extract(data, '$.projectId') = ? AND json_extract(data, '$.subscriptionId') = ?`,
        'tenant-1',
        'proj-1',
        'sub_0',
      );
      expect(tenantSubPlan.join(' ')).toContain(
        'USING INDEX idx_doc_event_deliveries__tenantId__projectId__subscriptionId',
      );
    } finally {
      raw.close();
    }
  });
});
