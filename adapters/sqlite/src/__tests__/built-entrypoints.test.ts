import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BaseDocument } from '@kb-labs/sdk';
import type * as IndexModule from '../index.js';
import type * as KvModule from '../kv.js';
import type * as VectorModule from '../vector-store.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const indexEntry = join(packageRoot, 'dist/index.js');
const kvEntry = join(packageRoot, 'dist/kv.js');
const vectorEntry = join(packageRoot, 'dist/vector-store.js');
const hasBuiltDist = existsSync(indexEntry) && existsSync(kvEntry) && existsSync(vectorEntry);

interface BuiltDoc extends BaseDocument {
  label: string;
}

describe.skipIf(!hasBuiltDist)('built multi-entrypoint shared-handle coordination', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('shares handle and mutex across dist/index.js, dist/kv.js, and dist/vector-store.js', async () => {
    const indexMod = await import(pathToFileURL(indexEntry).href) as typeof IndexModule;
    const kvMod = await import(pathToFileURL(kvEntry).href) as typeof KvModule;
    const vectorMod = await import(pathToFileURL(vectorEntry).href) as typeof VectorModule;

    const dir = await mkdtemp(join(tmpdir(), 'kb-sqlite-built-'));
    dirs.push(dir);
    const absFile = join(dir, 'shared.sqlite');
    const relFile = relative(process.cwd(), absFile);

    const doc = indexMod.createSqliteDocumentDatabase({ filename: absFile, ttlSweepIntervalMs: 0 });
    const kv = kvMod.createSqliteKVStore({ filename: relFile, ttlSweepIntervalMs: 0 });

    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolveTx) => { enter = resolveTx; });
    const held = new Promise<void>((resolveTx) => { resume = resolveTx; });

    try {
      // Incompatible readonly mode across separate compiled entrypoints proves shared cache chunk.
      expect(() => vectorMod.createSqliteVectorStore({ filename: relFile, readonly: true }))
        .toThrow(/readonly/);

      await doc.ensureCollection('work');
      await kv.set('cas-key', 'a');

      const txPromise = doc.transaction(async (tx) => {
        await tx.insertOne<BuiltDoc>('work', { label: 'tx-only' });
        enter();
        await held;
        throw new Error('rollback');
      });

      await Promise.race([entered, txPromise]);

      const kvWrite = kv.cas('cas-key', 'a', 'b');
      const kvSetMany = kv.setMany([{ key: 'm', value: 42 }]);
      let kvSettled = false;
      void Promise.all([kvWrite, kvSetMany]).finally(() => { kvSettled = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(kvSettled).toBe(false);

      resume();

      await expect(txPromise).rejects.toThrow('rollback');
      expect(await kvWrite).toBe(true);
      await kvSetMany;

      expect(await doc.count('work', {})).toBe(0);
      expect(await kv.get('cas-key')).toBe('b');
      expect(await kv.get('m')).toBe(42);
    } finally {
      resume();
      await kv.close();
      await doc.close();
    }
  });
});
