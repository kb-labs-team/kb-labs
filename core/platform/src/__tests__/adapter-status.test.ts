import { afterEach, describe, expect, it } from 'vitest';
import {
  getAdapterStatus,
  getAdapterStatusFor,
  getAdapterStatusStore,
  resetAdapterStatus,
  type AdapterSlotStatus,
} from '../adapter-status.js';

describe('adapter-status registry', () => {
  afterEach(() => {
    resetAdapterStatus();
  });

  it('shares the backing store via Symbol.for("kb.adapter-status")', () => {
    const store = getAdapterStatusStore();
    const globalKey = Symbol.for('kb.adapter-status');
    const globalStore = (globalThis as Record<symbol, unknown>)[globalKey];
    expect(store).toBe(globalStore);
  });

  it('returns recorded real and degraded slot statuses and undefined for missing slots', () => {
    const store = getAdapterStatusStore();
    const llmStatus: AdapterSlotStatus = {
      slot: 'llm',
      mode: 'real',
      implementation: '@kb-labs/adapters-openai',
      recordedAt: '2026-12-27T00:00:00.000Z',
    };
    const cacheStatus: AdapterSlotStatus = {
      slot: 'cache',
      mode: 'degraded',
      implementation: 'InMemoryCache',
      configuredPackage: '@kb-labs/adapters-redis',
      reason: 'load-failed',
      correlationId: 'corr-123',
      action: { id: 'reinstall', label: 'Install', command: 'pnpm add @kb-labs/adapters-redis' },
      recordedAt: '2026-12-27T00:00:01.000Z',
    };

    store.set('llm', llmStatus);
    store.set('cache', cacheStatus);

    expect(getAdapterStatus()).toEqual([llmStatus, cacheStatus]);
    expect(getAdapterStatusFor('llm')).toEqual(llmStatus);
    expect(getAdapterStatusFor('cache')).toEqual(cacheStatus);
    expect(getAdapterStatusFor('storage')).toBeUndefined();
  });

  it('clears all records on resetAdapterStatus()', () => {
    getAdapterStatusStore().set('storage', {
      slot: 'storage',
      mode: 'inmemory',
      implementation: 'InMemoryStorage',
      reason: 'not-configured',
      recordedAt: '2026-12-27T00:00:02.000Z',
    });

    expect(getAdapterStatus()).toHaveLength(1);
    resetAdapterStatus();
    expect(getAdapterStatus()).toEqual([]);
    expect(getAdapterStatusFor('storage')).toBeUndefined();
  });
});
