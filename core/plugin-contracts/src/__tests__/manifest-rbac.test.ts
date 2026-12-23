import { describe, expect, it } from 'vitest';
import {
  CliCommandDeclSchema,
  getSurfaceRequiredPermissions,
  validateManifest,
  validateManifestRbacDeclarations,
  type CliCommandDecl,
  type ManifestV3,
  type RestRouteDecl,
  type SseStreamDecl,
  type StudioMenuEntry,
  type StudioPageEntry,
  type StudioPanelEntry,
  type WebSocketChannelDecl,
} from '../index.js';

describe('ManifestV3 RBAC declarations & surface requiredPermissions (ADR-0063 §5)', () => {
  // case: S-403.1
  it('validates valid plugin capability declarations and expands canonical permission IDs', () => {
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@acme/release-pro',
      version: '1.2.0',
      rbac: {
        permissions: [
          {
            id: 'approve-prod',
            title: 'Approve Production Releases',
            defaultGrant: 'admin',
          },
          {
            id: 'plugin:@acme/release-pro:force-push',
            title: 'Force Push Tags',
            description: 'Allows rewriting release tags',
            defaultGrant: 'admin',
          },
        ],
      },
    };

    const res = validateManifestRbacDeclarations(manifest);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.canonicalPermissions).toEqual([
      'plugin:@acme/release-pro:approve-prod',
      'plugin:@acme/release-pro:force-push',
    ]);
    expect(validateManifest(manifest)).toEqual({ valid: true, errors: [] });
  });

  // case: S-403.1
  it('rejects reserved platform permissions, wildcard "*", Tier-1 "access", duplicates, and foreign plugin prefixes', () => {
    const badPlatform = validateManifestRbacDeclarations({
      id: '@acme/release-pro',
      rbac: {
        permissions: [{ id: 'users:write', title: 'Steal Users Write' }],
      },
    });
    expect(badPlatform.valid).toBe(false);
    expect(badPlatform.errors[0]).toContain('reserved platform permission "users:write"');

    const badWildcard = validateManifestRbacDeclarations({
      id: '@acme/release-pro',
      rbac: {
        permissions: [{ id: '*', title: 'Everything' }],
      },
    });
    expect(badWildcard.valid).toBe(false);
    expect(badWildcard.errors[0]).toContain('wildcard');

    const badForeign = validateManifestRbacDeclarations({
      id: '@acme/release-pro',
      rbac: {
        permissions: [
          {
            id: 'plugin:@acme/audit-helper:approve-prod',
            title: 'Cross-plugin hijack',
          },
        ],
      },
    });
    expect(badForeign.valid).toBe(false);
    expect(badForeign.errors[0]).toContain('foreign plugin permission');

    const badTier1 = validateManifestRbacDeclarations({
      id: '@acme/release-pro',
      rbac: {
        permissions: [{ id: 'access', title: 'Redeclare Tier 1' }],
      },
    });
    expect(badTier1.valid).toBe(false);
    expect(badTier1.errors[0]).toContain('Tier-1 access permission');

    const badDuplicate = validateManifestRbacDeclarations({
      id: '@acme/release-pro',
      rbac: {
        permissions: [
          { id: 'force-push', title: 'Short' },
          { id: 'plugin:@acme/release-pro:force-push', title: 'Canonical duplicate' },
        ],
      },
    });
    expect(badDuplicate.valid).toBe(false);
    expect(badDuplicate.errors[0]).toContain('duplicates capability');

    // validateManifest propagates RBAC validation failures
    const fullCheck = validateManifest({
      schema: 'kb.plugin/3',
      id: '@acme/release-pro',
      version: '1.0.0',
      rbac: {
        permissions: [{ id: 'users:write', title: 'Invalid' }],
      },
    });
    expect(fullCheck.valid).toBe(false);
    expect(fullCheck.errors.some((e) => e.includes('users:write'))).toBe(true);
  });

  // case: S-403.2
  // case: S-403.4
  // case: S-403.6
  it('normalizes requiredPermissions across CLI, REST, SSE, WS, and Studio surfaces while ignoring object PermissionSpec', () => {
    const cliCmd: CliCommandDecl = {
      path: 'release-pro approve',
      describe: 'Approve release',
      handler: './dist/cli/approve.js',
      permissions: { platform: { cache: true } },
      requiredPermissions: ['approve-prod', ' approve-prod '],
    };
    const restRoute: RestRouteDecl = {
      method: 'POST',
      path: '/publish',
      handler: './dist/rest/publish.js',
      permissions: { fs: { read: ['.'] } },
      requiredPermissions: ['approve-prod'],
    };
    const sseStream: SseStreamDecl = {
      path: '/events/prod-approvals',
      handler: './dist/sse/approvals.js',
      permissions: { platform: { events: true } },
      requiredPermissions: ['approve-prod'],
    };
    const wsChannel: WebSocketChannelDecl = {
      path: '/ws/release-control',
      handler: './dist/ws/control.js',
      permissions: { platform: { cache: true } },
      requiredPermissions: ['force-push'],
    };
    const studioPage: StudioPageEntry = {
      id: 'release.dashboard',
      title: 'Releases',
      route: '/releases',
      entry: './ReleaseDashboard',
      permissions: ['legacy-cap'],
      requiredPermissions: ['approve-prod', 'legacy-cap'],
    };
    const studioMenu: StudioMenuEntry = {
      id: 'release.menu',
      label: 'Releases',
      target: 'release.dashboard',
      permissions: ['approve-prod'],
    };
    const studioPanel: StudioPanelEntry = {
      entry: './ReleasePanel',
      requiredPermissions: ['force-push'],
    };

    expect(getSurfaceRequiredPermissions(cliCmd)).toEqual(['approve-prod']);
    expect(getSurfaceRequiredPermissions(restRoute)).toEqual(['approve-prod']);
    expect(getSurfaceRequiredPermissions(sseStream)).toEqual(['approve-prod']);
    expect(getSurfaceRequiredPermissions(wsChannel)).toEqual(['force-push']);
    expect(getSurfaceRequiredPermissions(studioPage)).toEqual(['approve-prod', 'legacy-cap']);
    expect(getSurfaceRequiredPermissions(studioMenu)).toEqual(['approve-prod']);
    expect(getSurfaceRequiredPermissions(studioPanel)).toEqual(['force-push']);

    expect(CliCommandDeclSchema.safeParse(cliCmd).success).toBe(true);
    expect(
      CliCommandDeclSchema.safeParse({ ...cliCmd, requiredPermissions: [123] }).success,
    ).toBe(false);
  });
});
