// @vitest-environment jsdom
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  McpPermissionPicker,
  humanizePluginId,
  normalizeCatalogPermissions,
  type RawRbacCatalog,
} from '../mcp-permission-picker';

const SAMPLE_CATALOG: RawRbacCatalog = {
  plugins: [
    {
      pluginId: '@kb-labs/qa',
      accessPermissionId: 'plugin:@kb-labs/qa:access',
    },
    {
      pluginId: '@kb-labs/site-tools',
      accessPermissionId: 'plugin:@kb-labs/site-tools:access',
      capabilities: [
        { id: 'plugin:@kb-labs/site-tools:publish', title: 'Publish' },
      ],
    },
    {
      pluginId: '@kb-labs/review',
      accessPermissionId: 'plugin:@kb-labs/review:access',
    },
  ],
  platformPermissions: [
    { id: 'projects:read' },
    { id: 'plugins:write' },
  ],
};

describe('McpPermissionPicker', () => {
  it('humanizes plugin IDs and strips raw plugin access strings from primary titles', () => {
    expect(humanizePluginId('@kb-labs/qa')).toBe('QA');
    expect(humanizePluginId('@kb-labs/site-tools')).toBe('Site Tools');
    expect(humanizePluginId('@kb-labs/mcp-gateway')).toBe('MCP Gateway');

    const normalized = normalizeCatalogPermissions(SAMPLE_CATALOG, 'en');
    const qa = normalized.find((item) => item.value === 'plugin:@kb-labs/qa:access');
    expect(qa?.title).toBe('QA');
    expect(qa?.meta).toBe('@kb-labs/qa');
    expect(qa?.group).toBe('plugins');

    const sitePublish = normalized.find((item) => item.value === 'plugin:@kb-labs/site-tools:publish');
    expect(sitePublish?.title).toBe('Site Tools · Publish');

    const projectsRead = normalized.find((item) => item.value === 'projects:read');
    expect(projectsRead?.title).toBe('Projects · Read');
    expect(projectsRead?.group).toBe('platform');
  });

  it('filters permissions, toggles individual items, selects all visible, and clears selection', () => {
    const options = normalizeCatalogPermissions(SAMPLE_CATALOG, 'en');

    function Harness() {
      const [selected, setSelected] = useState<string[]>([]);
      return <McpPermissionPicker options={options} selected={selected} onChange={setSelected} />;
    }

    render(<Harness />);

    expect(screen.getByText('QA')).toBeTruthy();
    expect(screen.getByText('Site Tools')).toBeTruthy();
    expect(screen.queryByText(/@kb-labs\/qa access \(plugin:@kb-labs\/qa:access\)/)).toBeNull();
    expect(screen.getByText('0 / 6 selected')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('Search plugins or permissions…'), {
      target: { value: 'site' },
    });
    expect(screen.getByText('Site Tools')).toBeTruthy();
    expect(screen.queryByText('QA')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByText('2 / 6 selected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('0 / 6 selected')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('Search plugins or permissions…'), {
      target: { value: 'nonexistent-perm' },
    });
    expect(screen.getByText('No plugins or permissions match this filter.')).toBeTruthy();
  });
});
