import { fetchStudioPluginData } from '@kb-labs/sdk/studio';

const POLL_INTERVAL_MS = 30_000;

/** Observe unread chats without mounting the Agents workspace. */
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
        projectId, '/v1/plugins/agents/sessions/unread-count', controller.signal);
      if (!controller.signal.aborted) {
        publish(count ? {
          label: `${count} unread agent chats`,
          localized: {
            key: 'attention.unreadChats',
            params: { count },
            fallback: `${count} unread agent chats`,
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
