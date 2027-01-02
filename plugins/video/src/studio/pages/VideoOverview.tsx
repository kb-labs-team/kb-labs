import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIConfirmModal,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIInput,
  UIMetricBand,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UISkeletonMetricBand,
  UIStatusBadge,
  UIStatusMark,
  UITable,
  UITabs,
  UITimestamp,
  formatBytes,
  formatErrorMessage,
  studioFetch,
  useAsyncAction,
  useData,
  usePermissions,
  usePluginI18n,
  useProjectScope,
  useScopedHotkey,
  useShellBack,
  type UIMetricBandItem,
  type UIStatusMarkTone,
} from '@kb-labs/sdk/studio';
import {
  VIDEO_BASE_PATH,
  VIDEO_RBAC_PERMISSIONS,
  VIDEO_ROUTES,
  formatTimecode,
} from '../../contracts/index.js';
import { NewReelModal } from '../components/NewReelModal';
import { ReelTheatreView } from '../components/ReelTheatreView';
import {
  ExportsCatalogTab,
  TemplatesCatalogTab,
  buildReelCatalogColumns,
} from '../components/VideoCatalogTabs';
import { VideoSettingsView } from '../components/VideoSettingsView';
import {
  BUILTIN_SCENE_TEMPLATES,
  buildVideoApiPath,
  buildVideoSearch,
  normalizeOverviewPayload,
  useVideoUrlState,
  type NormalizedVideoOverview,
  type ReelCatalogRow,
  type TranslateFn,
  type VideoCatalogTab,
  type VideoStatusFilter,
} from '../components/video-helpers';
import styles from '../components/VideoStudio.module.css';

function safeExtractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl.replace(/^https?:\/\//, '');
  }
}

