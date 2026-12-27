import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';

let activeRepoRoot = '';

vi.mock('../../../src/shared/utils.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

import gitTimelineHandler from '../../../src/rest/handlers/git-timeline-handler.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRootWithPkg(version: string): string {
  const root = join(tmpdir(), `kb-rel-timeline-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', version }));
  activeRepoRoot = root;
  return root;
}

describe('GET /git-timeline handler (S-462.3)', () => {
  // case: S-462.3
  it('computes SemVer-safe suggestedVersion for prefixed prerelease tags without NaN', async () => {
    const root = makeRootWithPkg('0.0.1');
    const ctx = createMockContext({ cwd: root });
    ctx.api.shell.exec = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === 'describe') {
        return { code: 0, ok: true, stdout: 'platform-v2.121.0-rc.1\n', stderr: '' };
      }
      return {
        code: 0,
        ok: true,
        stdout: 'abcdef1234567890|feat: add settings|Alice|2026-12-27T10:00:00.000Z\n',
        stderr: '',
      };
    }) as typeof ctx.api.shell.exec;

    const res = await gitTimelineHandler.execute(ctx as never, { query: { scope: 'root' } } as never);
    expect(res.currentVersion).toBe('platform-v2.121.0-rc.1');
    expect(res.suggestedBump).toBe('minor');
    expect(res.suggestedVersion).toBe('2.122.0');
    expect(res.suggestedVersion).not.toContain('NaN');
  });

  // case: S-462.3
  it('returns undefined suggestedVersion instead of NaN when version is unparseable', async () => {
    const root = makeRootWithPkg('not-a-semver');
    const ctx = createMockContext({ cwd: root });
    ctx.api.shell.exec = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[0] === 'describe') {
        return { code: 0, ok: true, stdout: 'release-snapshot-abc\n', stderr: '' };
      }
      return {
        code: 0,
        ok: true,
        stdout: 'abcdef1234567890|fix: patch bug|Bob|2026-12-27T10:00:00.000Z\n',
        stderr: '',
      };
    }) as typeof ctx.api.shell.exec;

    const res = await gitTimelineHandler.execute(ctx as never, { query: { scope: 'root' } } as never);
    expect(res.suggestedBump).toBe('patch');
    expect(res.suggestedVersion).toBeUndefined();
  });
});
