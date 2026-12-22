import { UIAlert, UICard } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './permissions.module.css';

interface ShellPermissionsProps {
  permissions: {
    allow?: string[];
  };
}

export function ShellPermissions({ permissions }: ShellPermissionsProps) {
  const { t } = useLocale();
  return (
    <UICard
      title={t('plugins.permissions.shellTitle', undefined, 'Shell Permissions')}
      subtitle={t('plugins.permissions.shellSubtitle', undefined, 'Shell commands that this plugin is allowed to execute.')}
    >
      {permissions.allow && permissions.allow.length > 0 ? (
        <div>
          <span className={styles.sectionLabel}>{t('plugins.permissions.allowedCommands', undefined, 'Allowed commands')}</span>
          <div className={styles.codeList}>
            {permissions.allow.map((cmd: string, idx: number) => (
              <code key={idx} className={styles.codeChip}>
                {cmd}
              </code>
            ))}
          </div>
        </div>
      ) : (
        <UIAlert
          variant="warning"
          message={t('plugins.permissions.shellDisabledTitle', undefined, 'Shell access disabled')}
          description={t('plugins.permissions.shellDisabledDesc', undefined, 'This plugin has no shell execution permissions.')}
          showIcon
        />
      )}
    </UICard>
  );
}
