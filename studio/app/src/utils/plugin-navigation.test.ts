import { describe, expect, it } from 'vitest';
import type { StudioRegistryV2 } from '@kb-labs/studio-federation';
import { buildPluginNavModel } from './plugin-navigation.js';

describe('Plugin navigation', () => {
  // case: S-121.14
  it('uses the parent menu as the group label and lists each destination once', () => {
    const registry: StudioRegistryV2 = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{
        pluginId: '@kb-labs/analytics', remoteName: 'analyticsPlugin', remoteEntryUrl: '/remote.js',
        pages: [
          { id: 'overview', title: 'Overview', route: '/p/analytics/overview', entry: './Overview' },
          { id: 'events', title: 'Events', route: '/p/analytics/events', entry: './Events' },
        ],
        menus: [
          { id: 'analytics', label: 'Analytics', target: 'overview', icon: 'BarChartOutlined' },
          { id: 'overview', label: 'Overview', parentId: 'analytics', target: 'overview', order: 1 },
          { id: 'events', label: 'Events', parentId: 'analytics', target: 'events', order: 2 },
        ],
      }],
    };
    const [group] = buildPluginNavModel(registry, new Set());
    expect(group?.displayName).toBe('Analytics');
    expect(group?.routes.map(route => route.label)).toEqual(['Overview', 'Events']);
  });

  // case: S-121.14
  it('keeps a standalone menu as a destination', () => {
    const registry: StudioRegistryV2 = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{
        pluginId: 'agent', remoteName: 'agentPlugin', remoteEntryUrl: '/remote.js',
        pages: [{ id: 'agent.overview', title: 'Overview', route: '/p/agent', entry: './Overview' }],
        menus: [{ id: 'agent', label: 'Agent', target: 'agent.overview' }],
      }],
    };
    expect(buildPluginNavModel(registry, new Set())[0]?.routes.map(route => route.label)).toEqual(['Agent']);
  });
});
