import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConfigWriteError,
  patchProjectPluginSettings,
  patchUserPluginSettings,
  projectSettingsPath,
  resolvePluginSettingsDocument,
  userSettingsPath,
} from '../index.js';

const commitSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    llm: {
      type: 'object',
      properties: {
        temperature: { type: 'number', minimum: 0, maximum: 1 },
        maxTokens: { type: 'integer', minimum: 1 },
      },
      required: ['temperature', 'maxTokens'],
      additionalProperties: false,
    },
    git: {
      type: 'object',
      properties: {
        protectedBranches: { type: 'array', items: { type: 'string' } },
      },
      required: ['protectedBranches'],
      additionalProperties: false,
    },
  },
  required: ['enabled', 'llm', 'git'],
  additionalProperties: false,
};

const defaults = {
  enabled: true,
  llm: { temperature: 0.3, maxTokens: 500 },
  git: { protectedBranches: ['main'] },
};

const dirs: string[] = [];

async function makeTempRoots() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'kb-adr0064-'));
  dirs.push(base);
  const platformRoot = path.join(base, 'platform');
  const storeRoot = path.join(base, 'store');
  await mkdir(path.join(platformRoot, '.kb'), { recursive: true });
  await mkdir(storeRoot, { recursive: true });
  return { platformRoot, storeRoot };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('ADR-0064 plugin settings store & resolver', () => {
  // case: S-417.3
  it('applies atomic sparse batch PATCH and reset without materializing untouched defaults', async () => {
    const { platformRoot, storeRoot } = await makeTempRoots();
    const initial = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
      userOverridable: ['llm.temperature'],
    });
    expect(initial.provenance['llm.temperature']?.layer).toBe('manifest');

    const patched = await patchProjectPluginSettings({
      projectId: 'proj-a',
      root: storeRoot,
      configSection: 'commit',
      expectedRevision: initial.fileRevision,
      set: {
        'llm.temperature': 0.5,
        'git.protectedBranches': ['main', 'custom-protected'],
      },
      settingsSchema: commitSchema,
      baseSettings: initial.baseEffective,
    });
    expect(patched.changed).toBe(true);

    const rawText = await readFile(projectSettingsPath({ projectId: 'proj-a', root: storeRoot }), 'utf8');
    expect(rawText).toContain('custom-protected');
    expect(rawText).not.toContain('maxTokens');

    const afterPatch = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
    });
    expect(afterPatch.effective).toEqual({
      enabled: true,
      llm: { temperature: 0.5, maxTokens: 500 },
      git: { protectedBranches: ['main', 'custom-protected'] },
    });
    expect(afterPatch.provenance['llm.temperature']?.layer).toBe('project');
    expect(afterPatch.provenance['llm.maxTokens']?.layer).toBe('manifest');

    await patchProjectPluginSettings({
      projectId: 'proj-a',
      root: storeRoot,
      configSection: 'commit',
      expectedRevision: afterPatch.fileRevision,
      unset: ['llm.temperature'],
      settingsSchema: commitSchema,
      baseSettings: defaults,
    });

    const afterReset = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
    });
    expect((afterReset.effective.llm as { temperature: number }).temperature).toBe(0.3);
    expect(afterReset.provenance['llm.temperature']?.layer).toBe('manifest');
  });

  // case: S-417.5
  it('rejects invalid batch atomically and reports KB_CONFIG_CONFLICT on stale revision', async () => {
    const { platformRoot, storeRoot } = await makeTempRoots();
    const initial = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
    });

    await expect(
      patchProjectPluginSettings({
        projectId: 'proj-a',
        root: storeRoot,
        configSection: 'commit',
        expectedRevision: initial.fileRevision,
        set: { 'llm.maxTokens': 900, 'llm.temperature': 5 },
        settingsSchema: commitSchema,
        baseSettings: initial.baseEffective,
      }),
    ).rejects.toMatchObject({ code: 'KB_PLUGIN_SETTINGS_INVALID' });

    const unchanged = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
    });
    expect((unchanged.effective.llm as { maxTokens: number }).maxTokens).toBe(500);

    await patchProjectPluginSettings({
      projectId: 'proj-a',
      root: storeRoot,
      configSection: 'commit',
      expectedRevision: initial.fileRevision,
      set: { 'llm.maxTokens': 750 },
      settingsSchema: commitSchema,
      baseSettings: initial.baseEffective,
    });

    await expect(
      patchProjectPluginSettings({
        projectId: 'proj-a',
        root: storeRoot,
        configSection: 'commit',
        expectedRevision: initial.fileRevision,
        set: { 'llm.maxTokens': 800 },
        settingsSchema: commitSchema,
        baseSettings: initial.baseEffective,
      }),
    ).rejects.toBeInstanceOf(ConfigWriteError);

    await expect(
      patchProjectPluginSettings({
        projectId: 'proj-a',
        root: storeRoot,
        configSection: 'commit',
        expectedRevision: initial.fileRevision,
        set: { 'llm.maxTokens': 800 },
        settingsSchema: commitSchema,
        baseSettings: initial.baseEffective,
      }),
    ).rejects.toMatchObject({ code: 'KB_CONFIG_CONFLICT' });
  });

  // case: S-418.1
  it('enforces deny-by-default userOverridable allowlist on user-scoped writes', async () => {
    const { platformRoot, storeRoot } = await makeTempRoots();
    const base = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
      userOverridable: ['llm.temperature'],
      userId: 'alice',
      scope: 'user',
    });

    await patchUserPluginSettings({
      projectId: 'proj-a',
      userId: 'alice',
      root: storeRoot,
      configSection: 'commit',
      expectedRevision: base.fileRevision,
      set: { 'llm.temperature': 0.2 },
      settingsSchema: commitSchema,
      baseSettings: base.baseEffective,
      userOverridable: ['llm.temperature'],
    });

    await expect(
      patchUserPluginSettings({
        projectId: 'proj-a',
        userId: 'alice',
        root: storeRoot,
        configSection: 'commit',
        set: { 'llm.maxTokens': 999 },
        settingsSchema: commitSchema,
        baseSettings: base.baseEffective,
        userOverridable: ['llm.temperature'],
      }),
    ).rejects.toMatchObject({ code: 'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN' });

    await expect(
      patchUserPluginSettings({
        projectId: 'proj-a',
        userId: 'alice',
        root: storeRoot,
        configSection: 'commit',
        set: { 'git.protectedBranches': [] },
        settingsSchema: commitSchema,
        baseSettings: base.baseEffective,
        userOverridable: ['llm.temperature'],
      }),
    ).rejects.toMatchObject({ code: 'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN' });

    await expect(
      patchUserPluginSettings({
        projectId: 'proj-a',
        userId: 'alice',
        root: storeRoot,
        configSection: 'commit',
        set: { llm: { temperature: 0.2, maxTokens: 999 } },
        settingsSchema: commitSchema,
        baseSettings: base.baseEffective,
        userOverridable: ['llm.temperature'],
      }),
    ).rejects.toMatchObject({ code: 'KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN' });

    const resolvedAlice = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      settingsSchema: commitSchema,
      userOverridable: ['llm.temperature'],
      userId: 'alice',
      scope: 'user',
    });
    expect(resolvedAlice.effective.llm).toEqual({ temperature: 0.2, maxTokens: 500 });
    expect(resolvedAlice.provenance['llm.temperature']?.layer).toBe('user');
  });

  // case: S-418.2
  it('isolates user preferences per project and ignores them when userId is omitted', async () => {
    const { platformRoot, storeRoot } = await makeTempRoots();
    await writeFile(
      path.join(platformRoot, '.kb', 'kb.config.jsonc'),
      JSON.stringify({ plugins: { commit: { llm: { temperature: 0.4 } } } }),
    );
    await patchProjectPluginSettings({
      projectId: 'proj-a',
      root: storeRoot,
      configSection: 'commit',
      set: { 'llm.temperature': 0.5 },
      settingsSchema: commitSchema,
      baseSettings: { ...defaults, llm: { ...defaults.llm, temperature: 0.4 } },
    });
    await patchUserPluginSettings({
      projectId: 'proj-a',
      userId: 'alice',
      root: storeRoot,
      configSection: 'commit',
      set: { 'llm.temperature': 0.2 },
      settingsSchema: commitSchema,
      baseSettings: { ...defaults, llm: { ...defaults.llm, temperature: 0.5 } },
      userOverridable: ['llm.temperature'],
    });
    await patchUserPluginSettings({
      projectId: 'proj-a',
      userId: 'bob',
      root: storeRoot,
      configSection: 'commit',
      set: { 'llm.temperature': 0.8 },
      settingsSchema: commitSchema,
      baseSettings: { ...defaults, llm: { ...defaults.llm, temperature: 0.5 } },
      userOverridable: ['llm.temperature'],
    });

    expect(userSettingsPath({ projectId: 'proj-a', userId: 'alice', root: storeRoot }))
      .not.toBe(userSettingsPath({ projectId: 'proj-a', userId: 'bob', root: storeRoot }));

    const aliceA = await resolvePluginSettingsDocument({ platformRoot, projectId: 'proj-a', storeRoot, configSection: 'commit', defaults, userOverridable: ['llm.temperature'], userId: 'alice' });
    const bobA = await resolvePluginSettingsDocument({ platformRoot, projectId: 'proj-a', storeRoot, configSection: 'commit', defaults, userOverridable: ['llm.temperature'], userId: 'bob' });
    const aliceB = await resolvePluginSettingsDocument({ platformRoot, projectId: 'proj-b', storeRoot, configSection: 'commit', defaults, userOverridable: ['llm.temperature'], userId: 'alice' });
    const cronA = await resolvePluginSettingsDocument({ platformRoot, projectId: 'proj-a', storeRoot, configSection: 'commit', defaults, userOverridable: ['llm.temperature'] });

    expect((aliceA.effective.llm as { temperature: number }).temperature).toBe(0.2);
    expect((bobA.effective.llm as { temperature: number }).temperature).toBe(0.8);
    expect((aliceB.effective.llm as { temperature: number }).temperature).toBe(0.4);
    expect((cronA.effective.llm as { temperature: number }).temperature).toBe(0.5);
  });

  // case: S-418.5
  it('restores inherited project value after resetting a user preference', async () => {
    const { platformRoot, storeRoot } = await makeTempRoots();
    await patchProjectPluginSettings({
      projectId: 'proj-a',
      root: storeRoot,
      configSection: 'commit',
      set: { 'llm.temperature': 0.6 },
      settingsSchema: commitSchema,
      baseSettings: defaults,
    });
    const before = await patchUserPluginSettings({
      projectId: 'proj-a',
      userId: 'alice',
      root: storeRoot,
      configSection: 'commit',
      set: { 'llm.temperature': 0.1 },
      settingsSchema: commitSchema,
      baseSettings: { ...defaults, llm: { ...defaults.llm, temperature: 0.6 } },
      userOverridable: ['llm.temperature'],
    });
    await patchUserPluginSettings({
      projectId: 'proj-a',
      userId: 'alice',
      root: storeRoot,
      configSection: 'commit',
      expectedRevision: before.revisionAfter,
      unset: ['llm.temperature'],
      settingsSchema: commitSchema,
      baseSettings: { ...defaults, llm: { ...defaults.llm, temperature: 0.6 } },
      userOverridable: ['llm.temperature'],
    });
    const after = await resolvePluginSettingsDocument({
      platformRoot,
      projectId: 'proj-a',
      storeRoot,
      configSection: 'commit',
      defaults,
      userOverridable: ['llm.temperature'],
      userId: 'alice',
      scope: 'user',
    });
    expect((after.effective.llm as { temperature: number }).temperature).toBe(0.6);
    expect(after.provenance['llm.temperature']?.layer).toBe('project');
  });
});
