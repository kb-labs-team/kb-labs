import type { StudioAttention, StudioAttentionModule, StudioPluginEntryV2 } from '@kb-labs/plugin-contracts';

export function subscribePluginAttention(
  plugins: readonly StudioPluginEntryV2[],
  projectId: string | null,
  load: (plugin: StudioPluginEntryV2, entry: string) => Promise<StudioAttentionModule>,
  publish: (id: string, attention: StudioAttention | null) => void,
): () => void {
  let active = true;
  const cleanups: Array<() => void> = [];
  for (const plugin of plugins) {
    const entry = plugin.panel?.attentionEntry;
    if (!entry) { continue; }
    void load(plugin, entry).then(module => {
      if (!active || typeof module.subscribe !== 'function') { return; }
      const cleanup = module.subscribe({ projectId }, attention => {
        if (active) { publish(plugin.pluginId, attention); }
      });
      if (typeof cleanup === 'function') { cleanups.push(cleanup); }
    }).catch(() => { if (active) { publish(plugin.pluginId, null); } });
  }
  return () => {
    active = false;
    for (const cleanup of cleanups) { try { cleanup(); } catch { /* Best effort. */ } }
  };
}
