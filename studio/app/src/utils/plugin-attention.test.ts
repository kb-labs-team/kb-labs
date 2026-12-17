import { describe, expect, it, vi } from 'vitest';
import type { StudioPluginEntryV2, StudioAttention } from '@kb-labs/plugin-contracts';
import { subscribePluginAttention } from './plugin-attention';

const plugin: StudioPluginEntryV2 = {
  pluginId: 'fixture', remoteName: 'fixture', remoteEntryUrl: '/remote.js',
  panel: { entry: './Panel', attentionEntry: './Attention' }, pages: [], menus: [],
};

describe('plugin attention scope', () => {
  // case: S-363.5, S-363.9
  it('cleans up subscriptions and ignores stale events after project or contribution changes', async () => {
    const publishers: Array<(attention: StudioAttention | null) => void> = [];
    const cleanups: Array<ReturnType<typeof vi.fn>> = [];
    const load = vi.fn(async () => ({
      subscribe: (_scope: { projectId: string | null }, publish: (attention: StudioAttention | null) => void) => {
        publishers.push(publish);
        const cleanup = vi.fn();
        cleanups.push(cleanup);
        return cleanup;
      },
    }));
    const publish = vi.fn();
    const stop = subscribePluginAttention([plugin], 'a', load, publish);
    await Promise.resolve();
    publishers[0]!({ label: 'Needs attention' });
    expect(publish).toHaveBeenLastCalledWith('fixture', { label: 'Needs attention' });
    stop();
    expect(cleanups[0]).toHaveBeenCalledOnce();
    publishers[0]!({ label: 'Late event' });
    expect(publish).toHaveBeenCalledTimes(1);
    const stopUpdated = subscribePluginAttention([{ ...plugin, remoteEntryUrl: '/updated.js' }], 'b', load, publish);
    await Promise.resolve();
    publishers[1]!({ label: 'Updated' });
    expect(publish).toHaveBeenLastCalledWith('fixture', { label: 'Updated' });
    stopUpdated();
    expect(cleanups[1]).toHaveBeenCalledOnce();
  });

  // case: S-363.9
  it('does not subscribe to a module that resolves after cleanup', async () => {
    let resolve!: (value: { subscribe: () => () => void }) => void;
    const pending = new Promise<{ subscribe: () => () => void }>(r => { resolve = r; });
    const subscribe = vi.fn();
    const stop = subscribePluginAttention([plugin], 'a', () => pending, vi.fn());
    stop();
    resolve({ subscribe });
    await pending;
    expect(subscribe).not.toHaveBeenCalled();
  });
});
