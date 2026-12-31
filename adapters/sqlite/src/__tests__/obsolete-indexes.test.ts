import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOG_COLLECTION_INDEXES,
  LOG_COLLECTION_OBSOLETE_INDEXES,
} from '@kb-labs/sdk/adapters';
import { SqliteDocumentDatabase } from '../document-database.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteDocumentDatabase obsoleteIndexes pruning (S-481.3)', () => {
  // case: S-481.3
  it('prunes the 16 obsolete doc_logs indexes, keeps the 26 canonical indexes, and protects custom/unique indexes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-sqlite-idx-prune-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'test.sqlite');

    // Seed legacy 42-index doc_logs schema + an unrelated custom user index.
    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE doc_logs (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS _kb_collections (
        name TEXT PRIMARY KEY,
        ttl_path TEXT,
        ttl_ms INTEGER
      );
      CREATE INDEX idx_custom_user_logs ON doc_logs(json_extract(data, '$.fields.customTag'));
    `);
    for (const spec of [...LOG_COLLECTION_INDEXES, ...LOG_COLLECTION_OBSOLETE_INDEXES]) {
      const paths = Array.isArray(spec.path) ? spec.path : [spec.path];
      const cols = paths.map((p) => `json_extract(data, '$.${p}')`).join(', ');
      const suffix = paths.map((p) => p.replace(/\./g, '_')).join('__');
      const unique = spec.unique ? 'UNIQUE' : '';
      const name = `idx_doc_logs__${suffix}${spec.unique ? '__u' : ''}`;
      const where = spec.sparse
        ? `WHERE ${paths.map((p) => `json_extract(data, '$.${p}') IS NOT NULL`).join(' AND ')}`
        : '';
      seed.exec(`CREATE ${unique} INDEX IF NOT EXISTS ${name} ON doc_logs(${cols}) ${where}`);
    }
    const beforeCount = (seed
      .prepare(`SELECT count(*) AS c FROM sqlite_master WHERE type = 'index' AND tbl_name = 'doc_logs' AND sql IS NOT NULL`)
      .get() as { c: number }).c;
    expect(beforeCount).toBe(43); // 42 legacy + 1 custom user index
    seed.close();

    const db = new SqliteDocumentDatabase({ filename: dbPath });
    try {
      await db.ensureCollection('logs', {
        indexes: [...LOG_COLLECTION_INDEXES],
        obsoleteIndexes: [...LOG_COLLECTION_OBSOLETE_INDEXES],
      });

      await expect(
        db.ensureCollection('logs', {
          indexes: [{ path: 'source' }],
          obsoleteIndexes: [{ path: 'source' }],
        }),
      ).rejects.toThrow(/both indexes and obsoleteIndexes/);

      await expect(
        db.ensureCollection('logs', {
          indexes: [],
          obsoleteIndexes: [{ path: 'logId', unique: true }],
        }),
      ).rejects.toThrow(/protected index/);

      await expect(
        db.ensureCollection('logs', {
          indexes: [],
          obsoleteIndexes: [{ path: 'dedupKey', sparse: true }],
        }),
      ).rejects.toThrow(/protected index/);

      await expect(
        db.ensureCollection('logs', {
          indexes: [],
          obsoleteIndexes: [{ path: 'expiresAt', ttl: 1000 }],
        }),
      ).rejects.toThrow(/protected index/);
    } finally {
      await db.close();
    }

    const verify = new Database(dbPath, { readonly: true });
    const rows = verify
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'doc_logs' AND sql IS NOT NULL ORDER BY name`)
      .all() as Array<{ name: string }>;
    verify.close();

    const names = new Set(rows.map((r) => r.name));
    expect(names.has('idx_custom_user_logs')).toBe(true);
    expect(names.has('idx_doc_logs__logId__u')).toBe(true);
    expect(names.has('idx_doc_logs__dedupKey__u')).toBe(true);
    expect(names.has('idx_doc_logs__timestamp')).toBe(false);
    expect(names.has('idx_doc_logs__level')).toBe(false);
    expect(names.has('idx_doc_logs__fields_logKind')).toBe(false);
    expect(rows).toHaveLength(27); // 26 canonical + 1 custom user index
  });

  // case: S-481.3
  it('treats JSON paths as case-sensitive when pruning obsolete indexes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-sqlite-idx-case-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'case.sqlite');

    const seed = new Database(dbPath);
    seed.exec(`
      CREATE TABLE doc_logs (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS _kb_collections (
        name TEXT PRIMARY KEY,
        ttl_path TEXT,
        ttl_ms INTEGER
      );
      CREATE INDEX idx_doc_logs__timestamp ON doc_logs(json_extract(data, '$.TimeStamp'));
    `);
    seed.close();

    const db = new SqliteDocumentDatabase({ filename: dbPath });
    try {
      await db.ensureCollection('logs', {
        indexes: [],
        obsoleteIndexes: [{ path: 'timestamp' }],
      });
    } finally {
      await db.close();
    }

    const verify = new Database(dbPath, { readonly: true });
    const row = verify
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'doc_logs' AND name = 'idx_doc_logs__timestamp'`)
      .get() as { name: string } | undefined;
    verify.close();

    expect(row?.name).toBe('idx_doc_logs__timestamp');
  });
});
