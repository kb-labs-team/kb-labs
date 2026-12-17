import { describe, expect, it, vi } from 'vitest';
import { runMarketplaceOperation } from '../components/marketplace-operation';

describe('Marketplace operations', () => {
  // cases: S-182.9, S-182.12
  it('deduplicates a pending operation while preserving its original target', async () => {
    let finish!: () => void;
    const execute = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const refresh = vi.fn();
    const first = runMarketplaceOperation('install:project-a:commit', execute, refresh);
    const duplicate = runMarketplaceOperation('install:project-a:commit', execute, refresh);
    const other = runMarketplaceOperation('install:project-b:commit', async () => {}, refresh);
    expect(execute).toHaveBeenCalledTimes(1);
    finish();
    await Promise.all([first, duplicate, other]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  // case: S-182.12
  it('allows retry after failure without refreshing inventory', async () => {
    const refresh = vi.fn();
    await expect(runMarketplaceOperation('install:project-a:retry', async () => { throw new Error('Unavailable'); }, refresh)).rejects.toThrow('Unavailable');
    expect(refresh).not.toHaveBeenCalled();
    await runMarketplaceOperation('install:project-a:retry', async () => {}, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
