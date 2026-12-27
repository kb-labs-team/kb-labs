/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { PluginContextPanel } from '@/components/plugin-context-panel';
import { buildPluginNavModel } from '../plugin-navigation';

const registry = {
  schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
  plugins: [{
    pluginId: 'fixture', displayName: 'Fixture', remoteName: 'fixture', remoteEntryUrl: '/fixture.js',
    pages: [
      { id: 'fixture.first', title: 'First', route: '/p/fixture/first', entry: './Page' },
      { id: 'fixture.second', title: 'Second', route: '/p/fixture/second', entry: './Page' },
      { id: 'fixture.secret', title: 'Restricted', route: '/p/fixture/secret', entry: './Secret', permissions: ['fixture:secret'] },
    ],
    menus: [
      { id: 'fixture.group', label: 'Fixture', target: 'fixture.first' },
      { id: 'fixture.first', parentId: 'fixture.group', label: 'First', target: 'fixture.first', order: 1 },
      { id: 'fixture.second', parentId: 'fixture.group', label: 'Second', target: 'fixture.second', order: 2 },
      { id: 'fixture.secret', parentId: 'fixture.group', label: 'Restricted', target: 'fixture.secret', permissions: ['fixture:secret'], order: 3 },
    ],
  }],
} as StudioRegistryV2;

describe('plugin contextual navigation model', () => {
  // case: S-363.4
  // case: S-363.6
  it('uses manifest order, omits restricted destinations, and avoids duplicate parent targets', () => {
    const [model] = buildPluginNavModel(registry, new Set());
    expect(model?.routes.map((route) => [route.label, route.path])).toEqual([
      ['First', '/p/fixture/first'], ['Second', '/p/fixture/second'],
    ]);
    const privileged = buildPluginNavModel(registry, new Set(['fixture:secret']))[0];
    expect(privileged?.routes.map((route) => route.label)).toEqual(['First', 'Second', 'Restricted']);
  });

  // case: S-363.1
  it('navigates between accessible manifest destinations and keeps the selected route active', () => {
    const plugin = registry.plugins[0]!;
    const [model] = buildPluginNavModel(registry, new Set());
    function Location() { return <output data-testid="route">{useLocation().pathname}</output>; }
    render(<MemoryRouter initialEntries={['/p/fixture/first']}><PluginContextPanel plugin={plugin} model={model!} projectId="project-a" permissions={new Set()} />
      <Routes><Route path="*" element={<Location />} /></Routes>
    </MemoryRouter>);
    const panel = screen.getByRole('menu', { name: 'Fixture' });
    expect(screen.getByTestId('route').textContent).toBe('/p/fixture/first');
    expect(screen.getByRole('menuitem', { name: 'First' }).getAttribute('aria-current')).toBe('page');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Second' }));
    expect(screen.getByTestId('route').textContent).toBe('/p/fixture/second');
    expect(screen.getByRole('menuitem', { name: 'Second' }).getAttribute('aria-current')).toBe('page');
    expect(panel.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
  });
});
