import { describe, expect, it, vi } from 'vitest';
import type { HttpClient } from '../../client/http-client';
import { HttpMarketplaceSource } from '../http-marketplace-source';

describe('HttpMarketplaceSource', () => {
  it('searches configured marketplace sources for plugins', async () => {
    const fetch = vi.fn().mockResolvedValue({ entries: [{ id: '@kb-labs/commit', version: '1.0.0', primaryKind: 'plugin', provides: ['plugin'] }] });
    const source = new HttpMarketplaceSource({ fetch } as unknown as HttpClient);
    expect(await source.search('commit')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/marketplace/catalog', { params: { q: 'commit', kind: 'plugin' } });
  });

  it('reads installed platform adapters', async () => {
    const fetch = vi.fn().mockResolvedValue({ entries: [{ id: '@kb-labs/adapters-fs', version: '1.0.0', enabled: true, scope: 'platform' }] });
    const source = new HttpMarketplaceSource({ fetch } as unknown as HttpClient);
    expect(await source.listAdapters()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith('/marketplace/adapters/installed');
  });
});
