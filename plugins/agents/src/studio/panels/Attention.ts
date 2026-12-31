import { fetchStudioPluginData } from '@kb-labs/sdk/studio';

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
  const refresh = async () => {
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
    }
  };
  void refresh();
  const interval = setInterval(() => void refresh(), 15000);
  return () => { controller.abort(); clearInterval(interval); };
}
