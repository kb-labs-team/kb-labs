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
        navigation: { section: 'insights' },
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
    expect(group?.section).toBe('insights');
    expect(group?.routes.map(route => route.label)).toEqual(['Overview', 'Events']);
  });

  // case: S-121.14
  it('keeps a standalone menu as a destination and defaults missing section to other', () => {
    const registry: StudioRegistryV2 = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{
        pluginId: 'agent', remoteName: 'agentPlugin', remoteEntryUrl: '/remote.js',
        pages: [{ id: 'agent.overview', title: 'Overview', route: '/p/agent', entry: './Overview' }],
        menus: [{ id: 'agent', label: 'Agent', target: 'agent.overview' }],
      }],
    };
    const [group] = buildPluginNavModel(registry, new Set());
    expect(group?.routes.map(route => route.label)).toEqual(['Agent']);
    expect(group?.section).toBe('other');
  });

  // case: S-362.11
  it('normalizes an unknown navigation section to other', () => {
    const registry: StudioRegistryV2 = {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: '2026-12-15T00:00:00Z',
      plugins: [{
        pluginId: 'mystery', remoteName: 'mysteryPlugin', remoteEntryUrl: '/remote.js',
        navigation: { section: 'unknown-section' as 'other' },
        pages: [{ id: 'mystery.overview', title: 'Mystery', route: '/p/mystery', entry: './Mystery' }],
        menus: [{ id: 'mystery', label: 'Mystery', target: 'mystery.overview' }],
      }],
    };
    expect(buildPluginNavModel(registry, new Set())[0]?.section).toBe('other');
  });
});
