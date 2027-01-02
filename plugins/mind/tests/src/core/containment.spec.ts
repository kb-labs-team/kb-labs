import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { PluginContextV3 } from '@kb-labs/sdk';
import {
  DropRequestSchema,
  ExploreRequestSchema,
  IndexRequestSchema,
  ReindexRequestSchema,
  QueryRequestSchema,
  SearchRequestSchema,
  SyncAddRequestSchema,
  SyncUpdateRequestSchema,
  SyncDeleteRequestSchema,
  resolveMindConfig,
} from '../../../src/contracts/index.js';
import {
  assertValidIndexId,
  assertSafeRelativePath,
  isSafeRelativePath,
  isExcludedSecretFilePath,
  assertSafeDiscoverScope,
  isStrictlyInside,
  readSafeWorkspaceTextFile,
  MAX_TEXT_FILE_BYTES,
} from '../../../src/core/path-policy.js';
import { toMindCollection } from '../../../src/core/services.js';
import { recordQuery, recentQueries } from '../../../src/core/feedback/history.js';
import {
  manifestExists,
  loadManifest,
  saveManifest,
  deleteManifest,
  isStale,
} from '../../../src/core/index-store.js';
import { discover } from '../../../src/core/ingest/discover.js';
import { ingest } from '../../../src/core/ingest/ingest.js';
import { createMind } from '../../../src/core/mind.js';
import { makeTestWorkspace } from '../../../src/core/testing.js';
import * as platformModule from '../../../src/platform.js';
import dropHandler from '../../../src/rest/handlers/drop.js';
import exploreHandler from '../../../src/rest/handlers/explore.js';
import indexHandler from '../../../src/rest/handlers/index.js';
import queryHandler from '../../../src/rest/handlers/query.js';
import reindexHandler from '../../../src/rest/handlers/reindex.js';
import searchHandler from '../../../src/rest/handlers/search.js';
import statusHandler from '../../../src/rest/handlers/status.js';
import syncAddHandler from '../../../src/rest/handlers/sync-add.js';
import syncDeleteHandler from '../../../src/rest/handlers/sync-delete.js';
import syncListHandler from '../../../src/rest/handlers/sync-list.js';
import syncStatusHandler from '../../../src/rest/handlers/sync-status.js';
import syncUpdateHandler from '../../../src/rest/handlers/sync-update.js';

const INVALID_INDEX_IDS = [
  '',
  '../escape',
  'a/b',
  'a\\b',
  'bad\0id',
  '-leading-dash',
  '.leading-dot',
  'a.b',
  'a:b',
  'a'.repeat(65),
  'has space',
];

const INVALID_REL_PATHS = [
  '',
  '../secret.txt',
  'src/../../secret.txt',
  'src\\..\\secret.txt',
  '/etc/passwd',
  '\\windows\\system32\\cmd.exe',
  'C:\\secret.txt',
  'C:secret.txt',
  'src/\0file.ts',
  '..',
];

const DENIED_SECRET_PATHS = [
  '.env',
  '.env.local',
  '.env.production',
  'sub/.env',
  'sub/.env.staging',
  'prod.env',
  'keys/server.pem',
  'keys/private.key',
  'cert.p12',
  'cert.pfx',
  'store.jks',
  'app.keystore',
  'vault.kdbx',
  'id_rsa',
  'id_rsa.pub',
  'id_rsa_deploy',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_dsa',
  'backup.agekey',
  'terraform.tfstate',
  'terraform.tfstate.backup',
  'prod.tfvars',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials',
  'config/credentials.json',
  'service-account.json',
  'service-account-prod.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'config/SECRETS.YAML',
  '.git/config',
  'nested/.git/HEAD',
  '.kb/state.json',
  'sub/.kb/secrets.json',
  '.kb/.env.example',
  '.env ',
  'credentials.json.',
  '.git /config',
  '.kb./state.json',
  '.env.example.',
];

