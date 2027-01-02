import { afterEach, describe, expect, it, vi } from 'vitest';

const gatewayApiFetch = vi.hoisted(() => vi.fn());
const resolveProjectExecutionContext = vi.hoisted(() => vi.fn());
const findProjectContainingPath = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useEnv: (name: string) => name === 'KB_GATEWAY_URL' ? 'http://gateway.test' : undefined,
  getHostServiceAddress: (_service: string, environment: Record<string, string | undefined>) => {
    if (!environment.KB_GATEWAY_URL) { throw new Error('gateway address missing'); }
    return environment.KB_GATEWAY_URL.replace(/\/+$/, '');
  },
}));
vi.mock('@kb-labs/sdk/gateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kb-labs/sdk/gateway')>(),
  gatewayApiFetch,
}));
vi.mock('@kb-labs/core-project-registry', () => ({
  createProjectRegistry: () => ({}),
  resolveProjectExecutionContext,
  findProjectContainingPath,
}));

import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { trustGrant, trustRevoke } from '../commands/trust.js';

function makeContext(): PluginCommandContextV3 {
  return {
    host: 'cli',
    cwd: '/tmp',
    ui: { success: vi.fn() },
    logger: new NoOpLogger(),
  } as unknown as PluginCommandContextV3;
}

