/**
 * Unit tests for `kb marketplace search`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../http.js', () => ({
  get: vi.fn(),
}));

import { get } from '../../http.js';
import searchCommand from '../search.js';

const mockGet = vi.mocked(get);

const CATALOG = [
  {
    handle: 'kb-labs',
    name: 'commit',
    fullName: 'kb-labs/commit',
    identity: '@kb-labs/commit',
    version: '2.1.0',
    description: 'AI commit generator',
    primaryKind: 'plugin',
    trust: 'trusted',
  },
  {
    handle: 'kb-labs',
    name: 'adapters-redis',
    fullName: 'kb-labs/adapters-redis',
    identity: '@kb-labs/adapters-redis',
    version: '1.5.0',
    description: 'Redis cache adapter',
    primaryKind: 'adapter',
    trust: 'trusted',
  },
];

function makeCtx() {
  return {
    host: 'cli',
    cwd: '/tmp',
    ui: {
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      json: vi.fn(),
    },
  };
}

describe('marketplace search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue(CATALOG);
  });

  // case: S-342.7
  it('queries the Registry catalog and renders matching packages', async () => {
    const ctx = makeCtx();
    const result = await searchCommand.execute(ctx as any, { argv: ['commit'], flags: {} } as any);

    expect(mockGet).toHaveBeenCalledWith('/registry/catalog/packages', { q: 'commit' });
    expect(result).toEqual(CATALOG);
    expect(ctx.ui.success).toHaveBeenCalledWith(
      '2 packages found',
      expect.objectContaining({
        sections: [expect.objectContaining({
          items: expect.arrayContaining([
            '@kb-labs/commit@2.1.0 (plugin · trusted) — AI commit generator',
          ]),
        })],
      }),
    );
  });

  // case: S-342.7
  it('filters by --kind and returns JSON array directly for --json', async () => {
    const ctx = makeCtx();
    const result = await searchCommand.execute(ctx as any, { argv: [], flags: { kind: 'adapter', json: true } } as any);

    expect(mockGet).toHaveBeenCalledWith('/registry/catalog/packages', {});
    expect(result).toEqual([CATALOG[1]]);
    expect(ctx.ui.success).not.toHaveBeenCalled();
  });

  // case: S-342.7
  it('prints an empty-state message when no packages match', async () => {
    mockGet.mockResolvedValue([]);
    const ctx = makeCtx();
    const result = await searchCommand.execute(ctx as any, { argv: ['missing'], flags: {} } as any);

    expect(result).toEqual([]);
    expect(ctx.ui.info).toHaveBeenCalledWith('No Registry packages matched "missing".');
  });

  // case: S-342.7
  it('returns a typed error envelope when the catalog request fails', async () => {
    mockGet.mockRejectedValue(new Error('Catalog unreachable'));
    const ctx = makeCtx();
    const result = await searchCommand.execute(ctx as any, { argv: [], flags: { json: true } } as any);

    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String) } });
  });

  // case: S-342.13
  it('handles an unconfigured Registry catalog response gracefully', async () => {
    mockGet.mockResolvedValue({ packages: [], configured: false });
    const ctx = makeCtx();
    const result = await searchCommand.execute(ctx as any, { argv: [], flags: {} } as any);

    expect(result).toEqual([]);
    expect(ctx.ui.info).toHaveBeenCalledWith(expect.stringContaining('not configured'));
  });
});