const ALLOWED_PATHS = [
  '.env.example',
  '.env.sample',
  '.env.template',
  'config/.env.example',
  '.sops.yaml',
  'src/auth.ts',
  'src/env.ts',
  'docs/credentials-guide.md',
];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string | Buffer): string {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('mind containment (S-384.7)', () => {
  // case: S-384.7
  it('rejects invalid and traversal indexId values across request schemas', () => {
    for (const bad of INVALID_INDEX_IDS) {
      expect(() => DropRequestSchema.parse({ indexId: bad })).toThrow();
      expect(() => ExploreRequestSchema.parse({ task: 'map', indexId: bad })).toThrow();
      expect(() => IndexRequestSchema.parse({ indexId: bad })).toThrow();
      expect(() => ReindexRequestSchema.parse({ indexId: bad })).toThrow();
      expect(() => QueryRequestSchema.parse({ text: 'hi', indexId: bad })).toThrow();
      expect(() => SearchRequestSchema.parse({ text: 'hi', indexId: bad })).toThrow();
      expect(() => SyncAddRequestSchema.parse({ paths: ['src/a.ts'], indexId: bad })).toThrow();
      expect(() => SyncUpdateRequestSchema.parse({ paths: ['src/a.ts'], indexId: bad })).toThrow();
      expect(() => SyncDeleteRequestSchema.parse({ paths: ['src/a.ts'], indexId: bad })).toThrow();
    }

    for (const good of ['default', 'code', 'docs-v2', 'my_index_1', 'a'.repeat(64)]) {
      expect(DropRequestSchema.parse({ indexId: good }).indexId).toBe(good);
      expect(SearchRequestSchema.parse({ text: 'hi', indexId: good }).indexId).toBe(good);
    }
  });

  // case: S-384.7
  it('rejects traversal, absolute, and NUL scope and sync paths in request schemas', () => {
    for (const bad of INVALID_REL_PATHS) {
      expect(() => IndexRequestSchema.parse({ scope: bad })).toThrow();
      expect(() => SyncAddRequestSchema.parse({ paths: [bad] })).toThrow();
      expect(() => SyncUpdateRequestSchema.parse({ paths: [bad] })).toThrow();
      expect(() => SyncDeleteRequestSchema.parse({ paths: [bad] })).toThrow();
      expect(isSafeRelativePath(bad)).toBe(false);
    }

    expect(IndexRequestSchema.parse({ scope: '.' }).scope).toBe('.');
    expect(IndexRequestSchema.parse({ scope: 'src/' }).scope).toBe('src/');
    expect(IndexRequestSchema.parse({ scope: 'docs/**/*.md' }).scope).toBe('docs/**/*.md');
    expect(SyncAddRequestSchema.parse({ paths: ['src/a.ts'] }).paths).toEqual(['src/a.ts']);
    expect(isSafeRelativePath('src/..hidden.ts')).toBe(true);
  });

  // case: S-384.7
  it('rejects invalid indexId in path-policy, index-store, and toMindCollection', async () => {
    const ws = makeTestWorkspace({});
    tempDirs.push(ws.cwd);

    for (const bad of INVALID_INDEX_IDS) {
      expect(() => assertValidIndexId(bad)).toThrow();
      expect(() => toMindCollection(bad)).toThrow();
      await expect(manifestExists(ws.services.storage, bad)).rejects.toThrow();
      await expect(loadManifest(ws.services.storage, bad)).rejects.toThrow();
      await expect(
        saveManifest(ws.services.storage, { indexId: bad, chunks: [], files: {}, updatedAt: null }),
      ).rejects.toThrow();
      await expect(deleteManifest(ws.services.storage, bad)).rejects.toThrow();
    }

    expect(() => toMindCollection('mind:../escape')).toThrow();
    expect(() => toMindCollection('mind:')).toThrow();
    expect(toMindCollection('code')).toBe('mind:code');
    expect(toMindCollection('mind:code')).toBe('mind:code');
  });

  // case: S-384.7
  it('classifies secret and credential files while allowing templates and sops config', () => {
    for (const denied of DENIED_SECRET_PATHS) {
      expect(isExcludedSecretFilePath(denied), `expected denied: ${denied}`).toBe(true);
    }
    for (const allowed of ALLOWED_PATHS) {
      expect(isExcludedSecretFilePath(allowed), `expected allowed: ${allowed}`).toBe(false);
    }
    expect(isExcludedSecretFilePath('sub\\.env')).toBe(true);
    expect(isExcludedSecretFilePath('sub\\.git\\HEAD')).toBe(true);
  });

  // case: S-384.7
  it('enforces realpath containment, symlink rejection, secret filtering, and size caps in readSafeWorkspaceTextFile', async () => {
    const ws = makeTempDir('mind-ws-');
    const outside = makeTempDir('mind-outside-');
    const outsideSecret = writeRel(outside, 'secret.txt', 'TOP_SECRET_VALUE');
    writeRel(ws, 'src/ok.ts', 'export const ok = true;\n');
    writeRel(ws, '.env', 'SECRET=1\n');
    writeRel(ws, '.env.example', 'SECRET=\n');
    writeRel(ws, '.sops.yaml', 'creation_rules: []\n');
    writeRel(ws, 'src/big.ts', 'a'.repeat(MAX_TEXT_FILE_BYTES + 1));
    writeRel(ws, 'src/bin.dat', Buffer.from([1, 2, 0, 4]));
    writeRel(ws, 'src/empty.ts', '');
    symlinkSync(outsideSecret, join(ws, 'src/link.ts'));
    symlinkSync(outside, join(ws, 'linkdir'));

    await expect(readSafeWorkspaceTextFile(ws, '../secret.txt')).rejects.toThrow();
    await expect(readSafeWorkspaceTextFile(ws, '/etc/passwd')).rejects.toThrow();
    await expect(readSafeWorkspaceTextFile(ws, 'src/\0bad.ts')).rejects.toThrow();
    expect(() => assertSafeRelativePath('../bad')).toThrow();

    expect(await readSafeWorkspaceTextFile(ws, 'src/ok.ts')).toContain('ok = true');
    expect(await readSafeWorkspaceTextFile(ws, '.env.example')).toContain('SECRET=');
    expect(await readSafeWorkspaceTextFile(ws, '.sops.yaml')).toContain('creation_rules');
    expect(await readSafeWorkspaceTextFile(ws, '.env')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'src/link.ts')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'linkdir/secret.txt')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'src/big.ts')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'src/bin.dat')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'src/empty.ts')).toBeNull();
    expect(await readSafeWorkspaceTextFile(ws, 'src/missing.ts')).toBeNull();
  });

  // case: S-384.7
  it('rejects escaping discover scopes and excludes secrets, symlinks, and oversized files', async () => {
    const ws = makeTempDir('mind-disc-');
    const outside = makeTempDir('mind-disc-out-');
    const outsideFile = writeRel(outside, 'leak.ts', 'export const leak = true;\n');

    writeRel(ws, 'src/good.ts', 'export const good = 1;\n');
    writeRel(ws, 'src/server.key', 'PRIVATE KEY\n');
    writeRel(ws, 'src/credentials.json', '{"token":"secret"}\n');
    writeRel(ws, 'src/prod.env', 'TOKEN=abc\n');
    writeRel(ws, 'src/secrets.yml', 'apiKey: 123\n');
    writeRel(ws, 'src/service-account-prod.json', '{}');
    writeRel(ws, 'src/big.ts', 'x'.repeat(MAX_TEXT_FILE_BYTES + 10));
    writeRel(ws, '.env.example', 'KEY=\n');
    writeRel(ws, '.env.sample', 'KEY=\n');
    writeRel(ws, '.env.template', 'KEY=\n');
    writeRel(ws, '.sops.yaml', 'creation_rules: []\n');
    writeRel(ws, '.env', 'KEY=secret\n');
    symlinkSync(outsideFile, join(ws, 'src/symlink.ts'));
    symlinkSync(outside, join(ws, 'escape-dir'));

    expect(() => assertSafeDiscoverScope(ws, { include: ['../outside'] })).toThrow();
    expect(() => assertSafeDiscoverScope(ws, { include: ['/etc'] })).toThrow();
    expect(() => assertSafeDiscoverScope(ws, { include: ['src\0'] })).toThrow();
    expect(() => assertSafeDiscoverScope(ws, { include: ['escape-dir'] })).toThrow();
    expect(() => assertSafeDiscoverScope(ws, { include: ['escape-dir/**/*.ts'] })).toThrow();
    expect(() => assertSafeDiscoverScope(ws, { include: ['src/**/*.ts'] })).not.toThrow();

    await expect(discover(ws, { include: ['../outside'] })).rejects.toThrow();
    await expect(discover(ws, { include: ['escape-dir'] })).rejects.toThrow();

    const found = (await discover(ws)).sort();
    expect(found).toContain('src/good.ts');
    // globby runs with dot: false by default; dotfiles (.env.example, .sops.yaml)
    // are allowed by policy (tested via readSafeWorkspaceTextFile and syncAdd).
    expect(found).not.toContain('src/server.key');
    expect(found).not.toContain('src/credentials.json');
    expect(found).not.toContain('src/prod.env');
    expect(found).not.toContain('src/secrets.yml');
    expect(found).not.toContain('src/service-account-prod.json');
    expect(found).not.toContain('src/big.ts');
    expect(found).not.toContain('src/symlink.ts');
    expect(found).not.toContain('.env');

    const scopedSrc = (await discover(ws, { include: ['src'] })).sort();
    expect(scopedSrc).toEqual(['src/good.ts']);
  });

  // case: S-384.7
  it('enforces containment in syncAdd, syncUpdate, syncDelete, ingest, and isStale without partial mutation', async () => {
    const outside = makeTempDir('mind-sync-out-');
    const outsideFile = writeRel(outside, 'secret.txt', 'DO_NOT_INDEX_SECRET');
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function login() { return authenticate(); }',
      'src/keep.ts': 'export function keep() { return 42; }',
    });
    tempDirs.push(ws.cwd);
    const cwd = ws.cwd;

    writeRel(cwd, '.env', 'DB_PASS=supersecret');
    writeRel(cwd, '.env.example', 'DB_PASS=placeholder');
    writeRel(cwd, '.env.sample', 'DB_PASS=sample');
    writeRel(cwd, '.env.template', 'DB_PASS=template');
    writeRel(cwd, '.sops.yaml', 'creation_rules:\n  - age: age1example');
    writeRel(cwd, 'src/big.ts', 'export const s = "' + 'x'.repeat(MAX_TEXT_FILE_BYTES) + '";');
    symlinkSync(outsideFile, join(cwd, 'src/link.ts'));
    symlinkSync(outside, join(cwd, 'escape'));

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd, now: () => 1000 });
    await mind.index({ indexId: 'code', scope: 'src' });

    // Traversal in syncAdd must throw before mutating existing indexed file.
    await expect(mind.syncAdd(['src/auth.ts', '../secret.txt'], 'code')).rejects.toThrow();
    await expect(mind.syncUpdate(['src/auth.ts', '../secret.txt'], 'code')).rejects.toThrow();
    await expect(mind.syncDelete(['src/auth.ts', '../secret.txt'], 'code')).rejects.toThrow();

    const listAfterReject = await mind.syncList('code');
    expect(listAfterReject.documents.map((d) => d.path).sort()).toEqual(['src/auth.ts', 'src/keep.ts']);

    // syncAdd skips secrets, symlinks, symlinked-parent escapes, and oversized files.
    const addRes = await mind.syncAdd(
      ['.env', 'src/link.ts', 'escape/secret.txt', 'src/big.ts', '.env.example', '.sops.yaml'],
      'code',
    );
    expect(addRes.added).toBe(2);
    expect(addRes.updated).toBe(0);

    const listAfterAdd = (await mind.syncList('code')).documents.map((d) => d.path).sort();
    expect(listAfterAdd).toEqual(['.env.example', '.sops.yaml', 'src/auth.ts', 'src/keep.ts']);

    // syncUpdate skips secret/symlink/oversized files and reports accurate count.
    const updRes = await mind.syncUpdate(['.env', 'src/link.ts', 'src/big.ts', '.env.sample'], 'code');
    expect(updRes.updated).toBe(1);

    // ingest skips symlink/oversized/secret files even if discovered.
    const ingestRes = await ingest(
      {
        indexId: 'fullcheck',
        cwd,
        scope: { include: ['src'] },
        chunk: { maxTokens: 400, overlapTokens: 50 },
        ast: true,
        full: true,
        now: '2026-01-01T00:00:00.000Z',
      },
      ws.services,
    );
    expect(ingestRes.filesIndexed).toBe(2);

    // isStale returns true (safe stale) for traversal, symlink, secret, and oversized entries.
    const syntheticManifest = {
      indexId: 'code',
      chunks: [],
      files: {
        '../secret.txt': { chunks: 1, indexedAt: '2026-01-01T00:00:00.000Z', hash: 'h' },
        'src/link.ts': { chunks: 1, indexedAt: '2026-01-01T00:00:00.000Z', hash: 'h' },
        'escape/secret.txt': { chunks: 1, indexedAt: '2026-01-01T00:00:00.000Z', hash: 'h' },
        '.env': { chunks: 1, indexedAt: '2026-01-01T00:00:00.000Z', hash: 'h' },
        'src/big.ts': { chunks: 1, indexedAt: '2026-01-01T00:00:00.000Z', hash: 'h' },
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(await isStale(syntheticManifest, '../secret.txt', cwd)).toBe(true);
    expect(await isStale(syntheticManifest, 'src/link.ts', cwd)).toBe(true);
    expect(await isStale(syntheticManifest, 'escape/secret.txt', cwd)).toBe(true);
    expect(await isStale(syntheticManifest, '.env', cwd)).toBe(true);
    expect(await isStale(syntheticManifest, 'src/big.ts', cwd)).toBe(true);
  });

  // case: S-384.7
  it('binds all non-health REST handlers to ctx.cwd instead of host process.cwd()', async () => {
    const customCwd = makeTempDir('mind-rest-cwd-');
    const fakeMind = {
      drop: vi.fn(async () => ({ indexId: 'code', droppedChunks: 0, droppedFiles: 0 })),
      explore: vi.fn(async () => ({
        task: 't',
        indexId: 'code',
        confidence: 0,
        summary: '',
        files: [],
        meta: { requestId: 'r', timingMs: 0, filesTouched: 0, spread: 0 },
      })),
      index: vi.fn(async () => ({ indexId: 'code', filesIndexed: 0, chunks: 0, durationMs: 0 })),
      ask: vi.fn(async () => ({
        answer: '',
        confidence: 0,
        abstained: true,
        sources: [],
        meta: { requestId: 'r', mode: 'instant' as const, timingMs: 0, indexId: 'code' },
      })),
      reindex: vi.fn(async () => ({ indexId: 'code', filesIndexed: 0, chunks: 0, durationMs: 0 })),
      search: vi.fn(async () => ({
        results: [],
        confidence: 0,
        indexId: 'code',
        meta: { requestId: 'r', timingMs: 0, semanticWinRate: 0, staleCount: 0 },
      })),
      status: vi.fn(async () => ({ indexes: [], healthy: true })),
      syncAdd: vi.fn(async () => ({ indexId: 'code', added: 1, updated: 0, deleted: 0 })),
      syncDelete: vi.fn(async () => ({ indexId: 'code', added: 0, updated: 0, deleted: 1 })),
      syncList: vi.fn(async () => ({ indexId: 'code', documents: [] })),
      syncStatus: vi.fn(async () => ({
        indexId: 'code',
        documents: 0,
        chunks: 0,
        lastIndexedAt: null,
        stale: false,
      })),
      syncUpdate: vi.fn(async () => ({ indexId: 'code', added: 0, updated: 1, deleted: 0 })),
      health: vi.fn(async () => ({ ok: true, vectorStore: true, embeddings: true, llm: false })),
    };

    const spy = vi.spyOn(platformModule, 'buildMindForWorkspace').mockResolvedValue(fakeMind);
    const ctx = { cwd: customCwd } as unknown as PluginContextV3;

    await dropHandler.execute(ctx, { body: { indexId: 'code' } } as never);
    await exploreHandler.execute(ctx, { body: { task: 'find auth', indexId: 'code' } } as never);
    await indexHandler.execute(ctx, { body: { indexId: 'code', scope: 'src' } } as never);
    await queryHandler.execute(ctx, { body: { text: 'how', indexId: 'code' } } as never);
    await reindexHandler.execute(ctx, { body: { indexId: 'code' } } as never);
    await searchHandler.execute(ctx, { body: { text: 'auth', indexId: 'code' } } as never);
    await statusHandler.execute(ctx, { query: { indexId: 'code' } } as never);
    await syncAddHandler.execute(ctx, { body: { paths: ['src/a.ts'], indexId: 'code' } } as never);
    await syncDeleteHandler.execute(ctx, { body: { paths: ['src/a.ts'], indexId: 'code' } } as never);
    await syncListHandler.execute(ctx, { query: { indexId: 'code' } } as never);
    await syncStatusHandler.execute(ctx, { query: { indexId: 'code' } } as never);
    await syncUpdateHandler.execute(ctx, { body: { paths: ['src/a.ts'], indexId: 'code' } } as never);

    expect(spy).toHaveBeenCalledTimes(12);
    for (const call of spy.mock.calls) {
      expect(call[0]).toBe(customCwd);
    }
  });

  // case: S-384.7
  it('fails closed on missing cwd, negation scopes, dangling symlinks, query/history indexId, and purges replaced symlinks', async () => {
    await expect(platformModule.buildMindForWorkspace(undefined)).rejects.toThrow(/workspace cwd is required/);
    await expect(platformModule.buildMindForWorkspace('')).rejects.toThrow(/workspace cwd is required/);
    await expect(platformModule.buildMindForWorkspace('   ')).rejects.toThrow(/workspace cwd is required/);

    const ws = makeTestWorkspace({
      'src/swap-upd.ts': 'export const oldUpd = 1;',
      'src/swap-add.ts': 'export const oldAdd = 2;',
    });
    tempDirs.push(ws.cwd);
    const outside = makeTempDir('mind-p1-out-');
    const outsideSecret = writeRel(outside, 'secret.txt', 'DO_NOT_LEAK');

    // Negation patterns rejected in both include and exclude.
    expect(() => assertSafeDiscoverScope(ws.cwd, { exclude: ['!**/node_modules/**'] })).toThrow(/negation/);
    expect(() => assertSafeDiscoverScope(ws.cwd, { include: ['!src/**'] })).toThrow(/negation/);

    // Dangling symlink in scope fails closed.
    symlinkSync(join(outside, 'does-not-exist'), join(ws.cwd, 'dangling-link'));
    expect(() => assertSafeDiscoverScope(ws.cwd, { include: ['dangling-link'] })).toThrow();

    // Root-level double-dot filename is strictly inside workspace root.
    expect(isStrictlyInside('/work/repo', '/work/repo/..hidden.ts')).toBe(true);
    expect(isStrictlyInside('/work/repo', '/work/repo-other/file.ts')).toBe(false);
    expect(isStrictlyInside('/work/repo', '/work/..')).toBe(false);

    // Query validation rejects invalid indexId before calling buildMindForWorkspace.
    const spy = vi.spyOn(platformModule, 'buildMindForWorkspace');
    const ctx = { cwd: ws.cwd } as unknown as PluginContextV3;
    await expect(statusHandler.execute(ctx, { query: { indexId: '../bad' } } as never)).rejects.toThrow();
    await expect(syncListHandler.execute(ctx, { query: { indexId: '../bad' } } as never)).rejects.toThrow();
    await expect(syncStatusHandler.execute(ctx, { query: { indexId: '../bad' } } as never)).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();

    // historyKey validates indexId even before try/catch around cache adapter calls.
    await expect(recordQuery(ws.services.cache, '../bad', 'q', 1)).rejects.toThrow();
    await expect(recentQueries(ws.services.cache, '../bad')).rejects.toThrow();

    // resolveIndexId validates indexId inside createMind.
    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1000 });
    await expect(mind.status('../bad')).rejects.toThrow();

    // Replacing previously indexed files with symlinks purges stale chunks on syncUpdate and syncAdd.
    await mind.index({ indexId: 'code', scope: 'src' });
    expect((await mind.syncList('code')).documents.map((d) => d.path).sort()).toEqual([
      'src/swap-add.ts',
      'src/swap-upd.ts',
    ]);

    unlinkSync(join(ws.cwd, 'src/swap-upd.ts'));
    symlinkSync(outsideSecret, join(ws.cwd, 'src/swap-upd.ts'));
    const updRes = await mind.syncUpdate(['src/swap-upd.ts'], 'code');
    expect(updRes.updated).toBe(0);
    expect((await mind.syncList('code')).documents.map((d) => d.path)).toEqual(['src/swap-add.ts']);

    unlinkSync(join(ws.cwd, 'src/swap-add.ts'));
    symlinkSync(outsideSecret, join(ws.cwd, 'src/swap-add.ts'));
    const addRes = await mind.syncAdd(['src/swap-add.ts'], 'code');
    expect(addRes.added).toBe(0);
    expect(addRes.updated).toBe(0);
    expect((await mind.syncList('code')).documents).toEqual([]);
    expect(await ws.services.vectorStore.count('mind:code')).toBe(0);
  });
});
