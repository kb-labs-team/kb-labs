import { describe, expect, it, vi } from 'vitest';
import { confirmConfiguredProjectGateway } from '../configured-project-gateway.js';

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), get: vi.fn() }));
vi.mock('@kb-labs/sdk/gateway', () => ({ gatewayApiFetch: mocks.fetch }));
vi.mock('@kb-labs/core-project-registry', () => ({
  createProjectRegistry: () => ({ get: mocks.get }),
}));

describe('configured project Gateway', () => {
  const target = { gatewayUrl: 'http://127.0.0.1:4020', installationId: 'install-a', platformRoot: '/platform' };
  const input = { target, explicitGatewayUrl: target.gatewayUrl, projectId: 'prj_a', env: {} };

  // case: S-198.14
  it('accepts only the authenticated record for the same registered root', async () => {
    mocks.get.mockResolvedValue({ project: { id: 'prj_a', path: '/repo', status: 'active' }, pathExists: true });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {
      id: 'prj_a', path: '/repo', status: 'active', pathExists: true,
    } })));
    await expect(confirmConfiguredProjectGateway(input)).resolves.toBe(true);
    expect(mocks.fetch).toHaveBeenCalledWith('http://127.0.0.1:4020/api/v1/projects/prj_a', {}, {
      gatewayUrl: target.gatewayUrl, platformRoot: target.platformRoot,
    });
  });

  // case: S-198.14
  it.each([
    { id: 'prj_a', path: '/other', status: 'active', pathExists: true },
    { id: 'prj_b', path: '/repo', status: 'active', pathExists: true },
    { id: 'prj_a', path: '/repo', status: 'disabled', pathExists: true },
    { id: 'prj_a', path: '/repo', status: 'active', pathExists: false },
  ])('rejects a mismatched host record %o', async (record) => {
    mocks.get.mockResolvedValue({ project: { id: 'prj_a', path: '/repo', status: 'active' }, pathExists: true });
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ ok: true, data: record })));
    await expect(confirmConfiguredProjectGateway(input)).resolves.toBe(false);
  });

  // case: S-198.14
  it('does not contact an unverified or different Gateway', async () => {
    mocks.fetch.mockClear();
    await expect(confirmConfiguredProjectGateway({ ...input, target: { ...target, installationId: undefined } })).resolves.toBe(false);
    await expect(confirmConfiguredProjectGateway({ ...input, explicitGatewayUrl: 'http://127.0.0.1:4021' })).resolves.toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
