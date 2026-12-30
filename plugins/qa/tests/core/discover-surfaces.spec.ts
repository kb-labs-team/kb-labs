import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverProductSurfaces, parseQACatalog, scanQACaseClaims } from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('discoverProductSurfaces multi-family coverage', () => {
  // case: S-477.1
  it('discovers plugins, adapters, CLI commands, REST routes, and E2E specs without substring false positives', () => {
    const repo = mkdtempSync(join(tmpdir(), 'qa-surfaces-spec-'));
    tempDirs.push(repo);
    mkdirSync(join(repo, 'docs/qa/scenarios'), { recursive: true });
    mkdirSync(join(repo, 'plugins/demo/src'), { recursive: true });
    mkdirSync(join(repo, 'adapters/cache-mem'), { recursive: true });
    mkdirSync(join(repo, 'e2e/demo'), { recursive: true });

    writeFileSync(
      join(repo, 'plugins/demo/package.json'),
      JSON.stringify({ name: '@acme/demo', description: 'Demo plugin' }),
    );
    writeFileSync(
      join(repo, 'plugins/demo/src/manifest.ts'),
      `export const manifest = {
        id: '@acme/demo',
        cli: { commands: [{ path: 'demo run' }, { path: 'demo run-internal' }] },
        rest: { routes: [{ method: 'GET', path: '/status' }, { method: 'POST', path: '/status-reset' }] }
      };`,
    );
    writeFileSync(
      join(repo, 'adapters/cache-mem/package.json'),
      JSON.stringify({ name: '@acme/adapters-cache-mem', description: 'Memory cache' }),
    );
    writeFileSync(
      join(repo, 'e2e/demo/orphan.spec.ts'),
      `import { test } from '@playwright/test';\ntest('orphan spec with no @S-tag', async () => {});\n`,
    );
    writeFileSync(
      join(repo, 'docs/qa/scenarios/S-050.md'),
      [
        '---',
        'id: S-050',
        'title: Demo status and run',
        'persona: developer',
        'area: plugins',
        'priority: P1',
        'status: active',
        'release: false',
        'modes: [local]',
        'surfaces: [cli, api]',
        'covers:',
        '  - plugin:@acme/demo',
        '  - cli:kb demo run',
        '---',
        '',
        '## Steps',
        '| # | Action | Expected |',
        '|---|---|---|',
        '| S-050.1 | Call `GET /v1/plugins/@acme/demo/status` | Returns ok |',
      ].join('\n'),
    );

    const catalog = parseQACatalog(join(repo, 'docs/qa/scenarios'));
    const claims = scanQACaseClaims(repo, catalog.cases);
    const surfaces = discoverProductSurfaces(repo, catalog.cases, claims.claims);

    const byId = new Map(surfaces.map((s) => [s.id, s]));
    expect(byId.get('plugin:@acme/demo')?.coveredByCaseIds).toEqual(['S-050']);
    expect(byId.get('cli:kb demo run')?.coveredByCaseIds).toEqual(['S-050']);
    expect(byId.get('cli:kb demo run-internal')?.coveredByCaseIds).toEqual([]);
    expect(byId.get('adapter:@acme/adapters-cache-mem')?.coveredByCaseIds).toEqual([]);
    expect(surfaces.some((s) => s.kind === 'e2e' && s.coveredByCaseIds.length === 0)).toBe(true);
  });
});
