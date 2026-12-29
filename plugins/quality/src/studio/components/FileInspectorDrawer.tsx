import * as React from 'react';
import {
  UIAreaChart,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIKeyValueList,
  UITag,
  formatNumber,
  useChartColors,
  usePluginI18n,
  type SupportedStudioLocale,
  type UIKeyValueItem,
} from '@kb-labs/sdk/studio';
import type { HotspotFileEntry } from '../../contracts/index.js';
import {
  buildLocalizedFileSignals,
  formatShortChartDate,
  formatShortChartTime,
  formatSignedDelta,
  splitFilePath,
  type TranslateFn,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface FileInspectorDrawerProps {
  file: HotspotFileEntry | null;
  isGitRepo: boolean;
  onClose: () => void;
}

const AREA_FILL_STYLE = { fillOpacity: 0.16 };

function buildFileHistoryData(
  file: HotspotFileEntry | null,
  isGitRepo: boolean,
  locale: SupportedStudioLocale,
): Array<{ dateLabel: string; codeLines: number }> {
  if (!file?.history || !isGitRepo || file.history.length < 2) {
    return [];
  }
  const baseDates = file.history.map((pt, idx) =>
    formatShortChartDate(pt.timestamp, pt.label || `#${idx + 1}`, locale),
  );
  const counts = new Map<string, number>();
  for (const d of baseDates) {
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }

  const usedLabels = new Set<string>();
  return file.history.map((pt, idx) => {
    const shortDate = baseDates[idx] ?? `#${idx + 1}`;
    let label = shortDate;
    if ((counts.get(shortDate) ?? 0) > 1) {
      const timePart = formatShortChartTime(pt.timestamp, locale);
      label = timePart ? `${shortDate} ${timePart}` : `${shortDate} #${idx + 1}`;
    }
    if (usedLabels.has(label)) {
      label = `${label} #${idx + 1}`;
    }
    usedLabels.add(label);
    return {
      dateLabel: label,
      codeLines: pt.codeLines,
    };
  });
}

function resolveFileBudgetBadge(
  file: HotspotFileEntry,
  locale: SupportedStudioLocale,
  t: TranslateFn,
): { variant: 'error' | 'warning' | 'success'; label: string } {
  if (file.budgetStatus === 'error') {
    return {
      variant: 'error',
      label: t('hotspots.budget.error', undefined, 'Over limit'),
    };
  }
  if (file.budgetStatus === 'under-ceiling') {
    return {
      variant: 'warning',
      label: t('hotspots.budget.underCeiling', undefined, 'Under ceiling'),
    };
  }
  if (file.budgetStatus === 'warn') {
    return {
      variant: 'warning',
      label: t('hotspots.budget.warn', {
        warn: formatNumber(file.budgetWarn, undefined, locale),
      }),
    };
  }
  return {
    variant: 'success',
    label: t('hotspots.budget.within', undefined, 'Within budget'),
  };
}

export function FileInspectorDrawer({
  file,
  isGitRepo,
  onClose,
}: FileInspectorDrawerProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const palette = useChartColors();

  const historyData = React.useMemo(
    () => buildFileHistoryData(file, isGitRepo, locale),
    [file, isGitRepo, locale],
  );

  if (!file) {
    return (
      <UIDrawer
        open={false}
        width={460}
        mobileBottomSheet
        onClose={onClose}
        title={t('hotspots.drawer.title', undefined, 'File inspector')}
      >
        {null}
      </UIDrawer>
    );
  }

  const { basename } = splitFilePath(file.path);
  const headroom = file.budgetError - file.codeLines;
  const headroomStr =
    headroom >= 0
      ? `+${formatNumber(headroom, undefined, locale)}`
      : `−${formatNumber(Math.abs(headroom), undefined, locale)}`;

  const { variant: budgetTagVariant, label: budgetTagLabel } = resolveFileBudgetBadge(
    file,
    locale,
    t,
  );

  const localizedSignals = buildLocalizedFileSignals(file, isGitRepo, locale, t);

  const kvItems: UIKeyValueItem[] = [
    {
      key: 'codeLines',
      label: t('hotspots.drawer.kv.codeLines', undefined, 'Code lines'),
      value: formatNumber(file.codeLines, undefined, locale),
      mono: true,
    },
    {
      key: 'commentsBlank',
      label: t('hotspots.drawer.kv.commentsBlank', undefined, 'Comments / blank'),
      value: `${formatNumber(file.commentLines, undefined, locale)} / ${formatNumber(file.blankLines, undefined, locale)}`,
      mono: true,
    },
    {
      key: 'budget',
      label: t('hotspots.drawer.kv.budgetThresholds', undefined, 'Warn / limit budget'),
      value: `${formatNumber(file.budgetWarn, undefined, locale)} / ${formatNumber(file.budgetError, undefined, locale)}`,
      mono: true,
    },
    {
      key: 'headroom',
      label: t('hotspots.drawer.kv.headroom', undefined, 'Remaining headroom'),
      value: headroomStr,
      mono: true,
    },
    {
      key: 'commits',
      label: t('hotspots.drawer.kv.commits', undefined, 'Commits in window'),
      value: isGitRepo
        ? file.fixCommits > 0
          ? t('hotspots.table.commitsWithFixes', {
              commits: file.commits,
              fixes: file.fixCommits,
            })
          : formatNumber(file.commits, undefined, locale)
        : t('hotspots.table.noGit', undefined, 'Snapshot only'),
      mono: isGitRepo && file.fixCommits === 0,
    },
    {
      key: 'netDelta',
      label: t('hotspots.drawer.kv.netDelta', undefined, 'Net line delta'),
      value: isGitRepo
        ? formatSignedDelta(file.netDelta, locale) ?? '0'
        : t('common.na', undefined, '—'),
      mono: true,
    },
    {
      key: 'nesting',
      label: t('hotspots.drawer.kv.maxIndent', undefined, 'Max / p95 nesting'),
      value: `${file.maxIndent} / ${file.p95Indent}`,
      mono: true,
    },
    {
      key: 'deepLines',
      label: t('hotspots.drawer.kv.deepLines', undefined, 'Deeply nested lines'),
      value: formatNumber(file.deepLinesCount, undefined, locale),
      mono: true,
    },
  ];

  return (
    <UIDrawer
      open={Boolean(file)}
      width={460}
      mobileBottomSheet
      onClose={onClose}
      title={basename}
      footer={
        <div className={styles.drawerFooterBar}>
          <UIButton variant="default" onClick={onClose}>
            {t('common.close', undefined, 'Close')}
          </UIButton>
          <UICopyButton
            variant="primary"
            size="middle"
            value={file.agentBrief}
            label={t('common.copyAgentBrief', undefined, 'Copy agent brief')}
          />
        </div>
      }
    >
      <div className={styles.drawerStack}>
        <div className={styles.drawerPathHeader}>
          <span className={styles.violationPath}>{file.path}</span>
          <div className={styles.drawerTagsRow}>
            <UITag variant={budgetTagVariant}>{budgetTagLabel}</UITag>
            <UITag variant="neutral">{file.zoneLabel}</UITag>
            <UITag variant="neutral">{file.language}</UITag>
            {file.role === 'test' && (
              <UITag variant="info">{t('hotspots.role.test', undefined, 'Test')}</UITag>
            )}
          </div>
        </div>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('hotspots.drawer.chartTitle', undefined, 'Historical code lines')}
          </h3>
          <div className={styles.drawerChartBox}>
            {historyData.length >= 2 ? (
              <UIAreaChart
                data={historyData}
                height={140}
                xField="dateLabel"
                yField="codeLines"
                colors={[palette.getColor(0)]}
                style={AREA_FILL_STYLE}
                axis={{
                  x: {
                    title: false,
                    labelAutoRotate: false,
                    labelAutoHide: true,
                    tickCount: 5,
                  },
                  y: {
                    title: false,
                    tickCount: 4,
                  },
                }}
              />
            ) : (
              <span className={styles.cellSecondary}>
                {t(
                  'hotspots.drawer.chartEmpty',
                  undefined,
                  'Historical curve appears once multiple commits modify this file in Git.',
                )}
              </span>
            )}
          </div>
        </section>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('hotspots.drawer.metricsTitle', undefined, 'Modularity & activity breakdown')}
          </h3>
          <UIKeyValueList items={kvItems} columns={2} />
        </section>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('hotspots.drawer.zoneContractTitle', undefined, 'Zone & decomposition signals')}
          </h3>
          <UIKeyValueList
            columns={1}
            items={[
              {
                key: 'zone',
                label: t('hotspots.drawer.zoneLabel', undefined, 'Zone'),
                value: `${file.zoneLabel} (${file.zoneId})`,
              },
              ...(file.packageName
                ? [
                    {
                      key: 'pkg',
                      label: t('hotspots.drawer.packageLabel', undefined, 'Package'),
                      value: file.packageName,
                      mono: true,
                    },
                  ]
                : []),
            ]}
          />
          {localizedSignals.length > 0 && (
            <div className={styles.drawerTagsRow}>
              {localizedSignals.map((signal, idx) => (
                <UITag key={`signal-${idx}`} variant="neutral">
                  {signal}
                </UITag>
              ))}
            </div>
          )}
        </section>

        <section className={styles.drawerSection}>
          <h3 className={styles.drawerSectionTitle}>
            {t('drawer.agentBriefTitle', undefined, 'Agent refactoring brief')}
          </h3>
          <UICodeBlock
            code={file.agentBrief}
            title={basename}
            language="markdown"
            copyable
            wrappable
            defaultWrap
            maxHeight={260}
          />
        </section>
      </div>
    </UIDrawer>
  );
}
