/**
 * Unit tests for `kb marketplace list`.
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
import { resolveCliQueryScope, CliScopeError } from '../../scope.js';
import listCommand from '../list.js';

const mockGet = vi.mocked(get);
const mockResolveScope = vi.mocked(resolveCliQueryScope);

const PACKAGES = [
  {
    id: '@kb-labs/commit',
    version: '2.1.0',
    source: 'registry',
    primaryKind: 'plugin',
    enabled: true,
    scope: 'project' as const,
  },
  {
    id: '@kb-labs/adapters-redis',
    version: '1.5.0',
    source: 'marketplace',
    primaryKind: 'adapter',
    enabled: false,
    scope: 'platform' as const,
  },
];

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

describe('marketplace list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveScope.mockResolvedValue({ scope: 'all', projectRoot: '/tmp/project-a', reason: 'flag' });
    mockGet.mockResolvedValue({ entries: PACKAGES, total: PACKAGES.length });
  });

  // case: S-342.12
  it('lists plugins and adapters in a table with Package, Kind, Version, Scope, Status, and Source columns', async () => {
    const ctx = makeCtx();
    const result = await listCommand.execute(ctx as any, { argv: [], flags: { scope: 'all' } } as any);

    expect(mockResolveScope).toHaveBeenCalledWith('/tmp/project-a', 'all');
    expect(mockGet).toHaveBeenCalledWith('/packages', { scope: 'all', projectRoot: '/tmp/project-a' });
    expect(result).toEqual({ packages: PACKAGES });
    expect(ctx.ui.success).toHaveBeenCalledTimes(1);
    const [summary, details] = ctx.ui.success.mock.calls[0]!;
    expect(summary).toContain('2 packages');
    const items = details?.sections?.[0]?.items as string[];
    expect(items[0]).toContain('Package');
    expect(items[0]).toContain('Kind');
    expect(items[0]).toContain('Version');
    expect(items[0]).toContain('Scope');
    expect(items[0]).toContain('Status');
    expect(items[0]).toContain('Source');
    expect(items[1]).toContain('@kb-labs/commit');
    expect(items[1]).toContain('plugin');
    expect(items[1]).toContain('2.1.0');
    expect(items[1]).toContain('project');
    expect(items[1]).toContain('enabled');
    expect(items[1]).toContain('registry');
    expect(items[2]).toContain('@kb-labs/adapters-redis');
    expect(items[2]).toContain('adapter');
    expect(items[2]).toContain('disabled');
  });

  // case: S-342.12
  it('filters by --kind and returns structured payload for --json without human output', async () => {
    mockResolveScope.mockResolvedValue({ scope: 'platform', reason: 'flag' });
    mockGet.mockResolvedValue({ entries: [PACKAGES[1]], total: 1 });
    const ctx = makeCtx();

    const result = await listCommand.execute(
      ctx as any,
      { argv: [], flags: { scope: 'platform', kind: 'adapter', json: true } } as any,
    );

    expect(mockGet).toHaveBeenCalledWith('/packages', { scope: 'platform', kind: 'adapter' });
    expect(result).toEqual({ packages: [PACKAGES[1]] });
    expect(ctx.ui.success).not.toHaveBeenCalled();
    expect(ctx.ui.info).not.toHaveBeenCalled();
  });

  // case: S-342.12
  it('prints an empty-state message when no packages are installed', async () => {
    mockGet.mockResolvedValue({ entries: [], total: 0 });
    const ctx = makeCtx();

    const result = await listCommand.execute(ctx as any, { argv: [], flags: {} } as any);

    expect(result).toEqual({ packages: [] });
    expect(ctx.ui.info).toHaveBeenCalledWith('No packages installed (scope=all, kind=all).');
  });

  // case: S-342.12
  it('returns validation error on invalid --kind or --scope', async () => {
    const ctx = makeCtx();
    const badKind = await listCommand.execute(ctx as any, { argv: [], flags: { kind: 'widget' } } as any);
    expect(badKind).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });

    mockResolveScope.mockRejectedValueOnce(new CliScopeError('SCOPE_INVALID', 'Invalid scope'));
    const badScope = await listCommand.execute(ctx as any, { argv: [], flags: { scope: 'invalid' } } as any);
    expect(badScope).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/) } });
  });

  // case: S-342.12
  it('returns a typed error envelope when the marketplace service request fails', async () => {
    mockGet.mockRejectedValue(new Error('Gateway unavailable'));
    const ctx = makeCtx();

    const result = await listCommand.execute(ctx as any, { argv: [], flags: { json: true } } as any);

    expect(result).toMatchObject({ ok: false, error: { code: expect.stringMatching(/^KB_/), message: expect.any(String) } });
  });
});
