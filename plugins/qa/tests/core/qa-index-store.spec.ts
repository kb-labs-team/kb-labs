import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockCache } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildQACaseDetail,
  getOrBuildQAIndexSnapshot,
  queryQACasesList,
  queryQAUnmappedSurfaces,
} from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('QAIndexSnapshot singleflight, pagination, and projections', () => {
  // case: S-468.1
  it('deduplicates concurrent index builds and filters paginated cases, unmapped surfaces, and case details', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qa-idx-spec-'));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
    mkdirSync(join(cwd, 'adapters/sqlite'), { recursive: true });

    writeFileSync(
      join(cwd, 'adapters/sqlite/package.json'),
      JSON.stringify({ name: '@acme/adapters-sqlite', description: 'SQLite adapter' }),
    );
    writeFileSync(
      join(cwd, 'docs/qa/scenarios/S-010.md'),
      [
        '---',
        'id: S-010',
        'title: Release scenario',
        'persona: developer',
        'area: runtime',
        'priority: P0',
        'status: active',
        'release: true',
        'modes: [local]',
        'surfaces: [cli]',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-010.1 | Boot runtime | Ready |',
      ].join('\n'),
    );
    writeFileSync(
      join(cwd, 'docs/qa/scenarios/S-011.md'),
      [
        '---',
        'id: S-011',
        'title: Backlog scenario',
        'persona: developer',
        'area: mind',
        'priority: P2',
        'status: active',
        'release: false',
        'scope: post-r1',
        'modes: [local]',
        'surfaces: [cli]',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-011.1 | Index docs | Indexed |',
      ].join('\n'),
    );

    const cache = mockCache();
    const [snapA, snapB] = await Promise.all([
      getOrBuildQAIndexSnapshot({ cwd, cache }),
      getOrBuildQAIndexSnapshot({ cwd, cache }),
    ]);
    expect(snapA.catalogDigest).toBe(snapB.catalogDigest);

    const releasePage = queryQACasesList(snapA, { scope: 'release', slice: 'blockers', offset: 0, limit: 10 });
    expect(releasePage.total).toBe(1);
    expect(releasePage.items[0]?.id).toBe('S-010');

    const outsidePage = queryQACasesList(snapA, { scope: 'all', slice: 'outside-release', offset: 0, limit: 10 });
    expect(outsidePage.total).toBe(1);
    expect(outsidePage.items[0]?.id).toBe('S-011');

    const unmapped = queryQAUnmappedSurfaces(snapA, { kind: 'adapter', offset: 0, limit: 10 });
    expect(unmapped.items.map((s) => s.id)).toContain('adapter:@acme/adapters-sqlite');

    const detail = buildQACaseDetail(snapA, 'S-010');
    expect(detail?.case.id).toBe('S-010');
    expect(detail?.case.agentBrief).toContain('S-010.1');
    expect(buildQACaseDetail(snapA, 'S-999')).toBeNull();
  });
});
