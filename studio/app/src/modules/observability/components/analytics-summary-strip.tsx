import { UIMetricStrip, type UIMetricStripItem } from '@kb-labs/studio-ui-kit';

export interface SummaryMetric {
  label: string;
  value: string | number;
  /** Override the value color (e.g. red for error counts) — defaults to text-primary */
  valueColor?: string;
}

interface AnalyticsSummaryStripProps {
  metrics: SummaryMetric[];
  loading?: boolean;
}

/**
 * Thin wrapper over UIMetricStrip for observability pages.
 */
export function AnalyticsSummaryStrip({ metrics, loading }: AnalyticsSummaryStripProps) {
  const items: UIMetricStripItem[] = metrics.map((metric) => ({
    label: metric.label,
    value: metric.value,
    valueColor: metric.valueColor,
  }));
  return <UIMetricStrip metrics={items} loading={loading} />;
}
