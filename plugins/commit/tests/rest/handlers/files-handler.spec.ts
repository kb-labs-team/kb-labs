/**
 * Tests for files-handler getDiffStats — shell injection safety (H10).
 * Runs the real handler and core git analyzer against a real temp git repo.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import type { TableData } from '@kb-labs/sdk';
import { createTestContext } from '@kb-labs/sdk/testing';
import filesHandlerDef from '../../../src/rest/handlers/files-handler.js';

const cleanups: Array<() => void> = [];
let repo: string;

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-commit-files-handler-'));
  const git = simpleGit(dir);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'foo.ts'), 'export const foo = 1;\n');
  await git.add('src/foo.ts');
  await git.commit('chore: initial commit');
  return dir;
}

function makeCtx(cwd: string) {
  const { ctx, cleanup } = createTestContext({ cwd, host: 'rest' });
  cleanups.push(cleanup);
  return ctx;
}

beforeEach(async () => {
  repo = await initTempRepo();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(repo, { recursive: true, force: true });
});

describe('files-handler — shell injection safety (H10)', () => {
  it('returns real diff stats for staged and untracked files', async () => {
    await writeFile(join(repo, 'src', 'foo.ts'), 'export const foo = 1;\nexport const bar = 2;\n');
    await simpleGit(repo).add('src/foo.ts');
    await writeFile(join(repo, 'new-file.ts'), 'line1\nline2\nline3\n');

    const result = await filesHandlerDef.execute(makeCtx(repo), { query: { scope: 'root' } }) as TableData;

    const foo = result.rows.find((r) => r.path === 'src/foo.ts');
    expect(foo).toMatchObject({ path: 'src/foo.ts', filename: 'foo.ts', status: 'modified', additions: 1, deletions: 0 });

    const added = result.rows.find((r) => r.path === 'new-file.ts');
    expect(added).toMatchObject({ path: 'new-file.ts', filename: 'new-file.ts', status: 'added', additions: 3, deletions: 0 });
  });

  it('passes filenames containing backticks literally without shell execution', async () => {
    const evilFile = '`touch pwned-bt`.ts';
    await writeFile(join(repo, evilFile), 'export const safe = true;\n');
    await simpleGit(repo).add([evilFile]);

    const result = await filesHandlerDef.execute(makeCtx(repo), { query: { scope: 'root' } }) as TableData;

    expect(existsSync(join(repo, 'pwned-bt'))).toBe(false);
    expect(result.rows.some((r) => r.path === evilFile)).toBe(true);
  });

  it('passes filenames containing $() literally without shell execution', async () => {
    const evilFile = 'src/$(touch pwned-sub).ts';
    await writeFile(join(repo, evilFile), 'export const safe = true;\n');
    await simpleGit(repo).add([evilFile]);

    const result = await filesHandlerDef.execute(makeCtx(repo), { query: { scope: 'root' } }) as TableData;

    expect(existsSync(join(repo, 'pwned-sub'))).toBe(false);
    expect(result.rows.some((r) => r.path === evilFile)).toBe(true);
  });
});
