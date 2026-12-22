import { fetchStudioPluginData } from '@kb-labs/sdk/studio';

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
  const refresh = async () => {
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
    }
  };
  void refresh();
  const interval = setInterval(() => void refresh(), 15000);
  return () => { controller.abort(); clearInterval(interval); };
}
