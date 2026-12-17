import { describe, expect, it, vi } from 'vitest';
import { StatusResponseSchema } from '../../../src/contracts/index.js';
import handler from '../../../src/rest/handlers/status-handler.js';

const exec = vi.fn();
const context = { cwd: '/test-release', api: { shell: { exec } } } as never;
vi.mock('@kb-labs/sdk', async (original) => ({
  ...await original<typeof import('@kb-labs/sdk')>(),
  findRepoRoot: async () => '/test-release',
  useConfig: async () => ({ flows: { platform: {} } }),
}));

describe('Studio RC status', () => {
  // case: S-377.2
  it('reports only Git observations even when a stable tag exists at the same commit', async () => {
    exec.mockResolvedValueOnce({ ok: true, stdout: 'platform-v1.0.0-rc.2\nplatform-v1.0.0\n' })
      .mockResolvedValueOnce({ ok: true, stdout: 'a'.repeat(40) });
    const response = await handler.execute(context,
      { query: { scope: 'root' }, params: {}, body: undefined });
    const status = StatusResponseSchema.parse(response);
    expect(status).toMatchObject({ gitRc: {
      tag: 'platform-v1.0.0-rc.2', commit: 'a'.repeat(40),
      source: 'git', validation: 'unknown', stableDecision: 'unknown',
    } });
    expect(StatusResponseSchema.safeParse({ ...status, gitRc: { ...status.gitRc, validation: 'passed' } }).success).toBe(false);
  });

  // case: S-377.2
  it('does not present a platform RC for a package scope', async () => {
    exec.mockClear();
    const response = await handler.execute(context,
      { query: { scope: 'other' }, params: {}, body: undefined });
    expect(response).not.toHaveProperty('gitRc');
    expect(exec).not.toHaveBeenCalled();
  });
});
