import { UICard, UIText } from '@kb-labs/studio-ui-kit';
import styles from './permissions.module.css';

interface EnvPermissionsProps {
  permissions: {
    read: string[];
  };
}

export function EnvPermissions({ permissions }: EnvPermissionsProps) {
  return (
    <UICard
      title="Environment Variables"
      subtitle="System environment variables that this plugin can access for configuration and secrets."
    >
      <span className={styles.sectionLabel}>Read access</span>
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
