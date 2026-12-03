import { describe, expect, it, vi } from 'vitest';
import { MemoryCache } from '../cache.js';

describe('MemoryCache atomic operations', () => {
  it('allows only one concurrent caller to set an absent key', async () => {
    const cache = new MemoryCache();
    const results = await Promise.all([
      cache.setIfNotExists('lock', 'a'),
      cache.setIfNotExists('lock', 'b'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('treats expired lock entries as absent', async () => {
    vi.useFakeTimers();
    try {
      const cache = new MemoryCache();
      await cache.setIfNotExists('lock', 'expired', 1000);
      vi.advanceTimersByTime(1001);

      await expect(cache.setIfNotExists('lock', 'current')).resolves.toBe(true);
      await expect(cache.get('lock')).resolves.toBe('current');
    } finally {
      vi.useRealTimers();
    }
  });
});
