import * as React from 'react';
import {
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UIInput,
  UISegmented,
  UISelect,
  UISkeletonTable,
  UITable,
  UITag,
  formatErrorMessage,
  formatNumber,
  useData,
  useKeyboardList,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type HotspotFileEntry,
  type HotspotFilterKind,
  type HotspotsResponse,
  type QualityWindow,
} from '../../contracts/index.js';
import { FileInspectorDrawer } from './FileInspectorDrawer';
import {
  formatZoneAndDir,
  resolveHotspotFilter,
  splitFilePath,
  type QualityUrlParams,
} from './quality-helpers';
import styles from './QualityStudio.module.css';

export interface HotspotsViewProps {
  window: QualityWindow;
  urlFilter: string | null;
  urlZone: string | null;
  urlFile: string | null;
  urlQuery: string | null;
  refreshToken?: number;
  knownIsGitRepo?: boolean;
  onUpdateParams: (
    patch: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
  ) => void;
}

export function HotspotsView({
  window: activeWindow,
  urlFilter,
  urlZone,
  urlFile,
  urlQuery,
  refreshToken,
  knownIsGitRepo,
  onUpdateParams,
}: HotspotsViewProps) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  const [searchQuery, setSearchQuery] = React.useState(urlQuery ?? '');

  React.useEffect(() => {
    setSearchQuery(urlQuery ?? '');
  }, [urlQuery]);

  React.useEffect(() => {
    const trimmed = searchQuery.trim();
    const currentQ = urlQuery ?? '';
    if (trimmed === currentQ) {
      return;
    }
    const timer = globalThis.setTimeout(() => {
      onUpdateParams({ q: trimmed || null });
    }, 200);
    return () => globalThis.clearTimeout(timer);
  }, [onUpdateParams, searchQuery, urlQuery]);

  const initialIsGit = knownIsGitRepo ?? true;
  const requestedFilter = resolveHotspotFilter(urlFilter, initialIsGit);

  const queryParams = React.useMemo(() => {
    const params: Record<string, string> = {
      window: activeWindow,
      filter: requestedFilter,
    };
    if (urlZone) {
      params.zone = urlZone;
    }
    if (searchQuery.trim()) {
      params.search = searchQuery.trim();
    }
    return params;
  }, [activeWindow, requestedFilter, searchQuery, urlZone]);

  const { data, isLoading, isError, error, refetch } = useData<HotspotsResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.HOTSPOTS}`,
    { params: queryParams },
  );

  const lastRefreshTokenRef = React.useRef(refreshToken);
  React.useEffect(() => {
    if (refreshToken !== undefined && refreshToken !== lastRefreshTokenRef.current) {
      lastRefreshTokenRef.current = refreshToken;
      void refetch();
    }
  }, [refetch, refreshToken]);

  const isGitRepo = data?.meta.isGitRepo ?? initialIsGit;
  const effectiveFilter = resolveHotspotFilter(urlFilter, isGitRepo);

  const filteredItems = React.useMemo(() => {
    if (!data) {
      return [];
    }
    const q = searchQuery.trim().toLowerCase();
    return data.items.filter((item) => {
      if (urlZone && item.zoneId !== urlZone) {
        return false;
      }
      if (q) {
        const hay = `${item.path} ${item.packageName ?? ''} ${item.zoneLabel}`.toLowerCase();
        if (!hay.includes(q)) {
          return false;
        }
      }
      if (effectiveFilter === 'over-budget') {
        return item.budgetStatus !== 'within';
      }
      if (effectiveFilter === 'overheating') {
        return item.pressureScore > 0 || item.commits > 1 || item.budgetStatus !== 'within';
      }
      if (effectiveFilter === 'fastest-growing') {
        return item.netDelta > 0;
      }
      return true;
    });
  }, [data, effectiveFilter, searchQuery, urlZone]);

  const selectedFile = React.useMemo(() => {
    if (!urlFile || !data) {
      return null;
    }
    return data.items.find((item) => item.path === urlFile) ?? null;
  }, [data, urlFile]);

  const { onKeyDown } = useKeyboardList({
    count: filteredItems.length,
    vimKeys: true,
    enabled: !selectedFile,
    onSelect: (idx) => {
      const target = filteredItems[idx];
      if (target) {
        onUpdateParams({ file: target.path });
      }
    },
    onEscape: () => {
      if (urlFile) {
        onUpdateParams({ file: null });
      }
    },
  });

  if (isLoading && !data) {
    return <UISkeletonTable rows={6} />;
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('hotspots.loadErrorTitle', undefined, 'Could not load file hotspots')}
        description={formatErrorMessage(
          error,
          t(
            'hotspots.loadErrorDesc',
            undefined,
            'The hotspots telemetry endpoint did not respond.',
          ),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void refetch()}
      />
    );
  }

  if (!data) {
    return <UISkeletonTable rows={6} />;
  }

  const renderBudgetCaption = (record: HotspotFileEntry) => {
    if (record.budgetStatus === 'error') {
      return (
        <span className={styles.previewRowMetricError}>
          {t('hotspots.budget.error', undefined, 'Over limit')}
        </span>
      );
    }
    if (record.budgetStatus === 'under-ceiling') {
      return (
        <span className={styles.previewRowMetricWarn}>
          {t('hotspots.budget.underCeiling', undefined, 'Under ceiling')}
        </span>
      );
    }
    if (record.budgetStatus === 'warn') {
      return (
        <span className={styles.previewRowMetricWarn}>
          {t('hotspots.budget.warn', {
            warn: formatNumber(record.budgetWarn, undefined, locale),
          })}
        </span>
      );
    }
    return (
      <span className={styles.cellSecondary}>
        {t('hotspots.budget.within', undefined, 'Within budget')}
      </span>
    );
  };

  const renderTrendTag = (trend: HotspotFileEntry['trend']) => {
    if (trend === 'rising') {
      return (
        <UITag variant="warning">
          {t('hotspots.trend.rising', undefined, 'Churn rising ↑')}
        </UITag>
      );
    }
    if (trend === 'stabilizing') {
      return (
        <UITag variant="success">
          {t('hotspots.trend.stabilizing', undefined, 'Stabilizing ↓')}
        </UITag>
      );
    }
    return (
      <UITag variant="neutral">
        {t('hotspots.trend.steady', undefined, 'Steady')}
      </UITag>
    );
  };

  const columns: UITableColumn<HotspotFileEntry>[] = [
    {
      key: 'file',
      title: t('hotspots.col.file', undefined, 'File & zone'),
      width: '36%',
      render: (_val, record) => {
        const { basename, dir } = splitFilePath(record.path);
        return (
          <div className={styles.cellStack}>
            <span className={styles.cellPrimary}>
              <span
                className={[styles.monoText, styles.basenameTruncate].join(' ')}
                title={record.path}
              >
                {basename}
              </span>
              {record.role === 'test' && (
                <UITag variant="neutral">
                  {t('hotspots.role.test', undefined, 'Test')}
                </UITag>
              )}
            </span>
            <span className={styles.cellSecondary} title={record.path}>
              {formatZoneAndDir(record.zoneLabel, dir)}
            </span>
          </div>
        );
      },
    },
    {
      key: 'lines',
      title: t('hotspots.col.lines', undefined, 'Lines vs. budget'),
      width: '16%',
      align: 'right',
      render: (_val, record) => (
        <div className={styles.cellStackRight}>
          <span className={styles.cellPrimary}>
            {`${formatNumber(record.codeLines, undefined, locale)} / ${formatNumber(record.budgetError, undefined, locale)}`}
          </span>
          {renderBudgetCaption(record)}
        </div>
      ),
    },
    {
      key: 'activity',
      title: t('hotspots.col.activity', undefined, 'Activity'),
      width: '18%',
      align: 'right',
      render: (_val, record) =>
        isGitRepo ? (
          <div className={styles.cellStackRight}>
            <span className={styles.cellPrimary}>
              {record.fixCommits > 0
                ? t('hotspots.table.commitsWithFixes', {
                    commits: record.commits,
                    fixes: record.fixCommits,
                  })
                : t('hotspots.table.commitsCount', { count: record.commits })}
            </span>
            <span className={styles.cellSecondary}>
              {`+${formatNumber(record.linesAdded, undefined, locale)} / −${formatNumber(record.linesDeleted, undefined, locale)}`}
            </span>
          </div>
        ) : (
          <div className={styles.cellStackRight}>
            <span className={styles.cellSecondary}>
              {t('common.na', undefined, '—')}
            </span>
            <span className={styles.cellSecondary}>
              {t('hotspots.table.noGit', undefined, 'Snapshot only')}
            </span>
          </div>
        ),
    },
    {
      key: 'nesting',
      title: t('hotspots.col.nesting', undefined, 'Max nesting'),
      width: '15%',
      align: 'right',
      render: (_val, record) => (
        <div className={styles.cellStackRight}>
          <span className={styles.cellPrimary}>
            {t('hotspots.table.nestingLevels', { count: record.maxIndent })}
          </span>
          <span className={styles.cellSecondary}>
            {t('hotspots.table.deepLines', { count: record.deepLinesCount })}
          </span>
        </div>
      ),
    },
    {
      key: 'trend',
      title: t('hotspots.col.trend', undefined, 'Trend'),
      width: '15%',
      render: (_val, record) => renderTrendTag(record.trend),
    },
  ];

  const zoneOptions = [
    { label: t('hotspots.filter.allZones', undefined, 'All zones'), value: '__all__' },
    ...data.zones.map((z) => ({ label: z.label, value: z.id })),
  ];

  const activeFilterCount =
    (urlZone ? 1 : 0) + (searchQuery.trim() ? 1 : 0) + (urlFilter ? 1 : 0);

  return (
    <div className={styles.viewStack}>
      <UIFilterBar
        primary={
          <UISegmented
            size="small"
            value={effectiveFilter}
            options={[
              { label: t('hotspots.segment.all', undefined, 'All'), value: 'all' },
              {
                label: t('hotspots.segment.overheating', undefined, 'Overheating'),
                value: 'overheating',
                disabled: !isGitRepo,
              },
              {
                label: t('hotspots.segment.overBudget', undefined, 'Over budget'),
                value: 'over-budget',
              },
              {
                label: t('hotspots.segment.fastestGrowing', undefined, 'Fastest growing'),
                value: 'fastest-growing',
                disabled: !isGitRepo,
              },
            ]}
            onChange={(val) =>
              onUpdateParams({ filter: String(val) as HotspotFilterKind })
            }
          />
        }
        secondary={
          <UISelect
            aria-label={t('hotspots.filter.zoneAria', undefined, 'Filter by architectural zone')}
            style={{ minWidth: 168 }}
            value={urlZone ?? '__all__'}
            options={zoneOptions}
            onChange={(val) =>
              onUpdateParams({
                zone: String(val) === '__all__' ? null : String(val),
              })
            }
          />
        }
        search={
          <UIInput
            value={searchQuery}
            onChange={(val) => {
              setSearchQuery(val);
              if (!val.trim()) {
                onUpdateParams({ q: null });
              }
            }}
            allowClear
            spellCheck={false}
            placeholder={t(
              'hotspots.filter.searchPlaceholder',
              undefined,
              'Filter by file path or package…',
            )}
            prefix={<UIIcon name="search" />}
          />
        }
        meta={
          !isGitRepo
            ? `${t('hotspots.filter.resultsCount', { count: filteredItems.length })} · ${t('hotspots.filter.nonGitNotice')}`
            : t('hotspots.filter.resultsCount', { count: filteredItems.length })
        }
        activeFilterCount={activeFilterCount}
        showDesktopReset
        onReset={() => {
          setSearchQuery('');
          onUpdateParams({ filter: null, zone: null, q: null });
        }}
      />

      {filteredItems.length === 0 ? (
        <section className={styles.panelSurface}>
          <UIEmptyState
            title={t('hotspots.empty.title', undefined, 'No files match the current filters')}
            description={t(
              'hotspots.empty.desc',
              undefined,
              'Switch segments or clear the path filter to inspect other files.',
            )}
          />
        </section>
      ) : (
        <section
          className={[
            styles.panelSurface,
            styles.tablePanelSurface,
            styles.keyboardSurface,
          ].join(' ')}
          tabIndex={0}
          onKeyDown={onKeyDown}
        >
          <UITable
            ariaLabel={t('tabs.hotspots', undefined, 'Hotspots')}
            columns={columns}
            dataSource={filteredItems}
            rowKey="path"
            pagination={filteredItems.length > 25 ? { pageSize: 25 } : false}
            onRow={(record) => ({
              onClick: () => onUpdateParams({ file: record.path }),
            })}
            mobileCardRender={(record) => {
              const { basename, dir } = splitFilePath(record.path);
              const mobileMetricClass = [
                record.budgetStatus === 'error' && styles.previewRowMetricError,
                (record.budgetStatus === 'warn' ||
                  record.budgetStatus === 'under-ceiling') &&
                  styles.previewRowMetricWarn,
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <div className={styles.mobileCardStack}>
                  <div className={styles.mobileCardTop}>
                    <span className={styles.cellPrimary}>
                      <span
                        className={[styles.monoText, styles.basenameTruncate].join(' ')}
                        title={record.path}
                      >
                        {basename}
                      </span>
                      {record.role === 'test' && (
                        <UITag variant="neutral">
                          {t('hotspots.role.test', undefined, 'Test')}
                        </UITag>
                      )}
                    </span>
                    {renderTrendTag(record.trend)}
                  </div>
                  <span className={styles.cellSecondary}>
                    {formatZoneAndDir(record.zoneLabel, dir)}
                  </span>
                  <div className={styles.mobileCardMetaRow}>
                    <span className={mobileMetricClass || undefined}>
                      {`${formatNumber(record.codeLines, undefined, locale)} / ${formatNumber(record.budgetError, undefined, locale)}`}
                    </span>
                    <span>
                      {t('hotspots.table.nestingLevels', { count: record.maxIndent })}
                    </span>
                  </div>
                </div>
              );
            }}
          />
        </section>
      )}

      <FileInspectorDrawer
        file={selectedFile}
        isGitRepo={isGitRepo}
        onClose={() => onUpdateParams({ file: null })}
      />
    </div>
  );
}
