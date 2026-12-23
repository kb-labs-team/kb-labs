import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadEffectiveConfig } from '../api/effective-config.js';
import { projectOverlaysPath, projectSettingsPath } from '../project-settings-store.js';
import {
  buildConfigTrace,
  buildProvenance,
  loadGeneratedLayer,
  loadPlatformLocalLayer,
  resolveUserConfigFile,
} from '../user-config/layers.js';

let tmp: string;
let platform: string;
let project: string;
const projectId = 'prj_config_layers';

function storeRoot(): string {
  return path.join(tmp, 'platform-state');
}

function loadConfig(options: { platformRoot?: string } = {}) {
  return loadEffectiveConfig({ ...options, projectId, storeRoot: storeRoot() });
}

async function writeProjectSettings(contents: string): Promise<string> {
  const full = projectSettingsPath({ projectId, root: storeRoot() });
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, contents, 'utf8');
  return full;
}

async function writeProjectOverlay(name: string, contents: string): Promise<string> {
  const full = path.join(projectOverlaysPath({ projectId, root: storeRoot() }), name);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, contents, 'utf8');
  return full;
}

async function write(root: string, rel: string, contents: string): Promise<string> {
  const full = path.join(root, rel);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, contents, 'utf8');
  return full;
}

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-config-layers-'));
  platform = path.join(tmp, 'platform');
  project = path.join(tmp, 'project');
  await fsp.mkdir(platform, { recursive: true });
  await fsp.mkdir(project, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

describe('layer precedence: generated < platform user < project user < overlay', () => {
  beforeEach(async () => {
    await write(
      platform,
      '.kb/generated/topology.jsonc',
      `{ // written by the installer
        "gateway": { "port": 4000, "host": "127.0.0.1" },
        "platform": { "adapterOptions": { "llm": { "model": "generated-model", "baseURL": "http://gen" } } }
      }`,
    );
    await write(
      platform,
      '.kb/kb.config.jsonc',
      `{ "platform": { "adapterOptions": { "llm": { "model": "platform-model", "temperature": 0.2 } } },
         "gateway": { "host": "0.0.0.0" } }`,
    );
    await writeProjectSettings(`{ "gateway": { "host": "project.example" } }`);
  });

  it('project user config wins over platform user config, which wins over generated', async () => {
    const result = await loadConfig({ platformRoot: platform });
    expect(result?.data).toEqual({
      gateway: { port: 4000, host: 'project.example' },
      platform: { adapterOptions: { llm: { model: 'platform-model', baseURL: 'http://gen', temperature: 0.2 } } },
    });
  });

  it('reports which layer and file supplied every value', async () => {
    const result = await loadConfig({ platformRoot: platform });
    const p = result!.provenance;
    const generatedFile = path.join(platform, '.kb/generated/topology.jsonc');
    const platformFile = path.join(platform, '.kb/kb.config.jsonc');
    const projectFile = projectSettingsPath({ projectId, root: storeRoot() });

    expect(p['gateway.port']).toEqual({ layer: 'generated', source: generatedFile });
    expect(p['gateway.host']).toEqual({ layer: 'project', source: projectFile });
    expect(p['platform.adapterOptions.llm.baseURL']).toEqual({ layer: 'generated', source: generatedFile });
    expect(p['platform.adapterOptions.llm.model']).toEqual({ layer: 'platform', source: platformFile });
    expect(p['platform.adapterOptions.llm.temperature']).toEqual({ layer: 'platform', source: platformFile });
    expect(result!.generatedConfigPaths).toEqual([generatedFile]);
    expect(result!.layers.map((l) => l.layer)).toEqual(['generated', 'platform', 'project']);
  });

  it('attributes overlay values to the overlay layer', async () => {
    const overlay = await writeProjectOverlay('x.jsonc', '{ "gateway": { "port": 4100 } }');
    const result = await loadConfig({ platformRoot: platform });
    expect((result!.data.gateway as { port: number }).port).toBe(4100);
    expect(result!.provenance['gateway.port']).toEqual({ layer: 'overlay', source: overlay });
  });

  it('ignores generated files stored in the project repository', async () => {
    await write(project, '.kb/generated/local.json', '{ "gateway": { "port": 4200, "extra": true } }');
    const result = await loadConfig({ platformRoot: platform });
    expect(result!.provenance['gateway.port']).toMatchObject({ layer: 'generated', source: path.join(platform, '.kb/generated/topology.jsonc') });
    expect(result!.provenance['gateway.extra']).toBeUndefined();
    expect(result!.provenance['gateway.host']?.layer).toBe('project');
    expect(result!.generatedConfigPaths).toEqual([
      path.join(platform, '.kb/generated/topology.jsonc'),
    ]);
  });

  it('a user value replacing a generated object wipes the stale generated leaves from provenance', async () => {
    await writeProjectSettings('{ "gateway": "disabled" }');
    const result = await loadConfig({ platformRoot: platform });
    expect(result!.data.gateway).toBe('disabled');
    expect(result!.provenance.gateway?.layer).toBe('project');
    expect(Object.keys(result!.provenance).some((key) => key.startsWith('gateway.'))).toBe(false);
  });
});

describe('the generated layer is optional', () => {
  it('works unchanged when there is no .kb/generated directory', async () => {
    await write(project, '.kb/kb.config.json', '{ "a": 1 }');
    const result = await loadConfig();
    expect(result).toBeNull();
  });

  it('a generated layer alone is enough to produce a config', async () => {
    await write(platform, '.kb/generated/g.json', '{ "gateway": { "port": 1 } }');
    const result = await loadConfig({ platformRoot: platform });
    expect(result?.data).toEqual({ gateway: { port: 1 } });
  });

  it('skips unreadable generated files with a diagnostic and ignores non-json files', async () => {
    await write(platform, '.kb/generated/broken.json', '{ nope');
    await write(platform, '.kb/generated/README.md', '# not config');
    await write(platform, '.kb/generated/list.json', '[1]');
    const generated = await loadGeneratedLayer([platform]);
    expect(generated.files).toEqual([]);
    expect(generated.diagnostics.map((d) => d.code).sort()).toEqual(['CONFIG_NOT_OBJECT', 'JSON_PARSE_FAILED']);
  });

  it('applies generated files in lexicographic order, later files winning', async () => {
    await write(platform, '.kb/generated/10-a.json', '{ "k": "a", "only-a": 1 }');
    await write(platform, '.kb/generated/20-b.json', '{ "k": "b" }');
    const generated = await loadGeneratedLayer([platform, platform]);
    expect(generated.data).toEqual({ k: 'b', 'only-a': 1 });
    expect(generated.files).toHaveLength(2);
  });

  it('replaces generated arrays from a higher-precedence file', async () => {
    await write(platform, '.kb/generated/10-a.json', '{ "items": ["old"] }');
    await write(platform, '.kb/generated/20-b.json', '{ "items": ["new"] }');
    const generated = await loadGeneratedLayer([platform]);
    expect(generated.data).toEqual({ items: ['new'] });
  });
});

describe('array provenance', () => {
  it('project settings replace platform arrays', async () => {
    await write(platform, '.kb/generated/g.json', '{ "plugins": { "allow": ["a"] } }');
    await write(platform, '.kb/kb.config.jsonc', '{ "plugins": { "allow": ["b"] } }');
    await writeProjectSettings('{ "plugins": { "allow": ["c"] } }');
    const result = await loadConfig({ platformRoot: platform });
    expect((result!.data.plugins as { allow: string[] }).allow).toEqual(['c']);
    const entry = result!.provenance['plugins.allow']!;
    expect(entry.layer).toBe('project');
    expect(entry.contributors).toBeUndefined();
  });

  it('stops at an overlay because overlays replace arrays', () => {
    const provenance = buildProvenance(
      [
        { layer: 'platform', path: '/p', data: { x: [1] } },
        { layer: 'overlay', path: '/o', data: { x: [2] } },
      ],
      { x: [2] },
    );
    expect(provenance.x).toEqual({ layer: 'overlay', source: '/o' });
  });

  it('records lower-layer array sources explicitly appended by an overlay', () => {
    const provenance = buildProvenance(
      [
        { layer: 'generated', path: '/generated', data: { x: ['base'] } },
        { layer: 'overlay', path: '/overlay', data: { 'kb:merge': { x: 'append' }, x: ['extra'] } },
      ],
      { x: ['base', 'extra'] },
    );
    expect(provenance.x?.contributors).toEqual([
      { layer: 'overlay', source: '/overlay' },
      { layer: 'generated', source: '/generated' },
    ]);
  });
});

describe('one writer per file: config set never touches generated files', () => {
  it('writes the user config; the generated layer is untouched and still below it', async () => {
    const generatedFile = await write(platform, '.kb/generated/topology.json', '{ "gateway": { "port": 4000 } }');
    const before = await fsp.readFile(generatedFile, 'utf8');

    const userFile = await writeProjectSettings('{ "gateway": { "port": 4300 } }');

    expect(await fsp.readFile(generatedFile, 'utf8')).toBe(before);
    const result = await loadConfig({ platformRoot: platform });
    expect(result!.provenance['gateway.port']).toEqual({ layer: 'project', source: userFile });
    expect((result!.data.gateway as { port: number }).port).toBe(4300);
  });

  it('resolveUserConfigFile prefers an existing file over creating .jsonc', async () => {
    await write(project, '.kb/kb.config.json', '{}');
    expect(await resolveUserConfigFile(project)).toBe(path.join(project, '.kb', 'kb.config.json'));
  });
});

describe('local layer precedence and full provenance tracing', () => {
  // case: S-404.1
  // case: S-404.3
  it('orders generated < platform < local < container < project < overlay and records full trace history', async () => {
    const generatedFile = await write(
      platform,
      '.kb/generated/topology.jsonc',
      '{ "gateway": { "port": 4000 }, "platform": { "adapterOptions": { "llm": { "model": "gen-model", "temperature": 0.1 } } } }',
    );
    const platformFile = await write(
      platform,
      '.kb/kb.config.jsonc',
      '{ "platform": { "adapterOptions": { "llm": { "model": "base-model" } } } }',
    );
    const localFile = await write(
      platform,
      '.kb/kb.config.local.jsonc',
      '{ // local override\n "platform": { "adapterOptions": { "llm": { "model": "local-model", "apiKey": "local-secret" } } } }',
    );
    const containerFile = await write(
      platform,
      '.kb/kb.config.override.json',
      '{ "platform": { "adapterOptions": { "llm": { "model": "container-model" } } } }',
    );
    const projectFile = await writeProjectSettings('{ "gateway": { "port": 4100 } }');
    const overlayFile = await writeProjectOverlay('01.jsonc', '{ "gateway": { "port": 4200 } }');

    const result = await loadConfig({ platformRoot: platform });
    expect(result).not.toBeNull();
    expect(result!.localConfigPaths).toEqual([localFile]);
    expect(result!.layers.map((entry) => entry.layer)).toEqual([
      'generated',
      'platform',
      'local',
      'container',
      'project',
      'overlay',
    ]);

    const modelTrace = result!.trace['platform.adapterOptions.llm.model'];
    expect(modelTrace).toEqual({
      layer: 'container',
      source: containerFile,
      value: 'container-model',
      overridden: true,
      history: [
        { layer: 'generated', source: generatedFile, action: 'set', value: 'gen-model' },
        { layer: 'platform', source: platformFile, action: 'replace', value: 'base-model' },
        { layer: 'local', source: localFile, action: 'replace', value: 'local-model' },
        { layer: 'container', source: containerFile, action: 'replace', value: 'container-model' },
      ],
    });

    const apiKeyTrace = result!.trace['platform.adapterOptions.llm.apiKey'];
    expect(apiKeyTrace).toEqual({
      layer: 'local',
      source: localFile,
      value: 'local-secret',
      overridden: false,
      history: [{ layer: 'local', source: localFile, action: 'set', value: 'local-secret' }],
    });

    const portTrace = result!.trace['gateway.port'];
    expect(portTrace).toEqual({
      layer: 'overlay',
      source: overlayFile,
      value: 4200,
      overridden: true,
      history: [
        { layer: 'generated', source: generatedFile, action: 'set', value: 4000 },
        { layer: 'project', source: projectFile, action: 'replace', value: 4100 },
        { layer: 'overlay', source: overlayFile, action: 'replace', value: 4200 },
      ],
    });
  });

  // case: S-404.1
  it('buildConfigTrace distinguishes set, replace, and kb:merge append actions', () => {
    const trace = buildConfigTrace(
      [
        { layer: 'platform', path: '/p', data: { items: ['a'], mode: { nested: true } } },
        { layer: 'local', path: '/l', data: { 'kb:merge': { items: 'append' }, items: ['b'], mode: 'flat' } },
      ],
      { items: ['a', 'b'], mode: 'flat' },
    );

    expect(trace.items).toEqual({
      layer: 'local',
      source: '/l',
      value: ['a', 'b'],
      overridden: true,
      history: [
        { layer: 'platform', source: '/p', action: 'set', value: ['a'] },
        { layer: 'local', source: '/l', action: 'append', value: ['b'] },
      ],
    });
    expect(trace.mode).toEqual({
      layer: 'local',
      source: '/l',
      value: 'flat',
      overridden: true,
      history: [
        { layer: 'platform', source: '/p', action: 'set', value: { nested: true } },
        { layer: 'local', source: '/l', action: 'replace', value: 'flat' },
      ],
    });
  });

  // case: S-404.4
  it('treats missing local config as optional and rejects malformed local JSONC', async () => {
    const absent = await loadPlatformLocalLayer(platform);
    expect(absent.files).toEqual([]);
    expect(absent.diagnostics).toEqual([]);

    const broken = await write(platform, '.kb/kb.config.local.jsonc', '{ broken');
    await expect(loadConfig({ platformRoot: platform })).rejects.toMatchObject({
      name: 'PlatformConfigError',
      reason: 'parse',
      configPath: broken,
    });
  });
});
