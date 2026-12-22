import { UICard, UIText } from '@kb-labs/studio-ui-kit';
import styles from './permissions.module.css';

interface NetworkPermissionsProps {
  permissions: {
    fetch: string[];
  };
}

export function NetworkPermissions({ permissions }: NetworkPermissionsProps) {
  return (
    <UICard
      title="Network Permissions"
      subtitle="External hosts and APIs that this plugin can communicate with over the network."
    >
      <span className={styles.sectionLabel}>Allowed hosts</span>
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
