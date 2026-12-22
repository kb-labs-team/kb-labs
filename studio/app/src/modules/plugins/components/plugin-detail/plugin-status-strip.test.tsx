// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import { PluginStatusStrip, toSafeExternalHttpUrl } from './plugin-status-strip';

function makePlugin(homepage?: string, repository?: string): PluginManifestEntry {
  return {
    id: 'test-plugin',
    source: 'local',
    validation: { valid: true, errors: [] },
    manifest: {
      id: 'test-plugin',
      version: '1.0.0',
      display: {
        homepage,
        repository,
      },
    },
  } as unknown as PluginManifestEntry;
}

describe('PluginStatusStrip URL safety', () => {
  // case: S-381.6
  it('blocks unsafe manifest homepage and repository links', () => {
    expect(toSafeExternalHttpUrl('javascript:alert(1)')).toBeNull();
    expect(toSafeExternalHttpUrl('data:text/html,<svg onload=alert(1)>')).toBeNull();
    expect(toSafeExternalHttpUrl('//evil.example/repo')).toBeNull();
    expect(toSafeExternalHttpUrl('/relative/path')).toBeNull();
    expect(toSafeExternalHttpUrl('https://example.com/\u0007')).toBeNull();

    const { container } = render(
      <PluginStatusStrip plugin={makePlugin('javascript:alert(1)', 'vbscript:msgbox(1)')} />,
    );
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.querySelectorAll('[data-blocked-url="true"]')).toHaveLength(2);
  });

  // case: S-381.6
  it('renders valid http and https manifest links as anchors', () => {
    const { container } = render(
      <PluginStatusStrip
        plugin={makePlugin('https://example.com/home', 'https://github.com/example/repo')}
      />,
    );
    const links = Array.from(container.querySelectorAll('a'));
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com/home');
    expect(links[1]?.getAttribute('href')).toBe('https://github.com/example/repo');
  });
});
