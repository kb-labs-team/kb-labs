import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';

const { fetchStudioPluginDataMock } = vi.hoisted(() => ({
  fetchStudioPluginDataMock: vi.fn(),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    fetchStudioPluginData: (...args: unknown[]) => fetchStudioPluginDataMock(...args),
  };
});

import { subscribe } from '../Attention.js';

describe('Attention headless navigation publisher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchStudioPluginDataMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // case: S-468.5
  it('prioritizes pending reviews, formats singular counts, and suppresses aborted in-flight responses', async () => {
    const publish = vi.fn();

    fetchStudioPluginDataMock
      .mockResolvedValueOnce({
        count: 1,
        pendingProposals: 1,
        failedRuns: 4,
        mode: 'pending_and_failures',
      })
      .mockResolvedValueOnce({
        count: 1,
        pendingProposals: 0,
        failedRuns: 1,
        mode: 'pending_and_failures',
      });

    const unsubscribe = subscribe({ projectId: 'prj_live' }, publish);
    await vi.advanceTimersByTimeAsync(0);

    expect(publish).toHaveBeenLastCalledWith({
      label: '1 case proposal awaiting review',
      localized: {
        key: 'attention.pendingReviews',
        params: { count: 1 },
        fallback: '1 case proposal awaiting review',
      },
    });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(publish).toHaveBeenLastCalledWith({
      label: '1 failed test run',
      localized: {
        key: 'attention.failedRuns',
        params: { count: 1 },
        fallback: '1 failed test run',
      },
    });

    let resolveLate!: (val: unknown) => void;
    fetchStudioPluginDataMock.mockImplementationOnce(
      () =>
        new Promise((resolvePromise) => {
          resolveLate = resolvePromise;
        }),
    );

    const callCountBeforeAbort = publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    unsubscribe();
    resolveLate({
      count: 5,
      pendingProposals: 5,
      failedRuns: 0,
      mode: 'pending',
    });
    await Promise.resolve();

    expect(publish).toHaveBeenCalledTimes(callCountBeforeAbort);
  });
});
