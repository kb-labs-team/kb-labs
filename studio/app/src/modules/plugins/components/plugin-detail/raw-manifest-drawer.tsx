import { UIDrawer, UITypographyText } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';

export interface RawManifestDrawerProps {
  open: boolean;
  onClose: () => void;
  pluginRoot: string;
  manifest: unknown;
}

export function RawManifestDrawer({ open, onClose, pluginRoot, manifest }: RawManifestDrawerProps) {
  const { t } = useLocale();
  return (
    <UIDrawer title={t('plugins.detail.rawManifestTitle', undefined, 'Raw Manifest (JSON)')} open={open} onClose={onClose} width={640} height="85dvh" mobileBottomSheet>
      <div style={{ marginBottom: 12, display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 6 }}>
        <UITypographyText type="secondary" style={{ fontSize: 12, flexShrink: 0 }}>{t('plugins.detail.pluginRoot', undefined, 'Plugin root: ')}</UITypographyText>
        <UITypographyText code copyable style={{ fontSize: 12, wordBreak: 'break-all', overflowWrap: 'anywhere', minWidth: 0 }}>{pluginRoot}</UITypographyText>
      </div>
      <pre style={{ overflow: 'auto', maxHeight: 'calc(100vh - 160px)', margin: 0 }}>
        {JSON.stringify(manifest, null, 2)}
      </pre>
    </UIDrawer>
  );
}
