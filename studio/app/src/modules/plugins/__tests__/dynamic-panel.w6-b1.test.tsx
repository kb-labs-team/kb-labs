/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { buildPluginNavModel } from '@/utils/plugin-navigation';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { PluginContextPanel } from '@/components/plugin-context-panel';
import { usePluginAttention } from '@/components/plugin-context-panel';

const attention = vi.hoisted(() => ({ publish: undefined as ((value: { label: string } | null) => void) | undefined }));

vi.mock('@kb-labs/studio-federation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/studio-federation')>();
  return {
    ...actual,
    PluginPanelContainer: ({ errorFallback }: { errorFallback: ReactNode }) => errorFallback,
    loadPluginModule: async () => ({ subscribe: (_scope: unknown, publish: (value: { label: string } | null) => void) => {
      attention.publish = publish;
      return () => { attention.publish = undefined; };
    } }),
  };
});

afterEach(() => cleanup());

describe('dynamic panel fallback contract', () => {
  // case: S-363.8
  it('retains the manifest destinations when a plugin declares a dynamic panel entry', () => {
    const registry = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{ pluginId: 'fixture', displayName: 'Fixture', remoteName: 'fixture', remoteEntryUrl: '/fixture.js',
        panel: { entry: './NavigationPanel' },
        pages: [{ id: 'fixture.page', title: 'Fixture page', route: '/p/fixture', entry: './Page' }],
        menus: [{ id: 'fixture.menu', label: 'Fixture page', target: 'fixture.page' }],
      }],
    } as StudioRegistryV2;
    const [model] = buildPluginNavModel(registry, new Set(['*']));
    expect(model?.routes).toEqual([
      expect.objectContaining({ label: 'Fixture page', path: '/p/fixture', pageId: 'fixture.page' }),
    ]);
    render(<MemoryRouter initialEntries={['/p/fixture']}>
      <PluginContextPanel plugin={registry.plugins[0]!} model={model!} projectId="project-a" permissions={new Set(['*'])} />
    </MemoryRouter>);
    expect(screen.getByRole('menuitem', { name: 'Fixture page' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry panel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fixture page' }));
    expect(screen.getByRole('menuitem', { name: 'Fixture page' }).getAttribute('aria-current')).toBe('page');
  });

  // case: S-363.9
  it('publishes the contributed attention label for the rail destination', async () => {
    const plugin = {
      pluginId: 'fixture', displayName: 'Fixture', remoteName: 'fixture', remoteEntryUrl: '/fixture.js',
      panel: { entry: './NavigationPanel', attentionEntry: './Attention' }, pages: [], menus: [],
    } as StudioRegistryV2['plugins'][number];
    const { result } = renderHook(() => usePluginAttention([plugin], 'project-a', 'local-admin'));
    await waitFor(() => expect(attention.publish).toBeDefined());
    act(() => { attention.publish?.({ label: 'Fixture needs attention' }); });
    await waitFor(() => expect(result.current.get('fixture')).toBe('Fixture needs attention'));
  });
});
