import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createProjectRegistry } from '@kb-labs/core-project-registry';
import { loadPlatformConfig } from '../config-loader.js';
import { writeTestPlatformReceipt } from './platform-version-fixture.js';

let tmpDir: string;

function makePlatformDir(dir: string, configContents: unknown): void {
  writeTestPlatformReceipt(dir);
  mkdirSync(path.join(dir, 'node_modules', '@kb-labs', 'cli-bin'), { recursive: true });
  mkdirSync(path.join(dir, '.kb'), { recursive: true });
  writeFileSync(path.join(dir, '.kb', 'kb.config.jsonc'), JSON.stringify(configContents));
}

async function projectRegistration(projectRoot: string) {
  const env = { KB_HOME: path.join(tmpDir, 'kb-home') };
  const root = realpathSync(projectRoot);
  const registry = createProjectRegistry({ env });
  const existing = (await registry.list()).projects.find((entry) => entry.project.path === root);
  const project = existing?.project ?? (await registry.add(root)).project;
  return { env, projectId: project.id };
}

describe('loadPlatformConfig: local layer', () => {
  let originalCwd: string;

  async function loadConfig(platformRoot: string, projectRoot = platformRoot) {
    const resolvedPlatform = realpathSync(platformRoot);
    const resolvedProject = realpathSync(projectRoot);
    const registration = await projectRegistration(resolvedProject);
    return loadPlatformConfig({
      startDir: resolvedProject,
      env: { KB_HOME: path.join(tmpDir, 'kb-home'), KB_PLATFORM_ROOT: resolvedPlatform },
      loadEnvFile: false,
      projectId: registration.projectId,
    });
  }

  beforeAll(() => {
    originalCwd = process.cwd();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'kb-cfg-local-'));
  });

  afterEach(() => process.chdir(tmpDir));

  afterAll(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // case: S-404.1
  it('merges .kb/kb.config.local.jsonc over .kb/kb.config.jsonc into platformConfig and effectiveConfig', async () => {
    const platformRoot = path.join(tmpDir, 'local-overrides');
    makePlatformDir(platformRoot, {
      platform: {
        adapters: { llm: 'base-llm' },
        adapterOptions: { llm: { model: 'base-model', temperature: 0.2 } },
      },
      plugins: { finops: { enabled: false } },
    });
    const localPath = path.join(platformRoot, '.kb', 'kb.config.local.jsonc');
    writeFileSync(localPath, `{
      // Machine-local override
      "platform": { "adapterOptions": { "llm": { "model": "local-model" } } },
      "plugins": { "finops": { "enabled": true } }
    }`);

    const result = await loadConfig(platformRoot);
    expect(result.sources.local).toEqual([realpathSync(localPath)]);
    expect(result.platformConfig.adapterOptions?.llm).toEqual({
      model: 'local-model',
      temperature: 0.2,
    });
    expect(result.effectiveConfig?.plugins).toEqual({ finops: { enabled: true } });
  });

  // case: S-404.3
  it('keeps container override (.kb/kb.config.override.json) above local layer', async () => {
    const platformRoot = path.join(tmpDir, 'local-vs-container');
    makePlatformDir(platformRoot, {
      platform: { adapterOptions: { llm: { model: 'base-model' } } },
    });
    writeFileSync(path.join(platformRoot, '.kb', 'kb.config.local.jsonc'), JSON.stringify({
      platform: { adapterOptions: { llm: { model: 'local-model' } } },
    }));
    writeFileSync(path.join(platformRoot, '.kb', 'kb.config.override.json'), JSON.stringify({
      platform: { adapterOptions: { llm: { model: 'container-model' } } },
    }));

    const result = await loadConfig(platformRoot);
    expect(result.platformConfig.adapterOptions?.llm).toEqual({ model: 'container-model' });
  });

  // case: S-404.4
  it('fails closed with PlatformConfigError on malformed .kb/kb.config.local.jsonc', async () => {
    const platformRoot = path.join(tmpDir, 'local-malformed');
    makePlatformDir(platformRoot, {
      platform: { adapterOptions: { llm: { model: 'base-model' } } },
    });
    const localPath = path.join(platformRoot, '.kb', 'kb.config.local.jsonc');
    writeFileSync(localPath, '{ broken jsonc');

    await expect(loadConfig(platformRoot)).rejects.toMatchObject({
      name: 'PlatformConfigError',
      reason: 'parse',
      configPath: realpathSync(localPath),
    });
  });
});
