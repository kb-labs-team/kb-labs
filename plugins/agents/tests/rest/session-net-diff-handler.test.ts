import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../src/core/planning/session-manager.js';
import { ChangeStore, type FileChange } from '../../src/history/index.js';
import { computeSessionNetDiff, sessionNetDiffHandler } from '../../src/rest/handlers/session-net-diff-handler.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-netdiff-'));
  tempDirs.push(dir);
  return dir;
}

function makeChange(partial: Partial<FileChange> & Pick<FileChange, 'id' | 'filePath' | 'operation' | 'timestamp'>): FileChange {
  return {
    sessionId: 's1',
    runId: 'r1',
    agentId: 'orchestrator',
    after: { content: '', hash: 'h' },
    ...partial,
  };
}

let root: string;
let db: InMemoryDocumentDatabase;

beforeEach(() => {
  root = makeTempDir();
  db = new InMemoryDocumentDatabase();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('computeSessionNetDiff', () => {
  it('classifies added, modified, deleted, reverted, binary, and conflict entries', () => {
    const changes: FileChange[] = [
      makeChange({ id: '1', filePath: 'added.ts', operation: 'create', timestamp: 1, after: { content: 'hi\n', hash: 'a' } }),
      makeChange({ id: '2', filePath: 'mod.ts', operation: 'update', timestamp: 2, before: { content: 'v1\n', hash: '1' }, after: { content: 'v2\n', hash: '2' } }),
      makeChange({ id: '3', filePath: 'del.ts', operation: 'delete', timestamp: 3, before: { content: 'bye\n', hash: '3' }, after: { content: '', hash: '0' } }),
      makeChange({ id: '4', filePath: 'rev.ts', operation: 'update', timestamp: 4, before: { content: 'same\n', hash: '4' }, after: { content: 'tmp\n', hash: '5' } }),
      makeChange({ id: '5', filePath: 'rev.ts', operation: 'update', timestamp: 5, before: { content: 'tmp\n', hash: '5' }, after: { content: 'same\n', hash: '4' } }),
      makeChange({ id: '6', filePath: 'bin.dat', operation: 'update', timestamp: 6, before: { content: 'a\0b', hash: '6' }, after: { content: 'a\0c', hash: '7' } }),
      makeChange({ id: '7', filePath: 'conf.ts', operation: 'update', timestamp: 7, before: { content: 'base\n', hash: '8' }, after: { content: 'agent\n', hash: '9' } }),
    ];
    const disk = new Map([
      ['added.ts', { exists: true, content: 'hi\n' }],
      ['mod.ts', { exists: true, content: 'v2\n' }],
      ['del.ts', { exists: false }],
      ['rev.ts', { exists: true, content: 'same\n' }],
      ['bin.dat', { exists: true, isBinary: true }],
      ['conf.ts', { exists: true, content: 'external\n' }],
    ]);

    const res = computeSessionNetDiff(changes, disk);
    expect(res.revertedFiles.map((f) => f.filePath)).toEqual(['rev.ts']);
    expect(res.files.find((f) => f.filePath === 'added.ts')?.status).toBe('added');
    expect(res.files.find((f) => f.filePath === 'mod.ts')?.status).toBe('modified');
    expect(res.files.find((f) => f.filePath === 'del.ts')?.status).toBe('deleted');
    expect(res.files.find((f) => f.filePath === 'bin.dat')?.status).toBe('binary');
    expect(res.files.find((f) => f.filePath === 'conf.ts')?.status).toBe('conflict');
    expect(res.diffStats.files).toBe(5);
  });
});

describe('sessionNetDiffHandler', () => {
  it('throws not found for unknown session', async () => {
    const ctx = {
      cwd: root,
      platform: { logger: mockLogger(), documentDatabase: db },
    } as unknown as PluginContextV3;
    await expect(
      sessionNetDiffHandler.execute(ctx, { params: { sessionId: 'no-such-session' } } as RestInput),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' });
  });

  it('reads stored session changes and compares against current files on disk', async () => {
    const ctx = {
      cwd: root,
      platform: { logger: mockLogger(), documentDatabase: db },
    } as unknown as PluginContextV3;
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'execute', task: 'edit file', agentId: 'orchestrator' });
    const store = new ChangeStore(root);
    writeFileSync(join(root, 'note.txt'), 'line 2\n', 'utf8');
    await store.save({
      sessionId: session.id,
      runId: 'run-1',
      agentId: 'orchestrator',
      filePath: 'note.txt',
      operation: 'write',
      beforeContent: 'line 1\n',
      afterContent: 'line 2\n',
    });

    const res = await sessionNetDiffHandler.execute(ctx, { params: { sessionId: session.id } } as RestInput);
    expect(res.sessionId).toBe(session.id);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({ filePath: 'note.txt', status: 'modified', conflict: false });
  });
});
