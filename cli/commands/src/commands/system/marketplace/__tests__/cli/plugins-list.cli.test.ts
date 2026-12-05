import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/shared-testing-e2e/cli';

vi.mock('../../http.js', () => ({ get: vi.fn() }));
vi.mock('../../scope.js', () => ({
  resolveCliQueryScope: vi.fn(),
  CliScopeError: class CliScopeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) { super(message); this.code = code; this.name = 'CliScopeError'; }
  },
}));

import { get } from '../../http.js';
import { resolveCliQueryScope } from '../../scope.js';
import listCommand from '../../commands/plugins/list.js';
import { marketplaceGroup } from '../../index.js';

const mockedGet = vi.mocked(get);
const mockedResolve = vi.mocked(resolveCliQueryScope);
const listDefinition = marketplaceGroup.subgroups?.find(group => group.name === 'plugins')?.commands
  .find(command => command.name === 'list');

beforeEach(() => {
  vi.resetAllMocks();
  mockedResolve.mockResolvedValue({ scope: 'project', projectRoot: '/workspace', reason: 'auto-detect' });
});

describe('marketplace:plugins:list query scope', () => {
  it('exposes all as a valid read-only scope and requests both platform and project entries', async () => {
    expect(listDefinition?.flags).toContainEqual(expect.objectContaining({
      name: 'scope', choices: ['platform', 'project', 'all'],
    }));
    mockedResolve.mockResolvedValue({ scope: 'all', projectRoot: '/workspace', reason: 'flag' });
    const result = { entries: [], total: 0 };
    mockedGet.mockResolvedValue(result);

    const output = await listCommand.execute(createMockContext({ cwd: '/workspace' }), mockCLIInput({
      argv: [], flags: { scope: 'all', json: true },
    }));

    expect(mockedResolve).toHaveBeenCalledWith('/workspace', 'all');
    expect(mockedGet).toHaveBeenCalledWith('/packages', { kind: 'plugin', scope: 'all', projectRoot: '/workspace' });
    expect(output).toEqual(result);
  });

  it('returns a validation failure and does not request the API when scope resolution rejects a value', async () => {
    const { CliScopeError } = await import('../../scope.js');
    mockedResolve.mockRejectedValue(new CliScopeError('SCOPE_INVALID', '--scope must be one of: platform, project, all'));

    const output = await listCommand.execute(createMockContext({ cwd: '/workspace' }), mockCLIInput({
      argv: [], flags: { scope: 'invalid' },
    }));

    expect(output).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });
    expect(mockedGet).not.toHaveBeenCalled();
  });
});
