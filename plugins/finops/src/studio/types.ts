import type {
  CurrencyCode,
  FinopsOverviewPayload,
  RenewalItemView,
  RenewalStatus,
} from '../contracts/index.js';

export type {
  CiJobSummary,
  CiRepoSnapshot,
  CiWorkflowSummary,
  CurrencyCode,
  FinopsAnomaly,
  FinopsCiReport,
  FinopsOverviewPayload,
  PaymentRecord,
  RenewalItemView,
  RenewalStatus,
  RenewalsSummary,
} from '../contracts/index.js';

const CURRENCY_SYMBOLS: Record<CurrencyCode, string> = {
  USD: '$',
  EUR: '€',
  RUB: '₽',
};

export function formatMoney(amount: number, currency: CurrencyCode): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
  return currency === 'RUB' ? `${formatted} ${symbol}` : `${symbol}${formatted}`;
}

export type FinopsTranslateFn = (
  key: string,
  params?: Record<string, string | number>,
  fallback?: string,
) => string;

export function formatDueDelta(daysUntilDue: number, t?: FinopsTranslateFn): string {
  if (daysUntilDue < 0) {
    const count = Math.abs(daysUntilDue);
    return t ? t('due.overdue', { count }, `${count}d overdue`) : `${count}d overdue`;
  }
  if (daysUntilDue === 0) {
    return t ? t('due.today', undefined, 'Today') : 'Today';
  }
  return t ? t('due.inDays', { count: daysUntilDue }, `in ${daysUntilDue}d`) : `in ${daysUntilDue}d`;
}

export function statusColor(status: RenewalStatus): string {
  if (status === 'overdue') return 'var(--error)';
  if (status === 'due_soon') return 'var(--warning)';
  if (status === 'disabled') return 'var(--text-tertiary)';
  return 'var(--text-secondary)';
}

export function statusTagColor(status: RenewalStatus): 'error' | 'warning' | 'default' {
  if (status === 'overdue') return 'error';
  if (status === 'due_soon') return 'warning';
  return 'default';
}

export function severityColor(severity: 'info' | 'warn' | 'critical'): string {
  if (severity === 'critical') return 'var(--error)';
  if (severity === 'warn') return 'var(--warning)';
  return 'var(--text-tertiary)';
}

export function overallLabel(
  overall: FinopsOverviewPayload['overall'] | undefined,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): { label: string; color: string } {
  if (overall === 'critical') {
    return { label: t('status.critical', undefined, 'Critical'), color: 'var(--error)' };
  }
  if (overall === 'warn') {
    return { label: t('status.warn', undefined, 'Attention'), color: 'var(--warning)' };
  }
  return { label: t('status.healthy', undefined, 'Healthy'), color: 'var(--success)' };
}

export function primaryNextDue(item: RenewalItemView): string {
  return `${item.nextDueDate} · ${formatDueDelta(item.daysUntilDue)}`;
}
