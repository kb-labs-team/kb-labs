import { fetchStudioPluginData } from '@kb-labs/sdk/studio';

/** Observe active FinOps renewal and CI cost alerts without mounting the workspace. */
export function subscribe(
  { projectId }: { projectId: string | null },
  publish: (attention: { label: string } | null) => void,
): () => void {
  if (!projectId) {
    publish(null);
    return () => {};
  }
  const controller = new AbortController();
  const refresh = async () => {
    try {
      const data = await fetchStudioPluginData<{ label: string | null }>(
        projectId,
        '/v1/plugins/finops/attention',
        controller.signal,
      );
      if (!controller.signal.aborted) {
        publish(data.label ? { label: data.label } : null);
      }
    } catch {
      if (!controller.signal.aborted) {
        publish(null);
      }
    }
  };
  void refresh();
  const interval = setInterval(() => void refresh(), 60_000);
  return () => {
    controller.abort();
    clearInterval(interval);
  };
}
