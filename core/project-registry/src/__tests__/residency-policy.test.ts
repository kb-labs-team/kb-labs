import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectExecutionResidency } from '@kb-labs/core-contracts';
import { ErrorEnvelopeError } from '@kb-labs/core-platform';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addProject, listProjects, showProject, toProjectSummary } from '../operations.js';
import {
  openProjectRegistryV2,
  provisionProjectRegistryV2,
} from '../project-registry-v2.js';
import { createProjectRegistry, parseRegistryFile } from '../registry.js';
import { deriveProjectId } from '../project-id.js';
import {
  assertCloudSyncAllowed,
  isAllowedCloudMetadataSyncPath,
  resolveExecutionTargetDecision,
} from '../residency-policy.js';

let sandbox: string;
let root: string;

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'kb-residency-')));
  root = join(sandbox, 'kb-home');
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function makeProject(name: string, withKb = true): string {
  const dir = join(sandbox, 'projects', name);
  mkdirSync(dir, { recursive: true });
  if (withKb) {
    mkdirSync(join(dir, '.kb'));
  }
  return dir;
}

describe('isAllowedCloudMetadataSyncPath', () => {
  // case: S-425.1
  it('permits only normalized project descriptor and plugin manifest catalog paths', () => {
    expect(isAllowedCloudMetadataSyncPath('project.json')).toBe(true);
    expect(isAllowedCloudMetadataSyncPath('package.json')).toBe(true);
    expect(isAllowedCloudMetadataSyncPath('manifests/commit/manifest.json')).toBe(true);
    expect(isAllowedCloudMetadataSyncPath('manifests/@kb-labs/commit/manifest.json')).toBe(true);
    expect(isAllowedCloudMetadataSyncPath('plugins/commit/dist/manifest.json')).toBe(true);
    expect(isAllowedCloudMetadataSyncPath('plugins/@kb-labs/commit/dist/manifest.json')).toBe(true);
  });

  // case: S-425.1
  it('denies empty, absolute, backslash, traversal, non-normalized, and null-byte paths', () => {
    const denied = [
      '',
      '   ',
      'project.json\0.txt',
      '\0',
      '/project.json',
      '/etc/passwd',
      'C:/project.json',
      'C:\\project.json',
      './project.json',
      '../project.json',
      'manifests/../project.json',
      'manifests/../.kb/kb.config.local.jsonc',
      'plugins/commit/../../.env',
      'manifests/./commit/manifest.json',
      'manifests\\commit\\manifest.json',
      'plugins\\commit\\dist\\manifest.json',
      'manifests//commit/manifest.json',
      'project.json/',
      'PROJECT.JSON',
      'manifests/%2e%2e/manifest.json',
      'manifests/.hidden/manifest.json',
      'plugins/.kb/dist/manifest.json',
    ];
    for (const candidate of denied) {
      expect(isAllowedCloudMetadataSyncPath(candidate), `expected "${candidate}" to be denied`).toBe(false);
    }
  });

  // case: S-425.1
  it('denies .kb/**, .kb/kb.config.local.jsonc, .env*, .git/**, keys, and non-catalog files', () => {
    const denied = [
      '.kb/kb.config.local.jsonc',
      '.kb/kb.config.json',
      '.kb/kb.config.jsonc',
      '.kb/kb.config.override.json',
      '.kb/projects.json',
      '.kb/nested/state.json',
      '.KB/kb.config.local.jsonc',
      '.env',
      '.env.local',
      '.env.production',
      'plugins/commit/.env',
      '.git/config',
      '.git/HEAD',
      'server.pem',
      'private.key',
      'cert.p12',
      'id_rsa',
      'id_rsa.pub',
      'manifests/commit/config.json',
      'manifests/commit/secret.key',
      'manifests/a/b/c/manifest.json',
      'plugins/commit/src/index.ts',
      'plugins/commit/package.json',
      'README.md',
    ];
    for (const candidate of denied) {
      expect(isAllowedCloudMetadataSyncPath(candidate), `expected "${candidate}" to be denied`).toBe(false);
    }
  });
});