function buildVideoSummaryPresentation(
  overview: NormalizedVideoOverview,
  t: TranslateFn,
): {
  verdictTone: UIStatusMarkTone;
  verdictLabel: string;
  endpointHost: string;
  latestUpdatedAt: string | null;
  metricItems: UIMetricBandItem[];
} {
  const totalScenes = overview.reels.reduce((sum, r) => sum + r.sceneCount, 0);
  const totalDurationMs = overview.reels.reduce((sum, r) => sum + r.durationMs, 0);
  const totalReadyBytes = overview.exports
    .filter((e) => e.status === 'ready' && typeof e.byteSize === 'number')
    .reduce((sum, e) => sum + (e.byteSize ?? 0), 0);

  const hasIssues = overview.metrics.frameIssues > 0 || overview.hasPartialExportFailure;
  const verdictTone: UIStatusMarkTone = hasIssues
    ? 'warning'
    : overview.engine.reachable
      ? 'success'
      : 'default';

  const verdictLabel =
    overview.metrics.frameIssues > 0
      ? t(
          'metrics.verdictAttention',
          { count: overview.metrics.frameIssues },
          `Needs attention · ${overview.metrics.frameIssues} frame issues`,
        )
      : overview.engine.reachable
        ? t('metrics.verdictReady', undefined, 'Ready for export · Rendering engine online')
        : t(
            'metrics.verdictPreviewOnly',
            undefined,
            'Live preview active · MP4 encoder offline',
          );

  const endpointHost = safeExtractHost(overview.engine.engineUrl);
  const latestUpdatedAt = overview.reels[0]?.updatedAt ?? overview.exports[0]?.updatedAt ?? null;

  const reelsUnit =
    totalScenes > 0
      ? [
          t('table.scenesCount', { count: totalScenes }, `${totalScenes} scenes`),
          totalDurationMs > 0 ? formatTimecode(totalDurationMs) : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : t('metrics.reelsEmptyUnit', undefined, 'in project');

  const exportsUnit =
    totalReadyBytes > 0
      ? `${formatBytes(totalReadyBytes)} · H.264`
      : t('metrics.exportsUnit', undefined, 'H.264 deliverables');

  const metricItems: UIMetricBandItem[] = [
    {
      key: 'reels',
      label: t('metrics.reels', undefined, 'Project reels'),
      value: overview.metrics.totalReels,
      unit: reelsUnit,
    },
    {
      key: 'exports',
      label: t('metrics.readyExports', undefined, 'Ready MP4s'),
      value: overview.metrics.readyExports,
      unit: exportsUnit,
    },
    {
      key: 'checks',
      label: t('metrics.frameChecks', undefined, 'Frame checks'),
      value: overview.metrics.frameIssues,
      unit:
        overview.metrics.frameIssues === 0
          ? t('metrics.checksClean', undefined, 'All clear')
          : t(
              'metrics.checksIssues',
              { count: overview.metrics.frameIssues },
              `${overview.metrics.frameIssues} issues`,
            ),
      tone: overview.metrics.frameIssues > 0 ? 'warning' : 'default',
    },
    {
      key: 'engine',
      label: t('metrics.engineStatus', undefined, 'Rendering engine'),
      value: overview.engine.reachable
        ? t('metrics.engineOnline', undefined, 'Online')
        : t('metrics.engineOffline', undefined, 'Live preview only'),
      unit: overview.engine.reachable
        ? t('metrics.engineOnlineUnit', undefined, '60 fps · segment cache')
        : t('metrics.engineOfflineUnit', undefined, 'Canvas2D stage'),
      tone: overview.engine.reachable ? 'default' : 'muted',
    },
  ];

  return { verdictTone, verdictLabel, endpointHost, latestUpdatedAt, metricItems };
}

export interface VideoOverviewProps {
  /** Optional search string override for deterministic SSR and component tests. */
  initialSearch?: string;
}

export default function VideoOverview({
  initialSearch,
}: VideoOverviewProps = {}): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const { hasPermission } = usePermissions();
  const projectScope = useProjectScope();
  const { params, rawSearch, currentPath, updateParams } = useVideoUrlState(initialSearch);

  const [isNewModalOpen, setIsNewModalOpen] = React.useState(false);
  const [reelToDelete, setReelToDelete] = React.useState<ReelCatalogRow | null>(null);

  const canWrite =
    hasPermission(VIDEO_RBAC_PERMISSIONS.WRITE) ||
    hasPermission(VIDEO_RBAC_PERMISSIONS.MANAGE) ||
    hasPermission('write') ||
    hasPermission('manage');
  const canDelete =
    hasPermission(VIDEO_RBAC_PERMISSIONS.MANAGE) || hasPermission('manage');
  const canManageProjectSettings = hasPermission('plugins:write');

  const isSettingsView = params.view === 'settings';
  const isTheatreView = !isSettingsView && Boolean(params.reel);

  const priorCatalogTabRef = React.useRef<VideoCatalogTab>(params.tab);
  if (!isSettingsView && !isTheatreView) {
    priorCatalogTabRef.current = params.tab;
  }

  const backSearch = buildVideoSearch(rawSearch, {
    view: null,
    reel: null,
    rev: null,
    aspect: null,
    tab: priorCatalogTabRef.current,
  });
  const backDestination = `${currentPath}${backSearch}`;

  const handleBackToCatalog = React.useCallback(() => {
    updateParams({
      view: null,
      reel: null,
      rev: null,
      aspect: null,
      tab: priorCatalogTabRef.current,
    });
  }, [updateParams]);

  useShellBack(
    isSettingsView || isTheatreView
      ? {
          to: backDestination,
          onBack: handleBackToCatalog,
          label: t('header.backToVideo', undefined, 'Back to Video'),
        }
      : null,
  );

  const overviewQuery = useData<unknown>(
    `${VIDEO_BASE_PATH}${VIDEO_ROUTES.OVERVIEW}`,
    {
      enabled: !isSettingsView,
    },
  );
  const { refetch: refetchOverview } = overviewQuery;

  const overview = React.useMemo(
    () => (overviewQuery.data ? normalizeOverviewPayload(overviewQuery.data) : null),
    [overviewQuery.data],
  );

  const hasRunningExport = Boolean(
    overview?.exports.some((e) => e.status === 'queued' || e.status === 'running'),
  );
  React.useEffect(() => {
    if (!hasRunningExport || isSettingsView || isTheatreView) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      void refetchOverview();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [hasRunningExport, isSettingsView, isTheatreView, refetchOverview]);

  useScopedHotkey(
    'r',
    () => {
      if (!isSettingsView && !isTheatreView) {
        void refetchOverview();
      }
    },
    { enabled: !isSettingsView && !isTheatreView },
  );

  const deleteReelAction = useAsyncAction(
    async (target: ReelCatalogRow) => {
      await studioFetch(
        buildVideoApiPath(`/reels/${encodeURIComponent(target.id)}`, projectScope),
        {
          method: 'DELETE',
        },
      );
      setReelToDelete(null);
      await refetchOverview();
    },
    {
      errorMessage: (err) => formatErrorMessage(err),
    },
  );

  if (isSettingsView) {
    return (
      <UIPage width="narrow">
        <VideoSettingsView
          canManageProjectSettings={canManageProjectSettings}
          onSaved={() => void refetchOverview()}
        />
      </UIPage>
    );
  }

  if (isTheatreView && params.reel) {
    return (
      <UIPage width="default">
        <ReelTheatreView
          reelId={params.reel}
          revision={params.rev}
          aspect={params.aspect}
          canWrite={canWrite}
          engineReachable={overview?.engine.reachable}
          onChangeRevision={(rev) => updateParams({ rev })}
          onChangeAspect={(aspect) => updateParams({ aspect })}
        />
      </UIPage>
    );
  }

  const isInitialLoading = overviewQuery.isLoading && !overview;
  const isLoadError = overviewQuery.isError && !overview;

  const statusLabels: Record<string, string> = {
    ready: t('status.ready', undefined, 'Ready'),
    rendering: t('status.rendering', undefined, 'Rendering'),
    running: t('status.rendering', undefined, 'Rendering'),
    queued: t('status.rendering', undefined, 'Rendering'),
    draft: t('status.draft', undefined, 'Draft'),
    attention: t('status.attention', undefined, 'Needs attention'),
    failed: t('status.failed', undefined, 'Failed'),
  };

  const statusMapForBadge: Record<string, string> = {
    ready: 'ready',
    rendering: 'pending',
    draft: 'idle',
    attention: 'degraded',
    failed: 'failed',
  };

  const allReels = overview?.reels ?? [];
  const queryLower = params.q.toLowerCase();

  const filteredReels = allReels.filter((row) => {
    if (params.status === 'ready' && row.status !== 'ready') {
      return false;
    }
    if (params.status === 'draft' && row.status !== 'draft' && row.status !== 'rendering') {
      return false;
    }
    if (
      params.status === 'attention' &&
      row.status !== 'attention' &&
      row.status !== 'failed'
    ) {
      return false;
    }
    if (queryLower) {
      const hay = `${row.title} ${row.brief} ${row.id}`.toLowerCase();
      if (!hay.includes(queryLower)) {
        return false;
      }
    }
    return true;
  });

  const activeFilterCount =
    (params.q.length > 0 ? 1 : 0) + (params.status !== 'all' ? 1 : 0);

  const handleResetFilters = () => {
    updateParams({ q: null, status: 'all' });
  };

  const reelColumns = buildReelCatalogColumns({
    t,
    canManage: canDelete,
    statusLabels,
    statusMapForBadge,
    onRequestDelete: setReelToDelete,
  });

  const renderReelsTab = () => {
    if (isInitialLoading) {
      return (
        <div className={styles.pageStack}>
          <UISkeletonMetricBand count={4} />
          <UISkeleton active lines={5} />
        </div>
      );
    }

    if (isLoadError || !overview) {
      return (
        <UIErrorState
          layout="panel"
          title={t('error.loadTitle', undefined, 'Could not load video workspace')}
          description={formatErrorMessage(
            overviewQuery.error,
            t(
              'error.loadDescription',
              undefined,
              'Check project permissions or workspace runtime connectivity and retry.',
            ),
          )}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void overviewQuery.refetch()}
        />
      );
    }

    return (
      <div className={styles.pageStack}>
        {!overview.engine.reachable && (
          <UIAlert
            variant="info"
            showIcon
            message={t(
              'engine.unconfiguredTitle',
              undefined,
              'Rendering service agent-reel is offline',
            )}
            description={t(
              'engine.unconfiguredBody',
              undefined,
              '60 fps live preview, storyboard edits, 4D pins, and SRT subtitles work immediately. Start agent-reel-daemon to encode H.264 MP4 files.',
            )}
          />
        )}

        {overview.hasPartialExportFailure && (
          <UIAlert
            variant="warning"
            showIcon
            message={t(
              'engine.partialFailure',
              undefined,
              'Some format exports failed. Ready formats remain available for download below.',
            )}
          />
        )}

        {(() => {
          const summary = buildVideoSummaryPresentation(overview, t);
          return (
            <section className={styles.summaryBandCard}>
              <div className={styles.verdictRow}>
                <div className={styles.verdictLead}>
                  <UIStatusMark tone={summary.verdictTone} label={summary.verdictLabel} />
                </div>
                <div className={styles.verdictMeta}>
                  <span className={styles.reelSlugChip}>{summary.endpointHost}</span>
                  {summary.latestUpdatedAt && (
                    <>
                      <span className={styles.metaDot} aria-hidden="true">
                        ·
                      </span>
                      <UITimestamp value={summary.latestUpdatedAt} mode="relative" />
                    </>
                  )}
                </div>
              </div>
              <UIMetricBand items={summary.metricItems} />
            </section>
          );
        })()}

        {allReels.length === 0 ? (
          <section className={styles.panelSurface}>
            <UIEmptyState
              title={t('empty.title', undefined, 'No reels in this project yet')}
              description={t(
                'empty.description',
                undefined,
                'Open Agent Chat to draft a release script, attach AgentDesk screenshots, and preview scenes live.',
              )}
              action={
                canWrite ? (
                  <UIButton variant="default" onClick={() => setIsNewModalOpen(true)}>
                    {t('header.newInAgent', undefined, 'New reel in Agent')}
                  </UIButton>
                ) : undefined
              }
            />
          </section>
        ) : (
          <>
            <UIFilterBar
              search={
                <UIInput
                  value={params.q}
                  allowClear
                  placeholder={t(
                    'filter.searchPlaceholder',
                    undefined,
                    'Search reels by title or brief…',
                  )}
                  onChange={(val) => updateParams({ q: val || null })}
                />
              }
              primary={
                <UISelect
                  aria-label={t('filter.statusAll', undefined, 'All statuses')}
                  width="md"
                  value={params.status}
                  options={[
                    { label: t('filter.statusAll', undefined, 'All statuses'), value: 'all' },
                    { label: t('filter.statusReady', undefined, 'Ready'), value: 'ready' },
                    { label: t('filter.statusDraft', undefined, 'Draft'), value: 'draft' },
                    {
                      label: t('filter.statusAttention', undefined, 'Needs attention'),
                      value: 'attention',
                    },
                  ]}
                  onChange={(val) =>
                    updateParams({ status: String(val) as VideoStatusFilter })
                  }
                />
              }
              meta={
                <span className={styles.tabularMeta}>
                  {t(
                    'filter.resultsCount',
                    { count: filteredReels.length },
                    `${filteredReels.length} reels`,
                  )}
                </span>
              }
              activeFilterCount={activeFilterCount}
              onReset={handleResetFilters}
              showDesktopReset
            />

            {filteredReels.length === 0 ? (
              <section className={styles.panelSurface}>
                <UIEmptyState
                  title={t(
                    'empty.filteredTitle',
                    undefined,
                    'No reels match the current filter',
                  )}
                  description={t(
                    'empty.filteredDescription',
                    undefined,
                    'Adjust the search query or reset status filters.',
                  )}
                  action={
                    <UIButton variant="default" onClick={handleResetFilters}>
                      {t('empty.resetFilters', undefined, 'Reset filters')}
                    </UIButton>
                  }
                />
              </section>
            ) : (
              <section className={[styles.panelSurface, styles.tablePanelSurface].join(' ')}>
                <UITable<ReelCatalogRow>
                  ariaLabel={t('tabs.reels', undefined, 'Reels')}
                  rowKey="id"
                  columns={reelColumns}
                  dataSource={filteredReels}
                  pagination={false}
                  onRow={(row) => ({
                    onClick: () => updateParams({ reel: row.id }),
                  })}
                  mobileCardRender={(row) => (
                    <div className={styles.mobileRowContent}>
                      <div className={styles.mobileRowTop}>
                        <span className={styles.reelTitleText}>{row.title}</span>
                        <UIStatusBadge
                          status={statusMapForBadge[row.status] ?? row.status}
                          label={statusLabels[row.status] ?? row.status}
                        />
                      </div>
                      <div className={styles.mobileRowBottom}>
                        <span>
                          {t(
                            'table.scenesCount',
                            { count: row.sceneCount },
                            `${row.sceneCount} scenes`,
                          )}
                        </span>
                        <span>{row.targets.join(' · ')}</span>
                        <UITimestamp value={row.updatedAt} mode="relative" />
                      </div>
                    </div>
                  )}
                />
              </section>
            )}
          </>
        )}
      </div>
    );
  };

  const showPrimaryHeaderCta = canWrite && !isLoadError;

  return (
    <UIPage width="default">
      <UIPageHeader
        title={t('header.title', undefined, 'Video')}
        description={
          <span className={styles.pageHeaderDesc}>
            {t(
              'header.subtitle',
              undefined,
              'Release reels, storyboards, and rendered exports driven by agents.',
            )}
          </span>
        }
        actions={
          <div className={styles.headerActions}>
            <UIButton
              variant="text"
              onClick={() => void overviewQuery.refetch()}
              loading={overviewQuery.isFetching && !isInitialLoading}
            >
              {t('common.refresh', undefined, 'Refresh')}
            </UIButton>
            <UIButton
              variant="default"
              onClick={() => updateParams({ view: 'settings' })}
            >
              {t('header.settings', undefined, 'Settings')}
            </UIButton>
            {showPrimaryHeaderCta && (
              <UIButton variant="primary" onClick={() => setIsNewModalOpen(true)}>
                {t('header.newInAgent', undefined, 'New reel in Agent')}
              </UIButton>
            )}
          </div>
        }
        tabs={
          <UITabs
            activeKey={params.tab}
            onChange={(next) =>
              updateParams({
                tab: next as VideoCatalogTab,
                reel: null,
                rev: null,
              })
            }
            items={[
              {
                key: 'reels',
                label: t('tabs.reels', undefined, 'Reels'),
                children: renderReelsTab(),
              },
              {
                key: 'exports',
                label: t('tabs.exports', undefined, 'Exports'),
                children: (
                  <ExportsCatalogTab
                    overview={overview}
                    isInitialLoading={isInitialLoading}
                    isLoadError={isLoadError}
                    statusLabels={statusLabels}
                    onRetry={() => void overviewQuery.refetch()}
                    onSelectReel={(reelId) => updateParams({ reel: reelId })}
                  />
                ),
              },
              {
                key: 'templates',
                label: t('tabs.templates', undefined, 'Templates'),
                children: (
                  <TemplatesCatalogTab
                    templates={overview?.templates ?? BUILTIN_SCENE_TEMPLATES}
                    isInitialLoading={isInitialLoading}
                  />
                ),
              },
            ]}
          />
        }
      />

      <NewReelModal
        open={isNewModalOpen}
        onClose={() => setIsNewModalOpen(false)}
        onCreated={(createdReelId) => {
          setIsNewModalOpen(false);
          void overviewQuery.refetch();
          updateParams({ reel: createdReelId });
        }}
      />

      <UIConfirmModal
        open={Boolean(reelToDelete)}
        danger
        title={t('deleteModal.title', undefined, 'Delete reel?')}
        description={t(
          'deleteModal.description',
          undefined,
          'This removes the reel storyboard, revision history, and export metadata from this project.',
        )}
        confirmLabel={t('common.delete', undefined, 'Delete')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        loading={deleteReelAction.isPending}
        onCancel={() => setReelToDelete(null)}
        onConfirm={() => {
          if (reelToDelete) {
            void deleteReelAction.run(reelToDelete);
          }
        }}
      />
    </UIPage>
  );
}
