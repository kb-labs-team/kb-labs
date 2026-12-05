import { expect, it, vi } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/shared-testing-e2e/cli';

vi.mock('../../http.js', () => ({ get: vi.fn() }));
vi.mock('../../scope.js', () => ({
  resolveCliQueryScope: vi.fn().mockResolvedValue({ scope: 'project', projectRoot: '/project' }),
  CliScopeError: class extends Error {},
}));

import { get } from '../../http.js';
import listCommand from '../../commands/plugins/list.js';

// case: S-011.2
it('reports the recorded signature of a disabled plugin in the installed list', async () => {
  vi.mocked(get).mockResolvedValue({
    total: 1,
    entries: [{
      id: '@kb-labs/commit', version: '1.0.0', enabled: false,
      source: 'marketplace', scope: 'project', signatureStatus: 'verified',
    }],
  });
  const { ui, captured } = createCapturedUI();
  await listCommand.execute(createMockContext({ cwd: '/project', ui }), mockCLIInput({ flags: {} }));

  expect(JSON.stringify(captured.success)).toContain('@kb-labs/commit 1.0.0 (marketplace, signature verified)');
});
