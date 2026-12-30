import { fetchStudioPluginData, type StudioAttention } from '@kb-labs/sdk/studio';
import type { QAAttentionResponse } from '../../contracts/index.js';

const POLL_INTERVAL_MS = 20_000;

/**
 * Headless Studio V2 attention publisher for `@kb-labs/qa`.
 * Keeps the secondary rail auto-collapsed (`50px`) while surfacing pending
 * product-case reviews or failed runs in Studio navigation.
 */
export function subscribe(
  { projectId }: { projectId: string | null },
  publish: (attention: StudioAttention | null) => void,
): () => void {
  if (!projectId) {
    publish(null);
    return () => {};
  }

  const controller = new AbortController();

  const refresh = async (): Promise<void> => {
    try {
      const data = await fetchStudioPluginData<QAAttentionResponse>(
        projectId,
        '/v1/plugins/qa/attention',
        controller.signal,
      );
      if (controller.signal.aborted) {
        return;
      }
      if (!data || data.count <= 0) {
        publish(null);
        return;
      }

      if (data.pendingProposals === 0 && data.failedRuns > 0) {
        const failedCount = data.failedRuns;
        const fallback =
          failedCount === 1
            ? '1 failed test run'
            : `${failedCount} failed test runs`;
        publish({
          label: fallback,
          localized: {
            key: 'attention.failedRuns',
            params: { count: failedCount },
            fallback,
          },
        });
        return;
      }

      const pendingCount = data.pendingProposals > 0 ? data.pendingProposals : data.count;
      const fallback =
        pendingCount === 1
          ? '1 case proposal awaiting review'
          : `${pendingCount} case proposals awaiting review`;
      publish({
        label: fallback,
        localized: {
          key: 'attention.pendingReviews',
          params: { count: pendingCount },
          fallback,
        },
      });
    } catch {
      if (!controller.signal.aborted) {
        publish(null);
      }
    }
  };

  void refresh();
  const interval = setInterval(() => {
    void refresh();
  }, POLL_INTERVAL_MS);

  return () => {
    controller.abort();
    clearInterval(interval);
  };
}
