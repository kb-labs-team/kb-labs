import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput, mockCache } from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaBriefShowFlags } from '../../src/cli/commands/flags.js';
import qaBriefShowCommand from '../../src/cli/commands/qa-brief-show.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-brief-cli-'));
  mkdirSync(join(cwd, 'docs/qa/scenarios'), { recursive: true });
  mkdirSync(join(cwd, 'plugins/alpha/src'), { recursive: true });
  writeFileSync(
    join(cwd, 'plugins/alpha/package.json'),
    JSON.stringify({ name: '@acme/alpha', description: 'Alpha plugin' }),
  );
  writeFileSync(
    join(cwd, 'plugins/alpha/src/manifest.ts'),
    `export const manifest = { id: '@acme/alpha', cli: { commands: [{ path: 'alpha show' }, { path: 'alpha audit' }] } };`,
  );
  writeFileSync(
    join(cwd, 'docs/qa/scenarios/S-187.md'),
    [
      '---',
      'id: S-187',
      'title: Alpha show contract',
      'persona: developer',
      'area: plugins',
      'priority: P0',
      'status: active',
      'release: true',
      'modes: [local]',
      'surfaces: [cli]',
      'covers:',
      '  - plugin:@acme/alpha',
      '  - cli:kb alpha show',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-187.1 | Run `kb alpha show` | Prints alpha output |',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:brief:show', () => {
  // case: S-468.1
  it('filters governing cases and unmapped surfaces by --paths and --case', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    (ctx as { platform: { cache: unknown } }).platform.cache = mockCache();

    const byPath = await qaBriefShowCommand.execute(
      ctx as never,
      mockCLIInput<QaBriefShowFlags>({ flags: { paths: 'plugins/alpha', json: true } }),
    );
    expect(byPath).toMatchObject({
      schema: 'kb.qa-brief/v1',
      completeness: 'complete',
      cases: [expect.objectContaining({ id: 'S-187' })],
      unmappedSurfaces: expect.arrayContaining([
        expect.objectContaining({ id: 'cli:kb alpha audit' }),
      ]),
    });

    const byCase = await qaBriefShowCommand.execute(
      ctx as never,
      mockCLIInput<QaBriefShowFlags>({ flags: { case: 'S-187', json: true } }),
    );
    expect(byCase).toMatchObject({
      schema: 'kb.qa-brief/v1',
      cases: [expect.objectContaining({ id: 'S-187' })],
    });
  });

  it('surfaces completeness: incomplete when catalog contains malformed frontmatter so agents can diagnose broken scenarios', async () => {
    writeFileSync(join(cwd, 'docs/qa/scenarios/S-999-broken.md'), '---\nid: S-999\n---\nNo steps');
    const { ui } = createCapturedUI();
    const res = await qaBriefShowCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaBriefShowFlags>({ flags: { json: true } }),
    );
    expect(res).toMatchObject({
      schema: 'kb.qa-brief/v1',
      completeness: 'incomplete',
    });
  });
});