describe('assertCloudSyncAllowed', () => {
  // case: S-425.1
  it('blocks cloud registration, sync, and telemetry for local-only projects with KB_CONFIG_CONFLICT', () => {
    let caught: unknown;
    try {
      assertCloudSyncAllowed({
        id: 'prj_0123456789abcdef',
        name: 'nda-client',
        executionResidency: 'local-only',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ErrorEnvelopeError);
    const envelopeError = caught as ErrorEnvelopeError;
    expect(envelopeError.envelope.code).toBe('KB_CONFIG_CONFLICT');
    expect(envelopeError.envelope.message).toBe(
      'Project "nda-client" (prj_0123456789abcdef) is locked to local-only execution; cloud registration, sync, and telemetry are blocked.',
    );
  });

  // case: S-425.1
  it('allows cloud sync checks for prefer-local, prefer-cloud, and unset residency', () => {
    expect(() => assertCloudSyncAllowed({ id: 'prj_0123456789abcdef', name: 'open', executionResidency: 'prefer-local' })).not.toThrow();
    expect(() => assertCloudSyncAllowed({ id: 'prj_0123456789abcdef', name: 'cloud', executionResidency: 'prefer-cloud' })).not.toThrow();
    expect(() => assertCloudSyncAllowed({ id: 'prj_0123456789abcdef', name: 'default' })).not.toThrow();
  });
});

describe('resolveExecutionTargetDecision', () => {
  // case: S-425.2
  it('defaults omitted residency and prefer-local/local-only to run-local regardless of cloud reachability', () => {
    expect(resolveExecutionTargetDecision({ cloudReachable: true })).toEqual({ action: 'run-local' });
    expect(resolveExecutionTargetDecision({ cloudReachable: false })).toEqual({ action: 'run-local' });
    expect(resolveExecutionTargetDecision({ residency: 'prefer-local', cloudReachable: true })).toEqual({ action: 'run-local' });
    expect(resolveExecutionTargetDecision({ residency: 'prefer-local', cloudReachable: false })).toEqual({ action: 'run-local' });
    expect(resolveExecutionTargetDecision({ residency: 'local-only', cloudReachable: true })).toEqual({ action: 'run-local' });
    expect(resolveExecutionTargetDecision({ residency: 'local-only', cloudReachable: false })).toEqual({ action: 'run-local' });
  });

  // case: S-425.2
  it('runs on cloud when residency is prefer-cloud and cloud is reachable', () => {
    expect(resolveExecutionTargetDecision({ residency: 'prefer-cloud', cloudReachable: true })).toEqual({ action: 'run-cloud' });
    expect(
      resolveExecutionTargetDecision({ residency: 'prefer-cloud', cloudReachable: true, localFallbackConfirmed: true }),
    ).toEqual({ action: 'run-cloud' });
  });

  // case: S-425.2
  it('requires explicit confirmation before falling back to local when prefer-cloud is unreachable', () => {
    expect(resolveExecutionTargetDecision({ residency: 'prefer-cloud', cloudReachable: false })).toEqual({
      action: 'confirm-local-fallback',
      prompt: 'Cloud unreachable — run locally?',
    });
    expect(
      resolveExecutionTargetDecision({ residency: 'prefer-cloud', cloudReachable: false, localFallbackConfirmed: false }),
    ).toEqual({
      action: 'confirm-local-fallback',
      prompt: 'Cloud unreachable — run locally?',
    });
    expect(
      resolveExecutionTargetDecision({ residency: 'prefer-cloud', cloudReachable: false, localFallbackConfirmed: true }),
    ).toEqual({
      action: 'run-local',
    });
  });
});

describe('project registry executionResidency persistence', () => {
  // case: S-425.1
  it('validates and persists executionResidency on add, addProject, setExecutionResidency, rename, and touch', async () => {
    const registry = createProjectRegistry({ root });
    const dir = makeProject('nda-app');

    const outcome = await addProject(registry, {
      path: dir,
      name: 'nda-app',
      executionResidency: 'local-only',
    });
    expect(outcome.status).toBe('added');
    expect(outcome.project.executionResidency).toBe('local-only');

    const reloaded = createProjectRegistry({ root });
    expect((await reloaded.getById(outcome.project.id)).project.executionResidency).toBe('local-only');

    const renamed = await reloaded.rename(outcome.project.id, 'nda-renamed');
    expect(renamed.project.executionResidency).toBe('local-only');

    const touched = await reloaded.touch(outcome.project.id);
    expect(touched.executionResidency).toBe('local-only');

    expect(reloaded.setExecutionResidency).toBeTypeOf('function');
    const updated = await reloaded.setExecutionResidency!(outcome.project.id, 'prefer-cloud');
    expect(updated.project.executionResidency).toBe('prefer-cloud');
    expect(updated.project.id).toBe(outcome.project.id);
    expect(updated.project.registrationId).toBe(outcome.project.registrationId);

    const disk = JSON.parse(readFileSync(registry.filePath, 'utf8')) as {
      projects: Array<{ executionResidency?: string }>;
    };
    expect(disk.projects[0]?.executionResidency).toBe('prefer-cloud');
  });

  // case: S-425.1
  it('omits executionResidency when unset and fails closed on invalid residency values', async () => {
    const registry = createProjectRegistry({ root });
    const dir = makeProject('plain-app');
    const { project } = await registry.add(dir);

    expect('executionResidency' in project).toBe(false);

    const invalid = 'cloud-only' as unknown as ProjectExecutionResidency;
    await expect(registry.add(makeProject('bad-app'), { executionResidency: invalid })).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
    await expect(addProject(registry, { path: makeProject('bad-op'), executionResidency: invalid })).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
    await expect(registry.setExecutionResidency!(project.id, invalid)).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
    await expect(registry.setExecutionResidency!('prj_0000000000000000', 'local-only')).rejects.toMatchObject({
      code: 'KB_PROJECT_UNKNOWN',
    });

    const corruptPath = join(root, 'projects.json');
    writeFileSync(
      corruptPath,
      JSON.stringify({
        schemaVersion: 1,
        projects: [
          {
            id: deriveProjectId(dir),
            path: dir,
            name: 'plain-app',
            status: 'active',
            addedAt: new Date().toISOString(),
            lastUsedAt: null,
            executionResidency: 'anywhere',
          },
        ],
      }),
    );
    expect(() => parseRegistryFile(readFileSync(corruptPath, 'utf8'), corruptPath)).toThrowError(
      expect.objectContaining({ code: 'KB_PROJECT_REGISTRY_CORRUPT' }),
    );
  });

  // case: S-425.1
  it('preserves and updates executionResidency in project registry v2', async () => {
    const dir = makeProject('v2-nda');
    const v2Root = await provisionProjectRegistryV2(sandbox);
    const v2 = openProjectRegistryV2(v2Root);

    const added = await v2.add(dir);
    expect('executionResidency' in added).toBe(false);

    const updated = await v2.setExecutionResidency(added.id, 'local-only');
    expect(updated.executionResidency).toBe('local-only');

    const reloaded = openProjectRegistryV2(v2Root);
    expect((await reloaded.getById(added.id)).executionResidency).toBe('local-only');

    const cleared = await reloaded.setExecutionResidency(added.id, null);
    expect('executionResidency' in cleared).toBe(false);
    expect((await openProjectRegistryV2(v2Root).getById(added.id)).executionResidency).toBeUndefined();
  });

  // case: S-425.1
  it('preserves executionResidency in toProjectSummary, listProjects, and showProject, and clears it with null', async () => {
    const registry = createProjectRegistry({ root });
    const dir = makeProject('summary-app');
    const added = await addProject(registry, {
      path: dir,
      name: 'summary-app',
      executionResidency: 'local-only',
    });

    const view = await registry.getById(added.project.id);
    expect(toProjectSummary(view).executionResidency).toBe('local-only');
    expect((await showProject(registry, added.project.id)).executionResidency).toBe('local-only');
    const listed = await listProjects(registry);
    expect(listed.projects.find((p) => p.id === added.project.id)?.executionResidency).toBe('local-only');

    const cleared = await registry.setExecutionResidency!(added.project.id, null);
    expect('executionResidency' in cleared.project).toBe(false);
    expect('executionResidency' in toProjectSummary(cleared)).toBe(false);
    expect('executionResidency' in (await showProject(registry, added.project.id))).toBe(false);

    const disk = JSON.parse(readFileSync(registry.filePath, 'utf8')) as {
      projects: Array<Record<string, unknown>>;
    };
    expect('executionResidency' in (disk.projects[0] ?? {})).toBe(false);
  });
});
