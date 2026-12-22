import { UICard, formatMs, formatNumber } from '@kb-labs/studio-ui-kit';
import styles from './permissions.module.css';

interface ResourceQuotasProps {
  quotas: {
    timeoutMs?: number;
    memoryMb?: number;
    cpuMs?: number;
  };
}

export function ResourceQuotas({ quotas }: ResourceQuotasProps) {
  const items: Array<{ label: string; value: string; unit?: string }> = [];
  if (quotas.timeoutMs !== undefined) {
    items.push({ label: 'Timeout', value: formatMs(quotas.timeoutMs) });
  }
  if (quotas.memoryMb !== undefined) {
    items.push({ label: 'Memory', value: formatNumber(quotas.memoryMb), unit: 'MB' });
  }
  if (quotas.cpuMs !== undefined) {
    items.push({ label: 'CPU time', value: formatMs(quotas.cpuMs) });
  }

  if (items.length === 0) {
    return null;
  }

  return (
    <UICard
      title="Resource Quotas"
      subtitle="Maximum resource limits to prevent runaway processes and ensure system stability."
    >
      <div className={styles.quotaStrip}>
        {items.map((item) => (
          <div key={item.label} className={styles.quotaCell}>
            <span className={styles.sectionLabel} style={{ marginBottom: 4 }}>
              {item.label}
            </span>
            <div className={styles.quotaValueRow}>
              <span className={styles.quotaValue}>{item.value}</span>
              {item.unit ? <span className={styles.quotaUnit}>{item.unit}</span> : null}
            </div>
          </div>
        ))}
      </div>
    </UICard>
  );
}
