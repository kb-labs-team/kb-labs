import { fetchStudioPluginData } from '@kb-labs/sdk/studio';

const POLL_INTERVAL_MS = 30_000;

/**
 * Observe actionable agent blockers (`waitingApproval`, `failed`, `interrupted`)
 * without mounting the Agents workspace (`S-365.9`). Passive `running` and passive
 * `unread` chats never trigger the global attention indicator.
 */
export function subscribe(
  { projectId }: { projectId: string | null },
  publish: (attention: {
    label: string;
    localized?: {
      key: string;
      params?: Readonly<Record<string, string | number>>;
      fallback: string;
    };
  } | null) => void,
): () => void {
  if (!projectId) { publish(null); return () => {}; }
  const controller = new AbortController();
  let inFlight = false;
  const isHidden = (): boolean =>
    typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const refresh = async () => {
    if (controller.signal.aborted || inFlight || isHidden()) {
      return;
    }
    inFlight = true;
    try {
      const { count } = await fetchStudioPluginData<{ count: number }>(
        projectId, '/v1/plugins/agents/sessions/attention-count', controller.signal);
      if (!controller.signal.aborted) {
        publish(count ? {
          label: `${count} agent items need attention`,
          localized: {
            key: 'attention.actionable',
            params: { count },
            fallback: `${count} agent items need attention`,
          },
        } : null);
      }
    } catch {
      if (!controller.signal.aborted) { publish(null); }
    } finally {
      inFlight = false;
    }
  };

  const onVisibilityChange = (): void => {
    if (!isHidden()) {
      void refresh();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  void refresh();
  const interval = setInterval(() => void refresh(), POLL_INTERVAL_MS);
  return () => {
    controller.abort();
    clearInterval(interval);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}
