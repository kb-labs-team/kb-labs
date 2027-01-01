import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IEntityRegistry, PlatformServices } from '@kb-labs/plugin-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import { ManifestScanner } from '../manifest-scanner.js';

const DRY_RUN_TEMPLATE = `name: Release Dry Run
version: '1.0.0'
on:
  manual: true
inputs:
  scope:
    type: string
    default: root
jobs:
  dry_run:
    runsOn: local
    steps:
      - name: Plan
        run: kb release plan --scope \${{ inputs.scope }} --json
`;

function createRegistry(pluginRoot: string, templates: Array<{ id: string; path: string; describe?: string; tags?: string[] }>): IEntityRegistry {
  return {
    listPlugins: () => [],
    queryEntities: () => [],
    snapshot: () => ({
      manifests: [
        {
          pluginId: '@kb-labs/release',
          pluginRoot,
          manifest: {
            schema: 'kb.plugin/3',
            id: '@kb-labs/release',
            version: '1.0.0',
            workflows: {
              handlers: [],
              templates,
            },
          },
        },
      ],
      entities: [],
      plugins: [],
      observations: [],
      schema: 'kb.registry/2',
      rev: 1,
      version: '1.0.0',
      generatedAt: new Date().toISOString(),
      partial: false,
      stale: false,
      source: { cwd: pluginRoot },
      requestIdentity: 'test',
      inputFingerprint: 'test',
      ts: Date.now(),
    }),
  } as unknown as IEntityRegistry;
}

describe('ManifestScanner — plugin workflow templates', () => {
  let pluginRoot: string;

  beforeEach(async () => {
    pluginRoot = await mkdtemp(join(tmpdir(), 'kb-manifest-templates-'));
    await writeFile(join(pluginRoot, 'package.json'), JSON.stringify({ name: '@kb-labs/release' }), 'utf-8');
    await mkdir(join(pluginRoot, 'dist', 'workflows', 'templates'), { recursive: true });
    await writeFile(join(pluginRoot, 'dist', 'workflows', 'templates', 'dry-run.yaml'), DRY_RUN_TEMPLATE, 'utf-8');
  });

  afterEach(async () => {
    await rm(pluginRoot, { recursive: true, force: true });
  });

  it('loads valid plugin workflow template YAML into input, inputSchema, and version even when pluginRoot is dist/', async () => {
    const logger = mockLogger();
    const scanner = new ManifestScanner({
      cliApi: createRegistry(join(pluginRoot, 'dist'), [
        {
          id: 'dry-run',
          path: './dist/workflows/templates/dry-run.yaml',
          describe: 'Preview release',
          tags: ['release', 'dry-run'],
        },
      ]),
      platform: { logger } as unknown as PlatformServices,
    });

    const workflows = await scanner.scanPlugins();
    const dryRun = workflows.find((w) => w.id === 'plugin:@kb-labs/release/dry-run');

    expect(dryRun).toBeDefined();
    expect(dryRun?.source).toBe('plugin');
    expect(dryRun?.version).toBe('1.0.0');
    expect(dryRun?.inputSchema).toEqual({
      scope: { type: 'string', default: 'root' },
    });
    expect(dryRun?.input).toMatchObject({
      name: 'Release Dry Run',
      version: '1.0.0',
      jobs: {
        dry_run: {
          runsOn: 'local',
        },
      },
    });
  });

  it('degrades gracefully when a plugin template file is missing or escapes plugin root', async () => {
    const logger = mockLogger();
    const scanner = new ManifestScanner({
      cliApi: createRegistry(pluginRoot, [
        { id: 'missing', path: './dist/workflows/templates/missing.yaml', describe: 'Missing' },
        { id: 'escape', path: '../../outside.yaml', describe: 'Escape' },
      ]),
      platform: { logger } as unknown as PlatformServices,
    });

    const workflows = await scanner.scanPlugins();
    const missing = workflows.find((w) => w.id === 'plugin:@kb-labs/release/missing');
    const escape = workflows.find((w) => w.id === 'plugin:@kb-labs/release/escape');

    expect(missing).toBeDefined();
    expect(missing?.input).toBeUndefined();
    expect(escape).toBeDefined();
    expect(escape?.input).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
