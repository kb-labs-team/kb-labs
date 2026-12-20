import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/studio', () => ({
  fetchStudioPluginData: fetchMock,
}));

import { subscribe } from '../src/studio/attention.js';

describe('@kb-labs/ops Studio attention', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // case: S-379.8
  it('polls /v1/plugins/ops/attention, publishes label only on active incidents, and cleans up', async () => {
    fetchMock.mockResolvedValueOnce({ label: '2 active ops incidents' });
    const publish = vi.fn();

    const unsubscribe = subscribe({ projectId: 'proj-1' }, publish);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith('proj-1', '/v1/plugins/ops/attention', expect.any(AbortSignal));
    expect(publish).toHaveBeenLastCalledWith({ label: '2 active ops incidents' });

    fetchMock.mockResolvedValueOnce({ label: null });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(publish).toHaveBeenLastCalledWith(null);

    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(publish).toHaveBeenLastCalledWith(null);

    const callsBefore = fetchMock.mock.calls.length;
    unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });
});
