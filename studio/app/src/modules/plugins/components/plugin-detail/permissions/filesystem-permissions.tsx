import { UICard } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './permissions.module.css';

interface FilesystemPermissionsProps {
  permissions: {
    read?: string[];
    write?: string[];
  };
}

export function FilesystemPermissions({ permissions }: FilesystemPermissionsProps) {
  const { t } = useLocale();
  const hasRead = Boolean(permissions.read && permissions.read.length > 0);
  const hasWrite = Boolean(permissions.write && permissions.write.length > 0);

  return (
    <UICard
      title={t('plugins.permissions.fsTitle', undefined, 'Filesystem Permissions')}
      subtitle={t('plugins.permissions.fsSubtitle', undefined, 'File and directory access patterns allowed for this plugin.')}
    >
      <div className={styles.fsGrid}>
        {hasRead && (
          <div>
            <span className={styles.sectionLabel}>{t('plugins.permissions.readAccess', undefined, 'Read access')}</span>
            <div className={styles.codeList}>
              {permissions.read!.map((path: string, idx: number) => (
                <code key={idx} className={styles.codeChip}>
                  {path}
                </code>
              ))}
            </div>
          </div>
        )}
        {hasWrite && (
          <div>
            <span className={styles.sectionLabel}>{t('plugins.permissions.writeAccess', undefined, 'Write access')}</span>
            <div className={styles.codeList}>
              {permissions.write!.map((path: string, idx: number) => (
                <code key={idx} className={styles.codeChip}>
                  {path}
                </code>
              ))}
            </div>
          </div>
        )}
      </div>
    </UICard>
  );
}
