/**
 * Unit tests for `kb marketplace info`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../http.js', () => ({
  get: vi.fn(),
}));

vi.mock('../../scope.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../scope.js')>();
  return {
    ...actual,
    resolveCliQueryScope: vi.fn(),
  };
});

import { get } from '../../http.js';
import { resolveCliQueryScope } from '../../scope.js';
import infoCommand from '../info.js';

const mockGet = vi.mocked(get);
const mockResolveScope = vi.mocked(resolveCliQueryScope);

function makeCtx() {
  return {
    host: 'cli',
    cwd: '/tmp/project-a',
    ui: {
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      json: vi.fn(),
    },
  };
}

describe('marketplace info', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue({ scope: 'all', projectRoot: '/tmp/project-a', reason: 'flag' });
  });

  // case: S-435.1
  it('prints studioRoute and permissions for an installed package', async () => {
    mockGet.mockResolvedValueOnce({
      entries: [{
        id: '@kb-labs/agents',
        version: '1.2.0',
        primaryKind: 'plugin',
        source: 'local',
        scope: 'platform',
        enabled: true,
        trust: 'trusted',
        permissions: ['fs:read', 'network:fetch'],
        studioRoute: '/p/agent',
      }],
      total: 1,
    });
    const ctx = makeCtx();
    const result = await infoCommand.execute(
      ctx as Parameters<typeof infoCommand.execute>[0],
      { argv: ['@kb-labs/agents'], flags: {} },
    );

    expect(result).toMatchObject({
      package: {
        id: '@kb-labs/agents',
        studioRoute: '/p/agent',
        permissions: ['fs:read', 'network:fetch'],
      },
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      '@kb-labs/agents@1.2.0',
      expect.objectContaining({
        sections: [expect.objectContaining({
          items: expect.arrayContaining([
            'Permissions: fs:read, network:fetch',
            'Open in Studio: /p/agent',
          ]),
        })],
      }),
    );
  });

  // case: S-435.1
  it('falls back to the Registry catalog endpoint when the package is not installed', async () => {
    mockGet
      .mockResolvedValueOnce({ entries: [], total: 0 })
      .mockResolvedValueOnce({
        handle: 'kb-labs',
        name: 'demo',
        primaryKind: 'plugin',
        stableVersion: '0.4.0',
        trust: 'trusted',
        meta: {
          identity: '@kb-labs/demo',
          version: '0.4.0',
          permissions: ['fs:read'],
        },
        versions: [{
          version: '0.4.0',
          integrity: 'sha256-abc',
          signatureStatus: 'verified',
        }],
      });
    const ctx = makeCtx();
    const result = await infoCommand.execute(
      ctx as Parameters<typeof infoCommand.execute>[0],
      { argv: ['@kb-labs/demo'], flags: { json: true } },
    );

    expect(mockGet).toHaveBeenNthCalledWith(1, '/packages', { scope: 'all', projectRoot: '/tmp/project-a' });
    expect(mockGet).toHaveBeenNthCalledWith(2, '/registry/catalog/packages/kb-labs/demo');
    expect(result).toEqual({
      package: {
        id: '@kb-labs/demo',
        version: '0.4.0',
        primaryKind: 'plugin',
        source: 'registry',
        enabled: false,
        trust: 'trusted',
        integrity: 'sha256-abc',
        signatureStatus: 'verified',
        permissions: ['fs:read'],
      },
    });
  });

  it('returns package: null when neither installed nor in the Registry catalog', async () => {
    mockGet
      .mockResolvedValueOnce({ entries: [], total: 0 })
      .mockRejectedValueOnce(new Error('404 Not Found'));
    const ctx = makeCtx();
    const result = await infoCommand.execute(
      ctx as Parameters<typeof infoCommand.execute>[0],
      { argv: ['@acme/missing'], flags: {} },
    );

    expect(result).toEqual({ package: null });
    expect(ctx.ui.info).toHaveBeenCalledWith('Package @acme/missing is not installed (all).');
  });
});
