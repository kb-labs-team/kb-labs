import { UIAlert, UICard } from '@kb-labs/studio-ui-kit';
import styles from './permissions.module.css';

interface ShellPermissionsProps {
  permissions: {
    allow?: string[];
  };
}

export function ShellPermissions({ permissions }: ShellPermissionsProps) {
  return (
    <UICard
      title="Shell Permissions"
      subtitle="Shell commands that this plugin is allowed to execute."
    >
      {permissions.allow && permissions.allow.length > 0 ? (
        <div>
          <span className={styles.sectionLabel}>Allowed commands</span>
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
          message="Shell access disabled"
          description="This plugin has no shell execution permissions."
          showIcon
        />
      )}
    </UICard>
  );
}
