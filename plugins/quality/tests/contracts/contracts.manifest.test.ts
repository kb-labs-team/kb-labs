import { describe, expect, it } from 'vitest';
import {
  QUALITY_ACTIVITY_REF_KIND,
  QUALITY_EXCEPTION_REQUESTS_COLLECTION,
  QUALITY_HISTORY_COLLECTION,
  QUALITY_RATCHETS_COLLECTION,
  QUALITY_RBAC_PERMISSIONS,
  QUALITY_ROUTES,
  QUALITY_SETTINGS_COLLECTION,
  pluginContractsManifest,
  contractsVersion,
} from '../../src/contracts/index.js';
import { manifest, readPermissions, writePolicyPermissions } from '../../src/manifest.js';

describe('@kb-labs/quality Manifest V3 & Contracts governance', () => {
  // case: S-475.2, S-475.4, S-475.6, S-475.7
  it('declares valid V3 manifest, RBAC defaultGrants, documentDatabase ownership, Activity references, and Studio settings route', () => {
    expect(manifest.schema).toBe('kb.plugin/3');
    expect(manifest.id).toBe('@kb-labs/quality');
    expect(manifest.configSection).toBe('quality');
    expect(manifest.platform?.requires).toEqual(['cache', 'documentDatabase']);
    expect(manifest.platform?.optional).toEqual(['kvStore', 'analytics', 'logger']);

    expect(manifest.activityReferences).toEqual([
      {
        kind: QUALITY_ACTIVITY_REF_KIND,
        permission: 'plugin:@kb-labs/quality:access',
        route: QUALITY_ROUTES.REFERENCE_STANDARD,
        href: '/p/quality?tab=standards&standard={id}',
      },
    ]);

    expect(manifest.rbac?.permissions).toEqual([
      expect.objectContaining({
        id: QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN,
        defaultGrant: 'developer',
      }),
      expect.objectContaining({
        id: QUALITY_RBAC_PERMISSIONS.MANAGE,
        defaultGrant: 'admin',
      }),
    ]);

    expect(manifest.settings?.userOverridable).toEqual(['defaultWindow']);
    expect(manifest.settings?.defaults).toMatchObject({
      defaultWindow: '30d',
      knipMode: 'cached',
      budgets: {
        prodFileLines: { warn: 600, error: 900 },
        testFileLines: { warn: 900, error: 1400 },
        maxNestingWarn: 6,
      },
    });
    expect(manifest.studio?.settings).toEqual({
      pageId: 'quality.overview',
      query: { view: 'settings' },
    });
    expect(manifest.studio?.pages[0]?.queryKeys).toEqual([
      'tab',
      'window',
      'view',
      'zone',
      'filter',
      'file',
      'standard',
      'rule',
      'q',
    ]);

    expect(readPermissions.platform?.database?.document?.owns).toEqual([
      QUALITY_HISTORY_COLLECTION,
      QUALITY_EXCEPTION_REQUESTS_COLLECTION,
      QUALITY_RATCHETS_COLLECTION,
      QUALITY_SETTINGS_COLLECTION,
    ]);
    expect(readPermissions.platform?.database?.document?.ddl?.ownCollections).toBe(true);
    expect(readPermissions.quotas?.maxOutputBytes).toBe(32 * 1024 * 1024);
    expect(readPermissions.fs?.read).toContain('**');
    expect(readPermissions.fs?.write ?? []).toEqual([]);
  });

  // case: S-475.4, S-475.6, S-475.7
  it('forbids workspace fs.write completely and scopes writePolicyPermissions strictly to @kb-labs/quality Activity & documentDatabase', () => {
    expect(writePolicyPermissions.fs?.read).toContain('**');
    expect(writePolicyPermissions.fs?.write ?? []).toEqual([]);
    expect(pluginContractsManifest.artifacts).toEqual({});
    expect(writePolicyPermissions.platform?.activity).toEqual({
      read: { sources: ['@kb-labs/quality'] },
      publish: true,
      update: true,
    });
  });

  // case: S-475.3, S-475.4, S-475.6
  it('complies with CLI verb naming, non-hyphenated segments, mutate --json flag, and contract parity', () => {
    const commands = manifest.cli?.commands ?? [];
    expect(commands.map((c) => c.path)).toEqual([
      'quality audit show',
      'quality brief show',
      'quality diff',
      'quality debt list',
      'quality overview show',
      'quality ratchet update',
      'quality ratchet request',
      'quality ratchet sync',
    ]);

    for (const cmd of commands) {
      for (const segment of cmd.path.split(' ')) {
        expect(segment).toMatch(/^[a-z]+$/);
      }
      if (cmd.operationType === 'mutate') {
        expect(cmd.flags?.some((f) => f.name === 'json' && f.type === 'boolean')).toBe(true);
      }
    }

    const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-.]+)?(?:\+[0-9A-Za-z-.]+)?$/;
    expect(semverPattern.test(contractsVersion)).toBe(true);
    expect(Object.keys(pluginContractsManifest.api.rest.routes)).toHaveLength(14);
    expect(manifest.rest?.routes).toHaveLength(14);
  });
});
