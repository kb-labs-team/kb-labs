import * as React from 'react';
import {
  UIButton,
  UIErrorState,
  UIMessage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UITag,
  formatErrorMessage,
  studioFetch,
  useAsyncAction,
  useData,
  useNavigation,
  usePluginI18n,
  useProjectScope,
  useScopedHotkey,
} from '@kb-labs/sdk/studio';
import {
  VIDEO_BASE_PATH,
  type AspectRatio,
  type ExportRecord,
} from '../../contracts/index.js';
import { ReelInspectorTabs, type InspectorSegmentKey } from './ReelInspectorTabs';
import { StagePlayer, type StageCompareMode } from './StagePlayer';
import { TimelineTrackDeck } from './TimelineTrackDeck';
import {
  buildVideoApiPath,
  downloadExportMp4,
  downloadSrtFile,
  normalizeReelBundle,
} from './video-helpers';
import styles from './VideoStudio.module.css';

const HASH = String.fromCharCode(35);

export interface ReelTheatreViewProps {
  reelId: string;
  revision: number | null;
  aspect: AspectRatio | null;
  canWrite: boolean;
  engineReachable?: boolean;
  onChangeRevision: (rev: number | null) => void;
  onChangeAspect: (aspect: AspectRatio) => void;
}

function handleCompletedAutoDownload(
  bundle: ReturnType<typeof normalizeReelBundle>,
  pendingAutoDownloadId: string | null,
  projectScope: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
  clearPending: () => void,
): void {
  if (!pendingAutoDownloadId || !bundle) {
    return;
  }
  const target = bundle.exports.find((e) => e.id === pendingAutoDownloadId);
  if (!target) {
    return;
  }
  if (target.status === 'ready') {
    clearPending();
    if (typeof document !== 'undefined') {
      void UIMessage.success(
        t(
          'player.exportReadyToast',
          { aspect: target.aspect },
          `${target.aspect} MP4 is ready — downloading file`,
        ),
      );
    }
    void downloadExportMp4(bundle.reel.id, target, projectScope).catch((err) => {
      if (typeof document !== 'undefined') {
        void UIMessage.error(formatErrorMessage(err));
      }
    });
  } else if (target.status === 'failed') {
    clearPending();
    if (typeof document !== 'undefined') {
      void UIMessage.error(target.error ?? t('status.failed', undefined, 'Failed'));
    }
  }
}

function resolveTheatreBundleState(
  bundle: NonNullable<ReturnType<typeof normalizeReelBundle>>,
  prevBundle: ReturnType<typeof normalizeReelBundle>,
  compareMode: StageCompareMode,
) {
  const distinctPrevReel =
    prevBundle && prevBundle.reel.revision !== bundle.reel.revision
      ? prevBundle.reel
      : null;
  const activeBundle =
    compareMode === 'before' && prevBundle && distinctPrevReel ? prevBundle : bundle;
  const isHistoricalRevision =
    (bundle.revisions.length > 0 && bundle.reel.revision < Math.max(...bundle.revisions)) ||
    compareMode === 'before';
  return { distinctPrevReel, activeBundle, isHistoricalRevision };
}

function formatExportCtaLabel(
  runningExport: ExportRecord | null,
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string,
): string {
  if (!runningExport) {
    return t('header.exportMp4', undefined, 'Export MP4');
  }
  return t(
    'player.renderingBtn',
    {
      done: runningExport.completedSegments,
      total: runningExport.totalSegments,
    },
    `Rendering ${runningExport.completedSegments}/${runningExport.totalSegments}…`,
  );
}

