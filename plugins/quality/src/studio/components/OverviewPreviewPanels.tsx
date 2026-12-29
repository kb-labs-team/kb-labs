import * as React from 'react';
import {
  UIButton,
  UIEmptyState,
  UISegmented,
  UIStatusMark,
  formatNumber,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { OverviewResponse } from '../../contracts/index.js';
import { DebtCeilingMeter } from './DebtCeilingMeter';
import {
  formatSignedDelta,
  formatZoneAndDir,
  getLocalizedStandardTitle,
  getProviderLabel,
  splitFilePath,
  type QualityTabKey,
  type QualityUrlParams,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export type AnatomyMode = 'zone' | 'language';

export interface AnatomyBarRow {
  id: string;
  label: string;
  subMeta: string;
  prodLines: number;
  testLines: number;
  totalLines: number;
  deltaLines: number | null;
}

export interface OverviewAnatomyCardProps {
  anatomyMode: AnatomyMode;
  anatomyRows: AnatomyBarRow[];
  onChangeMode: (next: AnatomyMode) => void;
}

export function OverviewAnatomyCard({
  anatomyMode,
  anatomyRows,
  onChangeMode,
}: OverviewAnatomyCardProps): React.ReactElement {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const maxAnatomyTotal = Math.max(1, ...anatomyRows.map((r) => r.totalLines));

  return (
    <section className={[styles.panelSurface, styles.panelFullHeight].join(' ')}>
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleGroup}>
          <h2 className={styles.panelTitle}>
            {t('overview.anatomy.title', undefined, 'Codebase anatomy')}
          </h2>
        </div>
        <UISegmented
          size="small"
          value={anatomyMode}
          options={[
            { label: t('overview.anatomy.byZone', undefined, 'By zone'), value: 'zone' },
            {
              label: t('overview.anatomy.byLanguage', undefined, 'By language'),
              value: 'language',
            },
          ]}
          onChange={(val) => onChangeMode(String(val) as AnatomyMode)}
        />
      </div>

      <div className={styles.panelBody}>
        {anatomyRows.length === 0 ? (
          <UIEmptyState
            compact
            title={t('overview.anatomy.emptyTitle', undefined, 'No source files indexed')}
            description={t(
              'overview.anatomy.emptyDesc',
              undefined,
              'Check classification ignore patterns in settings if files are missing.',
            )}
          />
        ) : (
          <div className={styles.anatomyList}>
            {anatomyRows.map((row) => {
              const prodPct = Math.round((row.prodLines / maxAnatomyTotal) * 1000) / 10;
              const testPct = Math.round((row.testLines / maxAnatomyTotal) * 1000) / 10;
              const signedDelta = formatSignedDelta(row.deltaLines, locale);
              const barStyle = {
                '--prod-pct': `${prodPct}%`,
                '--test-pct': `${testPct}%`,
              } as React.CSSProperties;

              return (
                <div key={row.id} className={styles.anatomyRow}>
                  <div className={styles.anatomyRowHeader}>
                    <span className={styles.anatomyNameGroup}>
                      <span className={styles.anatomyName}>{row.label}</span>
                      <span className={styles.anatomySubMeta}>{row.subMeta}</span>
                    </span>
                    <span className={styles.anatomyNumbers}>
                      <span className={styles.anatomyTotal}>
                        {formatNumber(row.totalLines, undefined, locale)}
                      </span>
                      {signedDelta && (
                        <span className={styles.anatomyDelta}>{signedDelta}</span>
                      )}
                    </span>
                  </div>
                  <div className={styles.anatomyBarTrack} style={barStyle}>
                    <span className={styles.anatomyBarProd} />
                    <span className={styles.anatomyBarTest} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className={styles.panelFooter}>
        <div className={styles.anatomyLegend}>
          <span className={styles.legendItem}>
            <span className={styles.legendDotProd} aria-hidden="true" />
            <span>{t('overview.anatomy.legendProd', undefined, 'Production')}</span>
          </span>
          <span className={styles.legendItem}>
            <span className={styles.legendDotTest} aria-hidden="true" />
            <span>{t('overview.anatomy.legendTest', undefined, 'Tests')}</span>
          </span>
        </div>
      </div>
    </section>
  );
}

export interface OverviewPreviewPanelsProps {
  data: OverviewResponse;
  onNavigateTab: (
    tab: QualityTabKey,
    extra?: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
}

export function OverviewPreviewPanels({
  data,
  onNavigateTab,
}: OverviewPreviewPanelsProps): React.ReactElement {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const { meta, metrics } = data;
  const topHotspots = data.topHotspots.slice(0, 5);
  const topCeilings = data.topCeilings.slice(0, 5);

  const totalHotspotCount = data.allHotspotsWithinBudget
    ? data.topHotspots.length
    : Math.max(data.totalAttentionHotspots, data.topHotspots.length);
  const showHotspotShowingText =
    topHotspots.length > 0 && totalHotspotCount > topHotspots.length;

  const totalCeilingCount = Math.max(metrics.activeCeilingsCount, data.topCeilings.length);
  const showCeilingShowingText =
    topCeilings.length > 0 && totalCeilingCount > topCeilings.length;

  return (
    <div className={styles.bandCGrid}>
      <section className={[styles.panelSurface, styles.panelFullHeight].join(' ')}>
        <div className={styles.panelHeader}>
          <div className={styles.panelTitleGroup}>
            <h2 className={styles.panelTitle}>
              {data.allHotspotsWithinBudget
                ? t(
                    'overview.hotspots.titleClean',
                    undefined,
                    'Most active files — all within budget',
                  )
                : t('overview.hotspots.titleAttention', undefined, 'Hotspots needing attention')}
            </h2>
            <p className={styles.panelSubtitle}>
              {data.allHotspotsWithinBudget
                ? t(
                    'overview.hotspots.subtitleClean',
                    undefined,
                    'Every active file stays within configured line and nesting budgets.',
                  )
                : t('overview.hotspots.subtitleAttention', {
                    count: Math.max(data.totalAttentionHotspots, topHotspots.length),
                  })}
            </p>
          </div>
        </div>

        <div className={styles.panelBodyFlush}>
          {topHotspots.length === 0 ? (
            <UIEmptyState
              compact
              title={t('overview.hotspots.emptyTitle', undefined, 'No source files found')}
              description={t(
                'overview.hotspots.emptyDesc',
                undefined,
                'Source files will appear here once indexed.',
              )}
            />
          ) : (
            <div className={styles.previewList}>
              {topHotspots.map((item) => {
                const { basename, dir } = splitFilePath(item.path);
                const metricClass = [
                  styles.previewRowMetric,
                  item.budgetStatus === 'error' && styles.previewRowMetricError,
                  (item.budgetStatus === 'warn' || item.budgetStatus === 'under-ceiling') &&
                    styles.previewRowMetricWarn,
                ]
                  .filter(Boolean)
                  .join(' ');

                const openItem = () =>
                  onNavigateTab('hotspots', { file: item.path });

                return (
                  <div
                    key={item.path}
                    role="button"
                    tabIndex={0}
                    className={styles.previewRow}
                    onClick={openItem}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openItem();
                      }
                    }}
                  >
                    <div className={styles.previewRowPrimary}>
                      <span className={[styles.previewRowTitle, styles.monoText].join(' ')}>
                        {basename}
                      </span>
                      <span className={styles.previewRowMeta}>
                        {formatZoneAndDir(item.zoneLabel, dir)}
                      </span>
                    </div>
                    <div className={styles.previewRowTrailing}>
                      <span className={metricClass}>
                        {`${formatNumber(item.codeLines, undefined, locale)} / ${formatNumber(item.budgetError, undefined, locale)}`}
                      </span>
                      <span className={styles.previewRowMeta}>
                        {t('overview.hotspots.commitsMeta', {
                          count: meta.isGitRepo ? item.commits : 0,
                        })}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className={styles.panelFooter}>
          <span>
            {showHotspotShowingText
              ? t(
                  'overview.preview.showingCount',
                  {
                    shown: formatNumber(topHotspots.length, undefined, locale),
                    total: formatNumber(totalHotspotCount, undefined, locale),
                  },
                  `Showing ${topHotspots.length} of ${totalHotspotCount}`,
                )
              : ''}
          </span>
          <UIButton
            variant="link"
            size="small"
            onClick={() => onNavigateTab('hotspots')}
          >
            {t('overview.hotspots.viewAll', undefined, 'View all →')}
          </UIButton>
        </div>
      </section>

      <section className={[styles.panelSurface, styles.panelFullHeight].join(' ')}>
        <div className={styles.panelHeader}>
          <div className={styles.panelTitleGroup}>
            <h2 className={styles.panelTitle}>
              {t('overview.ceilings.title', undefined, 'Active debt ceilings')}
            </h2>
            <p className={styles.panelSubtitle}>
              {topCeilings.length > 0
                ? t('overview.ceilings.subtitleActive', {
                    count: Math.max(metrics.activeCeilingsCount, topCeilings.length),
                  })
                : t(
                    'overview.ceilings.subtitleZero',
                    undefined,
                    'Zero legacy debt ceilings active',
                  )}
            </p>
          </div>
        </div>

        <div className={styles.panelBodyFlush}>
          {topCeilings.length === 0 ? (
            <div className={styles.constitutionBox}>
              <UIStatusMark
                tone="success"
                label={t(
                  'overview.ceilings.constitutionTitle',
                  undefined,
                  'Enforced constitution',
                )}
              />
              <p className={styles.constitutionDesc}>
                {t(
                  'overview.ceilings.constitutionDesc',
                  undefined,
                  'Zero legacy debt ceilings remain active. Every enabled standard enforces strict zero-tolerance checks.',
                )}
              </p>
            </div>
          ) : (
            <div className={styles.previewList}>
              {topCeilings.map((ceiling) => {
                const openStandard = () =>
                  onNavigateTab('standards', {
                    filter: 'under-ceiling',
                    standard: ceiling.standardId,
                  });

                return (
                  <div
                    key={ceiling.standardId}
                    role="button"
                    tabIndex={0}
                    className={[styles.previewRow, styles.previewRowWithMeter].join(' ')}
                    onClick={openStandard}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openStandard();
                      }
                    }}
                  >
                    <div className={styles.previewRowPrimary}>
                      <span className={styles.previewRowTitle}>
                        {getLocalizedStandardTitle(ceiling, t)}
                      </span>
                      <span className={styles.previewRowMeta}>
                        {getProviderLabel(ceiling.provider, t)}
                      </span>
                    </div>
                    <div className={styles.previewMeterCell}>
                      <DebtCeilingMeter
                        currentCount={ceiling.currentCount}
                        ceilingCount={ceiling.ceilingCount}
                        initialCount={ceiling.initialCount}
                        canLockStrict={ceiling.provider !== 'external-ratchet'}
                        locale={locale}
                        t={t}
                        compact
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className={styles.panelFooter}>
          <span>
            {showCeilingShowingText
              ? t(
                  'overview.preview.showingCount',
                  {
                    shown: formatNumber(topCeilings.length, undefined, locale),
                    total: formatNumber(totalCeilingCount, undefined, locale),
                  },
                  `Showing ${topCeilings.length} of ${totalCeilingCount}`,
                )
              : ''}
          </span>
          <UIButton
            variant="link"
            size="small"
            onClick={() => onNavigateTab('standards')}
          >
            {t('overview.ceilings.viewAll', undefined, 'View all standards →')}
          </UIButton>
        </div>
      </section>
    </div>
  );
}
