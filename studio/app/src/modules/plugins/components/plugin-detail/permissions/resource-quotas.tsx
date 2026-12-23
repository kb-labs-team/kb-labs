import { UICard, formatMs, formatNumber } from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import styles from './permissions.module.css';

interface ResourceQuotasProps {
  quotas: {
    timeoutMs?: number;
    memoryMb?: number;
    cpuMs?: number;
  };
}

export function ResourceQuotas({ quotas }: ResourceQuotasProps) {
  const { t } = useLocale();
  const items: Array<{ label: string; value: string; unit?: string }> = [];
  if (quotas.timeoutMs !== undefined) {
    items.push({ label: t('plugins.permissions.timeout', undefined, 'Timeout'), value: formatMs(quotas.timeoutMs) });
  }
  if (quotas.memoryMb !== undefined) {
    items.push({ label: t('plugins.permissions.memory', undefined, 'Memory'), value: formatNumber(quotas.memoryMb), unit: t('plugins.permissions.mb', undefined, 'MB') });
  }
  if (quotas.cpuMs !== undefined) {
    items.push({ label: t('plugins.permissions.cpuTime', undefined, 'CPU time'), value: formatMs(quotas.cpuMs) });
  }

  if (items.length === 0) {
    return null;
  }

  return (
    <UICard
      title={t('plugins.permissions.quotasTitle', undefined, 'Resource Quotas')}
      subtitle={t('plugins.permissions.quotasSubtitle', undefined, 'Maximum resource limits to prevent runaway processes and ensure system stability.')}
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
