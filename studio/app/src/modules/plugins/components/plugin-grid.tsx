import { UIRow, UICol } from '@kb-labs/studio-ui-kit';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import type { ManifestI18nMap } from '@/utils/plugin-navigation';
import { PluginCard } from './plugin-card';

interface PluginGridProps {
  plugins: PluginManifestEntry[];
  onPluginClick: (plugin: PluginManifestEntry) => void;
  manifestI18n?: ManifestI18nMap;
}

export function PluginGrid({ plugins, onPluginClick, manifestI18n }: PluginGridProps) {
  return (
    <UIRow gutter={[16, 16]}>
      {plugins.map((plugin) => (
        <UICol key={plugin.pluginId} xs={24} sm={12} lg={8} xl={6}>
          <PluginCard plugin={plugin} manifestI18n={manifestI18n} onClick={() => onPluginClick(plugin)} />
        </UICol>
      ))}
    </UIRow>
  );
}
