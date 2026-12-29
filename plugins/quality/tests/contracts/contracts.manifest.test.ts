import { describe, expect, it } from 'vitest';
import {
  QUALITY_HISTORY_COLLECTION,
  QUALITY_POLICY_PATH,
  QUALITY_RBAC_PERMISSIONS,
  pluginContractsManifest,
  contractsVersion,
} from '../../src/contracts/index.js';
import { manifest, readPermissions, writePolicyPermissions } from '../../src/manifest.js';

describe('@kb-labs/quality Manifest V3 & Contracts governance', () => {
  // case: S-475.2, S-475.4
  it('declares valid V3 manifest, RBAC defaultGrants, documentDatabase ownership, and Studio settings route', () => {
    expect(manifest.schema).toBe('kb.plugin/3');
    expect(manifest.id).toBe('@kb-labs/quality');
    expect(manifest.platform?.requires).toEqual(['cache', 'documentDatabase']);
    expect(manifest.platform?.optional).toEqual(['kvStore', 'analytics', 'logger']);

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
      'q',
    ]);

    expect(readPermissions.platform?.database?.document?.owns).toEqual([QUALITY_HISTORY_COLLECTION]);
    expect(readPermissions.platform?.database?.document?.ddl?.ownCollections).toBe(true);
    expect(readPermissions.quotas?.maxOutputBytes).toBe(32 * 1024 * 1024);
    expect(readPermissions.fs?.read).toContain('**');
    expect(readPermissions.fs?.write ?? []).toEqual([]);
  });

  // case: S-475.4
  it('scopes writePolicyPermissions strictly to .kb and .kb/quality.json without root ** write collision', () => {
    expect(writePolicyPermissions.fs?.read).toContain('**');
    expect(writePolicyPermissions.fs?.write).toEqual(['.kb', QUALITY_POLICY_PATH]);
    expect(writePolicyPermissions.fs?.write).not.toContain('**');
    expect(writePolicyPermissions.fs?.write).not.toContain('.');
  });

  // case: S-475.3, S-475.4
  it('complies with CLI verb naming, non-hyphenated segments, mutate --json flag, and contract parity', () => {
    const commands = manifest.cli?.commands ?? [];
    expect(commands.map((c) => c.path)).toEqual([
      'quality brief show',
      'quality diff',
      'quality debt list',
      'quality overview show',
      'quality ratchet update',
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
    expect(Object.keys(pluginContractsManifest.api.rest.routes)).toHaveLength(10);
    expect(manifest.rest?.routes).toHaveLength(10);
  });
});
