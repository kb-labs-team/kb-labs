import { describe, expect, it } from 'vitest';
import { buildPanelDestinationUrl } from './plugin-panel-navigation.js';

describe('panel destination navigation', () => {
  // case: S-363.8
  it('builds URLs from the registered route and allowed query keys', () => {
    const destination = { id: 'page', label: 'Page', path: '/p/page', queryKeys: ['filter'] };
    expect(buildPanelDestinationUrl(destination, { filter: 'a & b' })).toBe('/p/page?filter=a+%26+b');
    expect(buildPanelDestinationUrl(destination, { redirect: 'https://example.com' })).toBeNull();
    expect(buildPanelDestinationUrl({ ...destination, path: '//example.com' })).toBeNull();
  });
});