export function ReelTheatreView({
  reelId,
  revision,
  aspect,
  canWrite,
  engineReachable,
  onChangeRevision,
  onChangeAspect,
}: ReelTheatreViewProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const { navigate } = useNavigation();
  const projectScope = useProjectScope();

  const reelEndpoint = `${VIDEO_BASE_PATH}/reels/${encodeURIComponent(reelId)}`;
  const detailQuery = useData<unknown>(reelEndpoint, {
    params: revision !== null ? { revision } : undefined,
  });
  const { refetch: refetchDetail } = detailQuery;

  const bundle = React.useMemo(
    () => normalizeReelBundle(detailQuery.data),
    [detailQuery.data],
  );

  const priorRevNumber =
    bundle && bundle.reel.revision > 1 ? bundle.reel.revision - 1 : undefined;

  const prevQuery = useData<unknown>(reelEndpoint, {
    params: priorRevNumber !== undefined ? { revision: priorRevNumber } : undefined,
    enabled: Boolean(priorRevNumber !== undefined),
  });

  const prevBundle = React.useMemo(
    () => normalizeReelBundle(prevQuery.data),
    [prevQuery.data],
  );

  const [activeTimeMs, setActiveTimeMs] = React.useState(240);
  const [activeAspect, setActiveAspect] = React.useState<AspectRatio>(
    () => aspect ?? '16:9',
  );
  const [compareMode, setCompareMode] = React.useState<StageCompareMode>('current');
  const [inspectorSegment, setInspectorSegment] =
    React.useState<InspectorSegmentKey>('scenes');
  const [pendingAutoDownloadId, setPendingAutoDownloadId] = React.useState<string | null>(
    null,
  );

  // Reset transient state when switching to a different reel
  React.useEffect(() => {
    setActiveTimeMs(240);
    setCompareMode('current');
    setPendingAutoDownloadId(null);
  }, [reelId]);

  React.useEffect(() => {
    if (aspect) {
      setActiveAspect(aspect);
    } else if (bundle?.reel.defaultAspect) {
      setActiveAspect(bundle.reel.defaultAspect);
    }
  }, [aspect, bundle?.reel.defaultAspect]);

  // Clamp playhead if switching to a shorter revision
  const totalDurationMs = bundle?.timeline.totalDurationMs;
  React.useEffect(() => {
    if (totalDurationMs === undefined) {
      return;
    }
    const maxMs = Math.max(0, totalDurationMs - 1);
    setActiveTimeMs((prev) => (prev > maxMs ? maxMs : prev));
  }, [totalDurationMs]);

  const runningExport = React.useMemo(
    () => bundle?.exports.find((e) => e.status === 'queued' || e.status === 'running') ?? null,
    [bundle?.exports],
  );
  const hasRunningExport = runningExport !== null;

  React.useEffect(() => {
    if (!hasRunningExport) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      void refetchDetail();
    }, 1100);
    return () => window.clearInterval(timer);
  }, [hasRunningExport, refetchDetail]);

  React.useEffect(() => {
    handleCompletedAutoDownload(bundle, pendingAutoDownloadId, projectScope, t, () =>
      setPendingAutoDownloadId(null),
    );
  }, [bundle, pendingAutoDownloadId, projectScope, t]);

  useScopedHotkey('r', () => {
    void refetchDetail();
  });

  const exportAction = useAsyncAction(
    async () => {
      if (!bundle) {
        return undefined;
      }
      setInspectorSegment('exports');
      if (typeof document !== 'undefined') {
        void UIMessage.info(
          t(
            'player.exportStartedToast',
            { aspect: activeAspect },
            `Rendering ${activeAspect} MP4…`,
          ),
        );
      }
      const res = await studioFetch<ExportRecord | { export: ExportRecord }>(
        buildVideoApiPath(`/reels/${encodeURIComponent(bundle.reel.id)}/exports`, projectScope),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            aspect: activeAspect,
            fps: bundle.reel.fps,
          }),
        },
      );
      const created =
        res && typeof res === 'object' && 'export' in res ? res.export : res;
      if (created?.id) {
        setPendingAutoDownloadId(created.id);
      }
      await refetchDetail();
      return res;
    },
    {
      errorMessage: (err) => formatErrorMessage(err),
    },
  );

  if (detailQuery.isLoading && !bundle) {
    return (
      <div className={styles.pageStack}>
        <UISkeleton active lines={6} />
      </div>
    );
  }

  if ((detailQuery.isError || !bundle) && !detailQuery.isLoading) {
    return (
      <UIErrorState
        layout="panel"
        title={t('error.loadTitle', undefined, 'Could not load video workspace')}
        description={formatErrorMessage(
          detailQuery.error,
          t(
            'error.loadDescription',
            undefined,
            'Check project permissions or workspace runtime connectivity and retry.',
          ),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void refetchDetail()}
      />
    );
  }

  if (!bundle) {
    return <UISkeleton active lines={6} />;
  }

  const { distinctPrevReel, activeBundle, isHistoricalRevision } = resolveTheatreBundleState(
    bundle,
    prevBundle,
    compareMode,
  );
  const canEncodeNow = canWrite && engineReachable !== false;

  const handleEditInAgent = (pinDraft?: string) => {
    const promptParam = pinDraft
      ? `?draft=${encodeURIComponent(pinDraft)}`
      : `?reel=${encodeURIComponent(bundle.reel.id)}`;
    navigate(`/p/agent${promptParam}`);
  };

  const revisionOptions = bundle.revisions.map((rev) => ({
    label: t('player.revCurrent', { rev }, `Rev ${HASH}${rev}`),
    value: rev,
  }));

  return (
    <div className={styles.pageStack}>
      <UIPageHeader
        title={activeBundle.reel.title}
        description={activeBundle.reel.brief}
        actions={
          <div className={styles.headerActions}>
            {!canWrite && (
              <UITag variant="neutral">
                {t('player.readOnlyNotice', undefined, 'Read-only access')}
              </UITag>
            )}
            {revisionOptions.length > 1 && (
              <UISelect
                aria-label={t('player.revCurrent', { rev: bundle.reel.revision }, `Rev ${HASH}${bundle.reel.revision}`)}
                size="small"
                width="sm"
                value={bundle.reel.revision}
                options={revisionOptions}
                onChange={(val) => {
                  const next = Number(val);
                  setCompareMode('current');
                  onChangeRevision(Number.isFinite(next) ? next : null);
                }}
              />
            )}
            <UIButton
              variant="default"
              onClick={() => downloadSrtFile(activeBundle.reel, activeBundle.srt)}
            >
              {t('player.downloadSrt', undefined, 'Download .srt')}
            </UIButton>
            {canWrite && (
              <UIButton
                variant={canEncodeNow ? 'default' : 'primary'}
                onClick={() => handleEditInAgent()}
              >
                {t('header.editInAgent', undefined, 'Edit in Agent')}
              </UIButton>
            )}
            {canEncodeNow && (
              <UIButton
                variant="primary"
                loading={exportAction.isPending || hasRunningExport}
                disabled={isHistoricalRevision}
                title={
                  isHistoricalRevision
                    ? t(
                        'player.switchLatestToExport',
                        undefined,
                        'Switch to latest revision to export',
                      )
                    : undefined
                }
                onClick={() => void exportAction.run()}
              >
                {formatExportCtaLabel(runningExport, t)}
              </UIButton>
            )}
          </div>
        }
      />

      <div className={styles.nleWorkbench}>
        <div className={styles.nleWorkbenchTop}>
          <StagePlayer
            reel={bundle.reel}
            prevReel={distinctPrevReel}
            prevRevisionNumber={priorRevNumber}
            compareMode={compareMode}
            onCompareModeChange={setCompareMode}
            lint={activeBundle.lint}
            variant="theatre"
            showTimeline="none"
            aspect={activeAspect}
            timeMs={activeTimeMs}
            canWrite={canWrite}
            onAspectChange={(nextAspect) => {
              setActiveAspect(nextAspect);
              onChangeAspect(nextAspect);
            }}
            onTimeChange={setActiveTimeMs}
            onInsertPin={(draftToken) => {
              handleEditInAgent(draftToken);
            }}
          />

          <ReelInspectorTabs
            reel={activeBundle.reel}
            timeline={activeBundle.timeline}
            lint={activeBundle.lint}
            exports={bundle.exports}
            srt={activeBundle.srt}
            activeTimeMs={activeTimeMs}
            canWrite={canWrite}
            engineReachable={engineReachable}
            isHistoricalRevision={isHistoricalRevision}
            activeSegment={inspectorSegment}
            onSegmentChange={setInspectorSegment}
            onSeek={(nextMs, nextAspect) => {
              setActiveTimeMs(nextMs);
              if (nextAspect) {
                setActiveAspect(nextAspect);
                onChangeAspect(nextAspect);
              }
            }}
            onExportsChanged={() => void refetchDetail()}
          />
        </div>

        <section className={styles.nleStandalonePanel}>
          <TimelineTrackDeck
            reel={activeBundle.reel}
            timeline={activeBundle.timeline}
            lint={activeBundle.lint}
            activeTimeMs={activeTimeMs}
            aspect={activeAspect}
            variant="full"
            onSeek={setActiveTimeMs}
          />
        </section>
      </div>
    </div>
  );
}
