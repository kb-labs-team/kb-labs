import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'node:path';
import { mockCLIInput, createCapturedUI, createMockContext } from '@kb-labs/shared-testing-e2e/cli';

vi.mock('../../http.js', () => ({
  get: vi.fn(),
  post: vi.fn(),
}));

vi.mock('../../scope.js', () => ({
  resolveCliScope: vi.fn(),
  resolveCliQueryScope: vi.fn(),
  scopeBody: vi.fn(),
  CliScopeError: class CliScopeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
      this.name = 'CliScopeError';
    }
  },
}));

import { get, post } from '../../http.js';
import { resolveCliScope, resolveCliQueryScope, scopeBody } from '../../scope.js';
import installCommand from '../../commands/install.js';
import addCommand from '../../commands/plugins/add.js';
import listCommand from '../../commands/plugins/list.js';

const mockedGet = vi.mocked(get);
const mockedPost = vi.mocked(post);
const mockedResolveCliScope = vi.mocked(resolveCliScope);
const mockedResolveCliQueryScope = vi.mocked(resolveCliQueryScope);
const mockedScopeBody = vi.mocked(scopeBody);

beforeEach(() => {
  vi.resetAllMocks();
  mockedResolveCliScope.mockResolvedValue({ scope: 'platform', reason: 'explicit' } as never);
  mockedResolveCliQueryScope.mockResolvedValue({ scope: 'platform', reason: 'explicit' } as never);
  mockedScopeBody.mockReturnValue({ scope: 'platform' } as never);
});

describe('marketplace local plugin DX CLI (S-406)', () => {
  // case: S-406.1
  // case: S-406.2
  it('resolves relative local install paths against cwd and forwards --replace', async () => {
    mockedPost.mockResolvedValue({
      installed: [{ id: '@acme/local-demo', version: '2.121.0', primaryKind: 'plugin', source: 'local', signatureStatus: 'not-applicable' }],
      warnings: [],
      scope: 'platform',
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: '/Users/dev/work' });

    await installCommand.execute(ctx, mockCLIInput({
      argv: ['./plugins/demo'],
      flags: { scope: 'platform', replace: true, json: true },
    }));

    expect(mockedPost).toHaveBeenCalledWith('/packages/install', {
      specs: [path.resolve('/Users/dev/work', './plugins/demo')],
      dev: false,
      replace: true,
      scope: 'platform',
    });
  });

  // case: S-406.3
  it('allows absolute path when --external is set and forwards external: true', async () => {
    mockedPost.mockResolvedValue({
      id: '@acme/local-demo',
      version: '2.121.0',
      primaryKind: 'plugin',
      provides: ['plugin'],
      packageRoot: '/Users/dev/other/demo',
      scope: 'platform',
    });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: '/Users/dev/work' });

    await addCommand.execute(ctx, mockCLIInput({
      flags: { link: '/Users/dev/other/demo', external: true, scope: 'platform', json: true },
    }));

    expect(mockedPost).toHaveBeenCalledWith('/packages/link', {
      path: '/Users/dev/other/demo',
      external: true,
      scope: 'platform',
    });
  });

  // case: S-406.4
  it('displays unified version, source, and short digest in marketplace plugins list', async () => {
    mockedGet.mockResolvedValue({
      entries: [
        {
          id: '@acme/local-demo',
          version: '2.121.0',
          source: 'local',
          integrity: 'sha256-abcdef1234567890',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        },
        {
          id: '@kb-labs/commit',
          version: '2.121.0',
          source: 'marketplace',
          integrity: 'sha512-1234567890abcdef',
          primaryKind: 'plugin',
          provides: ['plugin'],
          enabled: true,
          scope: 'platform',
        },
      ],
      total: 2,
    });
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui });

    await listCommand.execute(ctx, mockCLIInput({ flags: { scope: 'platform' } }));

    const rendered = JSON.stringify(captured.success);
    expect(rendered).toContain('v2.121.0');
    expect(rendered).toContain('(local)');
    expect(rendered).toContain('sha256:abcdef12');
    expect(rendered).toContain('sha512:12345678');
  });
});
