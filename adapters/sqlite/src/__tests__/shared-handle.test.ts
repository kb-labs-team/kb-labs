/**
 * @module @kb-labs/adapters-sqlite/__tests__/shared-handle
 *
 * Tests for acquireHandle directory-creation safety.
 *
 * Regression: better-sqlite3 does not create parent directories.
 * acquireHandle() must call mkdirSync({ recursive: true }) before opening
 * a new file for an absolute platform data-root path such as
 * "filename": "/platform/state/data/platform.db" works even when
 * the .kb/data/ directory does not yet exist.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, afterEach } from 'vitest';
import { acquireHandle } from '../shared-handle.js';

describe('acquireHandle — directory creation', () => {
  const handles: Array<ReturnType<typeof acquireHandle>> = [];

  afterEach(() => {
    for (const h of handles) { try { h.release(); } catch { /* already closed */ } }
    handles.length = 0;
  });

  it('creates nested parent directories when they do not exist', async () => {
    const base = await mkdtemp(join(tmpdir(), 'sqlite-test-'));
    try {
      // Deep nested path that does not yet exist
      const filename = join(base, 'a', 'b', 'c', 'platform.db');

      expect(() => {
        const h = acquireHandle({ filename });
        handles.push(h);
      }).not.toThrow();

      // DB must be usable after opening
      const h = handles.at(0);
      expect(h?.handle.open).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('opens an existing file without re-creating the directory', async () => {
    const base = await mkdtemp(join(tmpdir(), 'sqlite-test-'));
    try {
      // First open creates directories and file
      const filename = join(base, 'sub', 'db.sqlite');
      const h1 = acquireHandle({ filename });
      h1.release();

      // Second open must succeed on the already-existing file
      expect(() => {
        const h2 = acquireHandle({ filename });
        handles.push(h2);
      }).not.toThrow();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('sets busy_timeout = 5000 on file-backed handles', async () => {
    const base = await mkdtemp(join(tmpdir(), 'sqlite-test-'));
    try {
      const filename = join(base, 'busy-timeout.sqlite');
      const h = acquireHandle({ filename });
      handles.push(h);
      expect(h.handle.pragma('busy_timeout', { simple: true })).toBe(5000);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('configures WAL durability and memory pragmas on writable file-backed handles', async () => {
    const base = await mkdtemp(join(tmpdir(), 'sqlite-test-'));
    try {
      const filename = join(base, 'wal-pragmas.sqlite');
      const h = acquireHandle({ filename });
      handles.push(h);
      expect(h.handle.pragma('journal_mode', { simple: true })).toBe('wal');
      // SQLite returns synchronous=1 for NORMAL.
      expect(h.handle.pragma('synchronous', { simple: true })).toBe(1);
      // SQLite returns temp_store=2 for MEMORY.
      expect(h.handle.pragma('temp_store', { simple: true })).toBe(2);
      expect(h.handle.pragma('cache_size', { simple: true })).toBe(-16000);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
