import { UIDrawer, UITypographyText } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './raw-manifest-drawer.module.css';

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
      <div className={styles.rootRow}>
        <UITypographyText type="secondary" className={styles.rootLabel}>{t('plugins.detail.pluginRoot', undefined, 'Plugin root: ')}</UITypographyText>
        <UITypographyText code copyable className={styles.rootCode}>{pluginRoot}</UITypographyText>
      </div>
      <pre className={styles.pre}>
        {JSON.stringify(manifest, null, 2)}
      </pre>
    </UIDrawer>
  );
}
