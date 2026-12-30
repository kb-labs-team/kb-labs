import * as React from 'react';
import {
  UIButton,
  UIEmptyState,
  UIErrorState,
  UILineChart,
  UIMetricBand,
  UISegmented,
  UISkeletonDashboard,
  UIStatusMark,
  UITag,
  UITimestamp,
  formatErrorMessage,
  formatNumber,
  formatShortSha,
  useChartColors,
  usePluginI18n,
  type SupportedStudioLocale,
  type UIMetricBandItem,
  type UIStatusMarkTone,
} from '@kb-labs/sdk/studio';
import type {
  OverviewResponse,
  QualityWindow,
} from '../../contracts/index.js';
import {
  OverviewAnatomyCard,
  OverviewPreviewPanels,
  type AnatomyBarRow,
  type AnatomyMode,
} from './OverviewPreviewPanels';
import {
  formatShortChartDate,
  formatSignedDelta,
  type QualityTabKey,
  type QualityUrlParams,
  type TranslateFn,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface OverviewViewProps {
  window: QualityWindow;
  data: OverviewResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  onRetry: () => void;
  onNavigateTab: (
    tab: QualityTabKey,
    extra?: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
}

type ChartMode = 'growth' | 'burndown';

function resolveOverviewVerdict(
  data: OverviewResponse,
  t: TranslateFn,
): { tone: UIStatusMarkTone; text: string; nonReadyProvidersCount: number } {
  const { verdict, providers } = data;
  const errorProvidersCount = providers.filter((p) => p.status === 'error').length;
  const nonReadyProvidersCount = Math.max(
    verdict.unavailableProviders,
    providers.filter((p) => p.status === 'unavailable' || p.status === 'error').length,
  );

  if (verdict.standardsBreached > 0) {
    const text =
      verdict.standardsUnderCeiling > 0
        ? t('overview.verdict.breachedWithCeilings', {
            breached: verdict.standardsBreached,
            ceilings: verdict.standardsUnderCeiling,
          })
        : t('overview.verdict.breached', { count: verdict.standardsBreached });
    return { tone: 'error', text, nonReadyProvidersCount };
  }

  const cleanOrWarningTone: UIStatusMarkTone =
    errorProvidersCount > 0 || verdict.standardsUnderCeiling > 0
      ? 'warning'
      : 'success';

  if (nonReadyProvidersCount > 0 && verdict.activeStandardsTotal > 0) {
    const text =
      verdict.standardsUnderCeiling > 0
        ? t('overview.verdict.partialWithCeilings', {
            met: verdict.standardsMet,
            total: verdict.activeStandardsTotal,
            ceilings: verdict.standardsUnderCeiling,
            unavailable: nonReadyProvidersCount,
          })
        : t('overview.verdict.partialProviders', {
            met: verdict.standardsMet,
            total: verdict.activeStandardsTotal,
            unavailable: nonReadyProvidersCount,
          });
    return { tone: cleanOrWarningTone, text, nonReadyProvidersCount };
  }

  if (verdict.activeStandardsTotal === 0) {
    return {
      tone: errorProvidersCount > 0 ? 'warning' : 'info',
      text: t(
        'overview.verdict.noActiveStandards',
        undefined,
        'Telemetry active · No standards configured yet',
      ),
      nonReadyProvidersCount,
    };
  }

  if (verdict.standardsUnderCeiling > 0) {
    return {
      tone: 'warning',
      text: t('overview.verdict.healthyWithCeilings', {
        met: verdict.standardsMet,
        total: verdict.activeStandardsTotal,
        ceilings: verdict.standardsUnderCeiling,
      }),
      nonReadyProvidersCount,
    };
  }

  return {
    tone: 'success',
    text: t('overview.verdict.allMet', {
      met: verdict.standardsMet,
      total: verdict.activeStandardsTotal,
    }),
    nonReadyProvidersCount,
  };
}

function buildOverviewChartRows(
  data: OverviewResponse | undefined,
  chartMode: ChartMode,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): Array<{ dateLabel: string; series: string; value: number }> {
  if (!data || !data.meta.isGitRepo || data.trends.length < 2) {
    return [];
  }
  const prodLabel = t('overview.chart.seriesProd', undefined, 'Production lines');
  const testLabel = t('overview.chart.seriesTest', undefined, 'Test lines');
  const overBudgetLabel = t('overview.chart.seriesOverBudget', undefined, 'Files over budget');
  const debtLabel = t('overview.chart.seriesDebt', undefined, 'Debt under ceiling');

  const baseDates = data.trends.map((pt, idx) =>
    formatShortChartDate(pt.timestamp, pt.label || `#${idx + 1}`, locale),
  );
  const dateCounts = new Map<string, number>();
  for (const d of baseDates) {
    dateCounts.set(d, (dateCounts.get(d) ?? 0) + 1);
  }

  const usedLabels = new Set<string>();
  const rows: Array<{ dateLabel: string; series: string; value: number }> = [];

  data.trends.forEach((pt, idx) => {
    const shortDate = baseDates[idx] ?? `#${idx + 1}`;
    let uniqueDate =
      (dateCounts.get(shortDate) ?? 0) > 1
        ? `${shortDate}\u200B${idx}`
        : shortDate;
    if (usedLabels.has(uniqueDate)) {
      uniqueDate = `${shortDate}\u200B${idx + 1}`;
    }
    usedLabels.add(uniqueDate);

    if (chartMode === 'growth') {
      rows.push({ dateLabel: uniqueDate, series: prodLabel, value: pt.prodLines });
      rows.push({ dateLabel: uniqueDate, series: testLabel, value: pt.testLines });
    } else {
      rows.push({ dateLabel: uniqueDate, series: overBudgetLabel, value: pt.filesOverBudget });
      if (pt.debtRemaining !== null) {
        rows.push({ dateLabel: uniqueDate, series: debtLabel, value: pt.debtRemaining });
      }
    }
  });
  return rows;
}

function buildOverviewAnatomyRows(
  data: OverviewResponse | undefined,
  anatomyMode: AnatomyMode,
  t: TranslateFn,
): AnatomyBarRow[] {
  if (!data) {
    return [];
  }
  const isGitRepo = data.meta.isGitRepo;
  const raw: AnatomyBarRow[] =
    anatomyMode === 'zone'
      ? data.anatomyByZone.map((z) => ({
          id: z.id,
          label: z.label,
          subMeta: t('overview.anatomy.packagesCount', { count: z.packageCount }),
          prodLines: z.prodLines,
          testLines: z.testLines,
          totalLines: z.prodLines + z.testLines,
          deltaLines: isGitRepo ? z.deltaLines : null,
        }))
      : data.anatomyByLanguage.map((l) => ({
          id: l.language,
          label: l.language,
          subMeta: t('overview.anatomy.filesCount', { count: l.fileCount }),
          prodLines: l.prodLines,
          testLines: l.testLines,
          totalLines: l.prodLines + l.testLines,
          deltaLines: isGitRepo ? l.deltaLines : null,
        }));

  const sorted = [...raw].sort((a, b) => b.totalLines - a.totalLines);
  if (sorted.length <= 6) {
    return sorted;
  }

  const top6 = sorted.slice(0, 6);
  const rest = sorted.slice(6);
  const otherProd = rest.reduce((acc, item) => acc + item.prodLines, 0);
  const otherTest = rest.reduce((acc, item) => acc + item.testLines, 0);
  const hasDelta = rest.some((item) => item.deltaLines !== null);
  const otherDelta = hasDelta
    ? rest.reduce((acc, item) => acc + (item.deltaLines ?? 0), 0)
    : null;

  top6.push({
    id: '__other__',
    label: t('common.other', undefined, 'Other'),
    subMeta:
      anatomyMode === 'zone'
        ? t('overview.anatomy.packagesCount', { count: rest.length })
        : t('overview.anatomy.filesCount', { count: rest.length }),
    prodLines: otherProd,
    testLines: otherTest,
    totalLines: otherProd + otherTest,
    deltaLines: isGitRepo ? otherDelta : null,
  });
  return top6;
}

function buildOverviewMetricItems(
  data: OverviewResponse,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): UIMetricBandItem[] {
  const { meta, metrics } = data;
  const prodDeltaStr = meta.isGitRepo ? formatSignedDelta(metrics.prodLinesDelta, locale) : null;
  const overBudgetDeltaStr = meta.isGitRepo
    ? formatSignedDelta(metrics.filesOverBudgetDelta, locale)
    : null;

  const overBudgetUnit =
    metrics.filesOverBudget > 0
      ? overBudgetDeltaStr
        ? t('overview.metrics.filesUnitWithDelta', { delta: overBudgetDeltaStr })
        : t('overview.metrics.filesUnit', undefined, 'files')
      : t('overview.metrics.withinBudgetUnit', undefined, 'within budget');

  const overBudgetTone =
    metrics.filesOverBudgetError > 0
      ? 'error'
      : metrics.filesOverBudgetWarn > 0
        ? 'warning'
        : 'default';

  const debtBurnedStr =
    metrics.debtBurnedPercent !== null ? `${Math.round(metrics.debtBurnedPercent)}%` : '0%';

  return [
    {
      key: 'prod-code',
      label: t('overview.metrics.prodCode', undefined, 'Production code'),
      value: formatNumber(metrics.prodLines, undefined, locale),
      unit: prodDeltaStr
        ? t('overview.metrics.prodUnitWithDelta', { delta: prodDeltaStr })
        : t('overview.metrics.prodUnit', undefined, 'lines'),
      hint: t('overview.metrics.prodHint', {
        prodFiles: formatNumber(metrics.prodFiles, undefined, locale),
        docsLines: formatNumber(metrics.docsLines, undefined, locale),
        configLines: formatNumber(metrics.configLines, undefined, locale),
      }),
    },
    {
      key: 'test-ratio',
      label: t('overview.metrics.testRatio', undefined, 'Test-to-prod ratio'),
      value: `${metrics.testToProdRatio.toFixed(2)}×`,
      unit: `${formatNumber(metrics.testLines, undefined, locale)} ${t('overview.metrics.testLinesUnit', undefined, 'test lines')}`,
      hint: t('overview.metrics.testHint', {
        testFiles: formatNumber(metrics.testFiles, undefined, locale),
      }),
    },
    {
      key: 'files-over-budget',
      label: t('overview.metrics.filesOverBudget', undefined, 'Files over budget'),
      value: formatNumber(metrics.filesOverBudget, undefined, locale),
      unit: overBudgetUnit,
      hint:
        metrics.filesOverBudget > 0
          ? t('overview.metrics.overBudgetBreakdown', {
              error: formatNumber(metrics.filesOverBudgetError, undefined, locale),
              warn: formatNumber(metrics.filesOverBudgetWarn, undefined, locale),
            })
          : undefined,
      tone: overBudgetTone,
    },
    {
      key: 'debt-ceiling',
      label: t('overview.metrics.debtUnderCeiling', undefined, 'Debt under ceiling'),
      value: formatNumber(
        metrics.activeCeilingsCount > 0 ? metrics.debtRemaining : 0,
        undefined,
        locale,
      ),
      unit:
        metrics.activeCeilingsCount > 0
          ? t('overview.metrics.debtCeilingUnit', {
              initial: formatNumber(metrics.debtInitialTotal, undefined, locale),
              burned: debtBurnedStr,
            })
          : t('overview.metrics.noActiveCeilings', undefined, 'active ceilings'),
    },
  ];
}

function resolveOverviewChartEmptyCopy(
  meta: OverviewResponse['meta'],
  t: TranslateFn,
): { title: string; desc: string } {
  if (!meta.isGitRepo) {
    return {
      title: t('overview.chart.nonGitTitle', undefined, 'Historical trends require Git'),
      desc: t(
        'overview.chart.nonGitDesc',
        undefined,
        'This workspace is not a Git repository. Current file counts and modularity budgets remain active.',
      ),
    };
  }
  if (meta.isShallowRepo) {
    return {
      title: t('overview.chart.shallowTitle', undefined, 'Limited commit history in window'),
      desc: t(
        'overview.chart.shallowDesc',
        undefined,
        'Fetch deeper Git history to reconstruct multi-point growth and debt curves.',
      ),
    };
  }
  return {
    title: t('overview.chart.singlePointTitle', undefined, 'Baseline commit recorded'),
    desc: t(
      'overview.chart.singlePointDesc',
      undefined,
      'Trend lines appear once at least two commits exist within the selected time window.',
    ),
  };
}

export function OverviewView({
  data,
  isLoading,
  isError,
  error,
  onRetry,
  onNavigateTab,
}: OverviewViewProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const palette = useChartColors();
  const [chartMode, setChartMode] = React.useState<ChartMode>('growth');
  const [anatomyMode, setAnatomyMode] = React.useState<AnatomyMode>('zone');

  const chartSeriesData = React.useMemo(
    () => buildOverviewChartRows(data, chartMode, locale, t),
    [chartMode, data, locale, t],
  );

  const anatomyRows = React.useMemo(
    () => buildOverviewAnatomyRows(data, anatomyMode, t),
    [anatomyMode, data, t],
  );

  if (isLoading && !data) {
    return <UISkeletonDashboard metrics={4} chart tableRows={4} />;
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('overview.loadErrorTitle', undefined, 'Could not load quality overview')}
        description={formatErrorMessage(
          error,
          t('overview.loadErrorDesc', undefined, 'The quality telemetry endpoint did not respond.'),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={onRetry}
      />
    );
  }

  if (!data) {
    return <UISkeletonDashboard metrics={4} chart tableRows={4} />;
  }

  const { meta, verdict } = data;
  const { tone: verdictTone, text: verdictText, nonReadyProvidersCount } =
    resolveOverviewVerdict(data, t);
  const metricItems = buildOverviewMetricItems(data, locale, t);

  const chartColors =
    chartMode === 'growth'
      ? [palette.getColor(0), palette.getColor(1)]
      : [palette.getColor(2), palette.getColor(3)];

  const isChartEmpty = !meta.isGitRepo || chartSeriesData.length === 0;
  const { title: chartEmptyTitle, desc: chartEmptyDesc } = resolveOverviewChartEmptyCopy(
    meta,
    t,
  );

  const shallowFooterText =
    meta.isGitRepo && meta.isShallowRepo && !isChartEmpty
      ? t('overview.chart.shallowFooter', { commits: meta.availableCommitsInWindow })
      : null;

  return (
    <div className={styles.viewStack}>
      <section className={styles.panelSurface}>
        <div className={styles.verdictStrip}>
          <div className={styles.verdictMain}>
            <UIStatusMark tone={verdictTone} label={verdictText} />
            {verdict.standardsBreached > 0 && (
              <UIButton
                variant="link"
                size="small"
                onClick={() => onNavigateTab('standards', { filter: 'breached' })}
              >
                {t('overview.verdict.reviewBreaches', undefined, 'Review breaches →')}
              </UIButton>
            )}
            {verdict.standardsBreached === 0 && nonReadyProvidersCount > 0 && (
              <UIButton
                variant="link"
                size="small"
                onClick={() => onNavigateTab('standards')}
              >
                {t('overview.verdict.reviewProviders', undefined, 'Check providers →')}
              </UIButton>
            )}
          </div>

          <div className={styles.verdictMeta}>
            {meta.isGitRepo && meta.isShallowRepo && (
              <UITag variant="neutral">
                {t('overview.verdict.shallowClone', undefined, 'Shallow Git history')}
              </UITag>
            )}
            {meta.headSha && (
              <span className={styles.shaChip} title={meta.headSha}>
                {meta.branch ? `${meta.branch} · ` : ''}
                {formatShortSha(meta.headSha)}
              </span>
            )}
            <UITimestamp value={meta.scannedAt} mode="relative" />
          </div>
        </div>

        <div className={styles.metricBandWrap}>
          <UIMetricBand items={metricItems} />
        </div>
      </section>

      <div className={styles.bandBGrid}>
        <section className={[styles.panelSurface, styles.panelFullHeight].join(' ')}>
          <div className={styles.panelHeader}>
            <div className={styles.panelTitleGroup}>
              <h2 className={styles.panelTitle}>
                {t('overview.chart.title', undefined, 'Historical trends')}
              </h2>
            </div>
            <UISegmented
              size="small"
              value={chartMode}
              options={[
                {
                  label: t('overview.chart.modeGrowth', undefined, 'Code growth'),
                  value: 'growth',
                },
                {
                  label: t('overview.chart.modeBurndown', undefined, 'Debt burn-down'),
                  value: 'burndown',
                },
              ]}
              onChange={(val) => setChartMode(String(val) as ChartMode)}
            />
          </div>

          <div className={styles.panelBody}>
            {isChartEmpty ? (
              <UIEmptyState
                compact
                title={chartEmptyTitle}
                description={chartEmptyDesc}
              />
            ) : (
              <div className={styles.chartCanvasWrap}>
                <UILineChart
                  data={chartSeriesData}
                  height={220}
                  xField="dateLabel"
                  yField="value"
                  colorField="series"
                  seriesField="series"
                  colors={chartColors}
                  axis={{
                    x: {
                      title: false,
                      labelAutoRotate: false,
                      labelAutoHide: true,
                      tickCount: 5,
                      labelFormatter: (val: string) =>
                        String(val).split('\u200B')[0] ?? String(val),
                    },
                    y: {
                      title: false,
                      tickCount: 4,
                      labelFormatter: (val: number) =>
                        formatNumber(Number(val), { notation: 'compact' }, locale),
                    },
                  }}
                />
              </div>
            )}
          </div>

          {shallowFooterText && (
            <div className={styles.panelFooter}>
              <span>{shallowFooterText}</span>
            </div>
          )}
        </section>

        <OverviewAnatomyCard
          anatomyMode={anatomyMode}
          anatomyRows={anatomyRows}
          onChangeMode={setAnatomyMode}
        />
      </div>

      <OverviewPreviewPanels data={data} onNavigateTab={onNavigateTab} />
    </div>
  );
}
