import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/shared-testing-e2e/cli';

vi.mock('../../http.js', () => ({ get: vi.fn() }));

import { get } from '../../http.js';
import searchCommand from '../../commands/plugins/search.js';
import { marketplaceGroup } from '../../index.js';

const mockedGet = vi.mocked(get);
const pluginCommands = marketplaceGroup.subgroups?.find(group => group.name === 'plugins')?.commands ?? [];

beforeEach(() => vi.resetAllMocks());

describe('marketplace:plugins:search', () => {
  // case: S-010.9
  it('searches only the Marketplace Registry plugin catalog and returns JSON listings', async () => {
    const result = { entries: [{
      id: '@journey/studio-smoke', version: '1.0.1', primaryKind: 'plugin', provides: ['plugin'],
      description: 'Local Marketplace journey fixture',
    }] };
    mockedGet.mockResolvedValue(result);
    const { ui, captured } = createCapturedUI();

    const output = await searchCommand.execute(createMockContext({ cwd: '/workspace', ui }), mockCLIInput({
      argv: ['studio', 'smoke'], flags: { json: true },
    }));

    expect(mockedGet).toHaveBeenCalledWith('/catalog', { q: 'studio smoke', kind: 'plugin' });
    expect(output).toEqual({ ...result, total: 1 });
    expect(captured.success).toEqual([]);
  });

  it('requires a non-empty search query without calling the Marketplace', async () => {
    const output = await searchCommand.execute(createMockContext({ cwd: '/workspace' }), mockCLIInput({ argv: [], flags: {} }));
    expect(mockedGet).not.toHaveBeenCalled();
    expect(output).toMatchObject({ ok: false });
  });

  it('registers search under marketplace plugins and JSON on the installed list', () => {
    expect(pluginCommands.map(command => command.name)).toContain('search');
    expect(pluginCommands.find(command => command.name === 'search')?.flags)
      .toContainEqual(expect.objectContaining({ name: 'json', type: 'boolean' }));
    expect(pluginCommands.find(command => command.name === 'list')?.flags)
      .toContainEqual(expect.objectContaining({ name: 'json', type: 'boolean' }));
  });
});
