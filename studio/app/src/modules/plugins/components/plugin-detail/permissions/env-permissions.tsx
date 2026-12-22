import { UICard, UIText } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './permissions.module.css';

interface EnvPermissionsProps {
  permissions: {
    read: string[];
  };
}

export function EnvPermissions({ permissions }: EnvPermissionsProps) {
  const { t } = useLocale();
  return (
    <UICard
      title={t('plugins.permissions.envTitle', undefined, 'Environment Variables')}
      subtitle={t('plugins.permissions.envSubtitle', undefined, 'System environment variables that this plugin can access for configuration and secrets.')}
    >
      <span className={styles.sectionLabel}>{t('plugins.permissions.readAccess', undefined, 'Read access')}</span>
      <div className={styles.codeList}>
        {permissions.read.map((env: string, idx: number) => (
          <UIText key={idx} as="code" className={styles.codeChip}>
            {env}
          </UIText>
        ))}
      </div>
    </UICard>
  );
}
