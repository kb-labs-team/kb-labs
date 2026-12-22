import { UICard, UIText } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './permissions.module.css';

interface NetworkPermissionsProps {
  permissions: {
    fetch: string[];
  };
}

export function NetworkPermissions({ permissions }: NetworkPermissionsProps) {
  const { t } = useLocale();
  return (
    <UICard
      title={t('plugins.permissions.networkTitle', undefined, 'Network Permissions')}
      subtitle={t('plugins.permissions.networkSubtitle', undefined, 'External hosts and APIs that this plugin can communicate with over the network.')}
    >
      <span className={styles.sectionLabel}>{t('plugins.permissions.allowedHosts', undefined, 'Allowed hosts')}</span>
      <div className={styles.codeList}>
        {permissions.fetch.map((host: string, idx: number) => (
          <UIText key={idx} as="code" className={styles.codeChip}>
            {host}
          </UIText>
        ))}
      </div>
    </UICard>
  );
}
