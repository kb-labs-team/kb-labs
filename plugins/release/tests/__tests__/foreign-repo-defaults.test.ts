import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initTempGitRepo } from './helpers/fixture-helpers.js';

vi.mock('@kb-labs/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn(async () => undefined),
    rethrowForRest: (err: unknown) => { throw err; },
  };
});

import generateHandler from '../../src/rest/handlers/generate-handler.js';

const pluginRoot = resolve(__dirname, '../..');
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

describe('release plugin foreign-repo defaults', () => {
  it('generate handler defaults registry to https://registry.npmjs.org when unconfigured', async () => {
    const repo = initTempGitRepo('kb-foreign-repo-');
    cleanups.push(repo.cleanup);

    const ctx = {
      cwd: repo.root,
      platform: {},
      runtime: {
        fs: {
          mkdir: vi.fn(async () => undefined),
          writeFile: vi.fn(async () => undefined),
        },
      },
    };

    const res = await generateHandler.execute(ctx as never, { body: { useLLM: false } } as never);
    expect(res.plan.registry).toBe('https://registry.npmjs.org');
  });

  it('manifest registry flag descriptions reference https://registry.npmjs.org', () => {
    const manifestSource = readFileSync(resolve(pluginRoot, 'src/manifest.ts'), 'utf8');
    expect(manifestSource).not.toContain('then https://npm.kblabs.ru');
    expect(manifestSource).not.toContain('default: KB Labs registry');
    expect(manifestSource).toContain('default: https://registry.npmjs.org');
    expect(manifestSource).toContain('default: config.registry, then https://registry.npmjs.org');
  });

  it.each(['dry-run.yaml', 'full-release.yaml', 'hotfix.yaml'])(
    'workflow template %s avoids pnpm kb and platform scope default',
    (templateName) => {
      const content = readFileSync(resolve(pluginRoot, 'src/workflows/templates', templateName), 'utf8');
      expect(content).not.toContain('pnpm kb ');
      expect(content).not.toMatch(/default:\s*platform\b/);
      expect(content).toMatch(/default:\s*root\b/);
      expect(content).toMatch(/run:\s*kb release /);
    },
  );
});
