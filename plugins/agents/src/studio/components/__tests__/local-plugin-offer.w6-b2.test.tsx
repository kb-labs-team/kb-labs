// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Turn } from '../../../contracts/turn.js';
import { LocalPluginOffer } from '../LocalPluginOffer.js';

const request = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/sdk/studio', () => ({
  studioFetch: request,
  usePluginI18n: () => ({ t: (_key: string, _args: unknown, fallback: string) => fallback }),
  UIButton: ({ children, disabled, onClick }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    <button disabled={disabled} onClick={onClick}>{children}</button>,
}));

const item = { builtAt: 150, finishedAt: 160, id: 'queue', version: '1.0.0', route: '/p/queue', path: '/project/.kb/plugins/queue', permissions: {}, linked: false };
const turn: Turn = {
  id: 'one', type: 'assistant', status: 'completed', sequence: 2,
  startedAt: new Date(100).toISOString(), completedAt: new Date(200).toISOString(),
  metadata: { agentId: 'native', projectRootChanges: true, fileChanges: [{
    changeId: 'a', filePath: '.kb/plugins/queue/src/page.tsx', operation: 'write', timestamp: '', isNew: true, sizeAfter: 30,
  }] },
  steps: [{ id: 'build', type: 'tool_use', toolName: 'shell_exec', timestamp: '', status: 'done', success: true,
    input: { cwd: item.path, command: 'npm run verify' } }],
};
afterEach(() => { cleanup(); request.mockReset(); });

async function connect() {
  render(<LocalPluginOffer projectId="one" slug="queue" turn={turn} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Connect plugin' }));
}

// case: S-468.12
it('requires a new click if permissions change between review and connect', async () => {
  request.mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, permissions: { env: { read: ['KB_*'] } } });
  await connect();
  expect((await screen.findByRole('alert')).textContent).toContain('changed');
  expect(screen.getByText(/KB_\*/)).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(2);
});

// case: S-468.12
it('never claims success for a failed grant and can resume without linking twice', async () => {
  request.mockResolvedValueOnce(item).mockResolvedValueOnce(item).mockResolvedValueOnce({ id: item.id })
    .mockRejectedValueOnce(new Error('Grant failed')).mockResolvedValueOnce({ ...item, linked: true })
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ plugins: [{ pluginId: item.id, pages: [{ route: item.route }] }] });
  await connect();
  expect((await screen.findByRole('alert')).textContent).toBe('Grant failed');
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Connect plugin' }));
  expect((await screen.findByRole('link')).getAttribute('href')).toBe(item.route);
  expect(request.mock.calls.filter(([url]) => url.endsWith('/link'))).toHaveLength(1);
  expect(JSON.parse(request.mock.calls[3]![1].body)).toMatchObject({
    projectId: 'one', scope: 'project', mode: 'live-dev-path', resolvedPath: item.path,
  });
});

// case: S-468.13
it('does not offer an older build or one from a later run', async () => {
  for (const builtAt of [undefined, 99, 201]) {
    request.mockResolvedValueOnce({ ...item, builtAt });
    await act(async () => { render(<LocalPluginOffer projectId="one" slug="queue" turn={turn} />); });
    expect(screen.queryByRole('button', { name: 'Connect plugin' })).toBeNull();
    cleanup();
  }
  request.mockResolvedValueOnce({ ...item, builtAt: 150 });
  render(<LocalPluginOffer projectId="one" slug="queue" turn={turn} />);
  expect(await screen.findByRole('button', { name: 'Connect plugin' })).toBeTruthy();
});

// case: S-468.13
it('does not link a replacement remote built after the reviewed turn', async () => {
  request.mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, finishedAt: 201 });
  await connect();
  expect((await screen.findByRole('alert')).textContent).toContain('changed');
  expect(request).toHaveBeenCalledTimes(2);
});

// case: S-468.13
it('does not offer an absolute build from another project', async () => {
  request.mockResolvedValueOnce({ ...item, path: '/other/.kb/plugins/queue' });
  await act(async () => { render(<LocalPluginOffer projectId="one" slug="queue" turn={turn} />); });
  expect(screen.queryByRole('button', { name: 'Connect plugin' })).toBeNull();
});