describe('kb marketplace trust grant', () => {
  afterEach(() => {
    gatewayApiFetch.mockReset();
    resolveProjectExecutionContext.mockReset();
    findProjectContainingPath.mockReset();
  });

  // case: S-433.4
  it('forwards installed plugin manifest permissions so pinned grant matches REST checks', async () => {
    const manifestPermissions = { fs: { mode: 'readWrite', allow: ['.kb/commit/**'] } };
    gatewayApiFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        entries: [{
          id: '@kb-labs/commit',
          version: '2.121.0',
          primaryKind: 'plugin',
          source: 'marketplace',
          artifactSha256: 'a'.repeat(64),
          resolvedPath: '.kb/marketplace/plugins/commit',
        }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          manifests: [{
            pluginId: '@kb-labs/commit',
            manifest: { permissions: manifestPermissions },
          }],
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } },
      }), { status: 200 }));

    const result = await trustGrant.execute(
      makeContext(),
      { argv: ['@kb-labs/commit'], flags: { scope: 'platform', json: true } },
    );

    expect(result).toEqual({ grant: { id: '@kb-labs/commit', mode: 'pinned' } });
    expect(gatewayApiFetch).toHaveBeenNthCalledWith(
      2,
      new URL('http://gateway.test/api/v1/plugins/registry'),
      expect.objectContaining({ method: 'GET' }),
      { gatewayUrl: 'http://gateway.test' },
    );
    const grantCall = gatewayApiFetch.mock.calls[2];
    expect(grantCall?.[0]).toEqual(new URL('http://gateway.test/api/v1/marketplace/trust/grant'));
    expect(JSON.parse(String(grantCall?.[1]?.body))).toMatchObject({
      id: '@kb-labs/commit',
      kind: 'plugin',
      scope: 'platform',
      version: '2.121.0',
      artifactSha256: 'a'.repeat(64),
      permissions: manifestPermissions,
    });
  });

  // case: S-433.4
  it('falls back to the first active project registry when /api/v1/plugins/registry returns 404', async () => {
    const manifestPermissions = { platform: { llm: true } };
    gatewayApiFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        entries: [{
          id: '@kb-labs/commit',
          version: '2.121.0',
          primaryKind: 'plugin',
          source: 'marketplace',
          artifactSha256: 'b'.repeat(64),
          resolvedPath: '.kb/marketplace/plugins/commit',
        }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: false,
        error: { code: 'KB_NOT_FOUND', message: 'Not found' },
      }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: [{ id: 'prj_demo', status: 'active' }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          manifests: [{
            pluginId: '@kb-labs/commit',
            manifest: { permissions: manifestPermissions },
          }],
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } },
      }), { status: 200 }));

    const result = await trustGrant.execute(
      makeContext(),
      { argv: ['@kb-labs/commit'], flags: { scope: 'platform', json: true } },
    );

    expect(result).toEqual({ grant: { id: '@kb-labs/commit', mode: 'pinned' } });
    expect(gatewayApiFetch).toHaveBeenNthCalledWith(
      3,
      new URL('http://gateway.test/api/v1/projects'),
      expect.objectContaining({ method: 'GET' }),
      { gatewayUrl: 'http://gateway.test' },
    );
    expect(gatewayApiFetch).toHaveBeenNthCalledWith(
      4,
      new URL('http://gateway.test/api/v1/projects/prj_demo/rest/plugins/registry'),
      expect.objectContaining({ method: 'GET' }),
      { gatewayUrl: 'http://gateway.test' },
    );
    const grantCall = gatewayApiFetch.mock.calls[4];
    expect(JSON.parse(String(grantCall?.[1]?.body))).toMatchObject({
      id: '@kb-labs/commit',
      artifactSha256: 'b'.repeat(64),
      permissions: manifestPermissions,
    });
  });

  // case: S-433.4
  it('resolves explicit --project-id before CWD project discovery when --scope project is run outside any project', async () => {
    const manifestPermissions = { platform: { llm: true } };
    resolveProjectExecutionContext.mockResolvedValueOnce({
      projectId: 'prj_remote',
      projectRoot: '/projects/remote',
    });
    gatewayApiFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        entries: [{
          id: '@kb-labs/commit',
          version: '2.121.0',
          primaryKind: 'plugin',
          source: 'marketplace',
          artifactSha256: 'c'.repeat(64),
          resolvedPath: '.kb/marketplace/plugins/commit',
        }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: {
          manifests: [{
            pluginId: '@kb-labs/commit',
            manifest: { permissions: manifestPermissions },
          }],
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { grant: { id: '@kb-labs/commit', mode: 'pinned' } },
      }), { status: 200 }));

    const result = await trustGrant.execute(
      { ...makeContext(), cwd: '/' } as unknown as PluginCommandContextV3,
      { argv: ['@kb-labs/commit'], flags: { scope: 'project', 'project-id': 'prj_remote', json: true } },
    );

    expect(result).toEqual({ grant: { id: '@kb-labs/commit', mode: 'pinned' } });
    expect(resolveProjectExecutionContext).toHaveBeenCalledWith(expect.anything(), 'prj_remote');
    expect(gatewayApiFetch).toHaveBeenNthCalledWith(
      1,
      new URL('http://gateway.test/api/v1/marketplace/packages?scope=project&projectRoot=%2Fprojects%2Fremote'),
      expect.objectContaining({ method: 'GET' }),
      { gatewayUrl: 'http://gateway.test' },
    );
    const grantCall = gatewayApiFetch.mock.calls[2];
    expect(JSON.parse(String(grantCall?.[1]?.body))).toMatchObject({
      id: '@kb-labs/commit',
      scope: 'project',
      projectId: 'prj_remote',
      projectRoot: '/projects/remote',
      permissions: manifestPermissions,
    });
  });

  // case: S-433.4
  it('resolves projectId symmetrically for trust revoke --scope project and fails closed without one', async () => {
    gatewayApiFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true,
      data: { revoked: true },
    }), { status: 200 }));

    const result = await trustRevoke.execute(
      { ...makeContext(), cwd: '/' } as unknown as PluginCommandContextV3,
      { argv: ['@kb-labs/commit'], flags: { scope: 'project', 'project-id': 'prj_remote', json: true } },
    );

    expect(result).toEqual({ revoked: true });
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      id: '@kb-labs/commit',
      scope: 'project',
      projectId: 'prj_remote',
    });

    const missing = await trustRevoke.execute(
      { ...makeContext(), cwd: '/' } as unknown as PluginCommandContextV3,
      { argv: ['@kb-labs/commit'], flags: { scope: 'project', json: true } },
    );

    expect(missing).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
    expect(gatewayApiFetch).toHaveBeenCalledTimes(1);
  });

  // case: S-350.4
  it('matches an installed adapter by entry.package and forwards its canonical id on trust grant', async () => {
    gatewayApiFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        entries: [{
          id: 'custom-manifest-id',
          package: '@vendor/custom-adapter',
          version: '1.2.3',
          primaryKind: 'adapter',
          source: 'local',
          artifactSha256: 'b'.repeat(64),
          resolvedPath: '.kb/marketplace/adapters/custom',
        }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        data: { grant: { id: 'custom-manifest-id', mode: 'pinned' } },
      }), { status: 200 }));

    const result = await trustGrant.execute(
      makeContext(),
      { argv: ['@vendor/custom-adapter'], flags: { scope: 'platform', json: true } },
    );

    expect(result).toEqual({ grant: { id: 'custom-manifest-id', mode: 'pinned' } });
    expect(JSON.parse(String(gatewayApiFetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      id: 'custom-manifest-id',
      kind: 'adapter',
      version: '1.2.3',
      artifactSha256: 'b'.repeat(64),
    });
  });
});
