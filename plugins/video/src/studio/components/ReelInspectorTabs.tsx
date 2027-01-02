import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIMessage,
  UISegmented,
  UIStatusBadge,
  UITag,
  formatBytes,
  formatErrorMessage,
  studioFetch,
  useAsyncAction,
  usePluginI18n,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import {
  findSceneAtTime,
  formatTimecode,
  type AspectRatio,
  type ComputedTimeline,
  type ExportRecord,
  type FrameLintReport,
  type ReelProject,
} from '../../contracts/index.js';
import { buildVideoApiPath, downloadExportMp4, downloadSrtFile } from './video-helpers';
import { SceneThumbCanvas } from './TimelineTrackDeck';
import styles from './VideoStudio.module.css';

export type InspectorSegmentKey = 'scenes' | 'script' | 'checks' | 'exports';

export interface ReelInspectorTabsProps {
  reel: ReelProject;
  timeline: ComputedTimeline;
  lint: FrameLintReport;
  exports: readonly ExportRecord[];
  srt?: string;
  activeTimeMs: number;
  canWrite: boolean;
  engineReachable?: boolean;
  isHistoricalRevision?: boolean;
  defaultSegment?: InspectorSegmentKey;
  activeSegment?: InspectorSegmentKey;
  onSegmentChange?: (segment: InspectorSegmentKey) => void;
  onSeek: (timeMs: number, aspect?: AspectRatio) => void;
  onExportsChanged?: () => void;
}

export function ReelInspectorTabs({
  reel,
  timeline,
  lint,
  exports: exportsList,
  srt,
  activeTimeMs,
  canWrite,
  engineReachable,
  isHistoricalRevision = false,
  defaultSegment = 'scenes',
  activeSegment: controlledSegment,
  onSegmentChange,
  onSeek,
  onExportsChanged,
}: ReelInspectorTabsProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const projectScope = useProjectScope();
  const [internalSegment, setInternalSegment] =
    React.useState<InspectorSegmentKey>(defaultSegment);
  const segment = controlledSegment ?? internalSegment;
  const setSegment = React.useCallback(
    (next: InspectorSegmentKey) => {
      if (controlledSegment === undefined) {
        setInternalSegment(next);
      }
      onSegmentChange?.(next);
    },
    [controlledSegment, onSegmentChange],
  );
  const [downloadingId, setDownloadingId] = React.useState<string | null>(null);
  const [pendingAspect, setPendingAspect] = React.useState<AspectRatio | null>(null);
  const [pendingAutoDownloadIds, setPendingAutoDownloadIds] = React.useState<string[]>([]);

  const activeScene = React.useMemo(
    () => findSceneAtTime(timeline, activeTimeMs),
    [activeTimeMs, timeline],
  );

  const startExportAction = useAsyncAction(
    async (targetAspect: AspectRatio) => {
      setPendingAspect(targetAspect);
      try {
        if (typeof document !== 'undefined') {
          void UIMessage.info(
            t(
              'player.exportStartedToast',
              { aspect: targetAspect },
              `Rendering ${targetAspect} MP4…`,
            ),
          );
        }
        const res = await studioFetch<ExportRecord | { export: ExportRecord }>(
          buildVideoApiPath(`/reels/${encodeURIComponent(reel.id)}/exports`, projectScope),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              aspect: targetAspect,
              fps: reel.fps,
            }),
          },
        );
        const created =
          res && typeof res === 'object' && 'export' in res ? res.export : res;
        if (created?.id) {
          setPendingAutoDownloadIds((prev) =>
            prev.includes(created.id) ? prev : [...prev, created.id],
          );
        }
        onExportsChanged?.();
        return res;
      } finally {
        setPendingAspect(null);
      }
    },
    {
      errorMessage: (err) => formatErrorMessage(err),
    },
  );

  const handleDownloadMp4 = React.useCallback(
    async (exp: ExportRecord) => {
      if (downloadingId) {
        return;
      }
      setDownloadingId(exp.id);
      try {
        await downloadExportMp4(reel.id, exp, projectScope);
      } catch (err) {
        if (typeof document !== 'undefined') {
          void UIMessage.error(formatErrorMessage(err));
        }
      } finally {
        setDownloadingId(null);
      }
    },
    [downloadingId, projectScope, reel.id],
  );

  React.useEffect(() => {
    if (pendingAutoDownloadIds.length === 0) {
      return;
    }
    const failedIds = pendingAutoDownloadIds.filter((id) =>
      exportsList.some((e) => e.id === id && e.status === 'failed'),
    );
    if (failedIds.length > 0) {
      for (const fid of failedIds) {
        const failedExp = exportsList.find((e) => e.id === fid);
        if (typeof document !== 'undefined') {
          void UIMessage.error(failedExp?.error ?? t('status.failed', undefined, 'Failed'));
        }
      }
      setPendingAutoDownloadIds((prev) => prev.filter((id) => !failedIds.includes(id)));
      return;
    }
    if (downloadingId) {
      return;
    }
    const readyId = pendingAutoDownloadIds.find((id) =>
      exportsList.some((e) => e.id === id && e.status === 'ready'),
    );
    if (!readyId) {
      return;
    }
    const target = exportsList.find((e) => e.id === readyId);
    if (!target) {
      return;
    }
    setPendingAutoDownloadIds((prev) => prev.filter((id) => id !== readyId));
    if (typeof document !== 'undefined') {
      void UIMessage.success(
        t(
          'player.exportReadyToast',
          { aspect: target.aspect },
          `${target.aspect} MP4 is ready — downloading file`,
        ),
      );
    }
    void handleDownloadMp4(target);
  }, [downloadingId, exportsList, handleDownloadMp4, pendingAutoDownloadIds, t]);

  const handleRowKey = (e: React.KeyboardEvent<HTMLDivElement>, cb: () => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      cb();
    }
  };

  const statusLabels = React.useMemo(
    () => ({
      ready: t('status.ready', undefined, 'Ready'),
      running: t('status.rendering', undefined, 'Rendering'),
      queued: t('status.rendering', undefined, 'Rendering'),
      failed: t('status.failed', undefined, 'Failed'),
      draft: t('status.draft', undefined, 'Draft'),
      attention: t('status.attention', undefined, 'Needs attention'),
    }),
    [t],
  );

  const issueTotal = lint.errorCount + lint.warningCount;

  return (
    <section className={styles.panelSurface}>
      <div className={styles.panelHeader}>
        <UISegmented
          block
          size="small"
          value={segment}
          options={[
            { label: t('player.segScenes', undefined, 'Scenes'), value: 'scenes' },
            { label: t('player.segScript', undefined, 'Script'), value: 'script' },
            {
              label:
                issueTotal > 0
                  ? `${t('player.segChecks', undefined, 'Checks')} (${issueTotal})`
                  : t('player.segChecks', undefined, 'Checks'),
              value: 'checks',
            },
            {
              label:
                exportsList.length > 0
                  ? `${t('player.segExports', undefined, 'Downloads')} (${exportsList.length})`
                  : t('player.segExports', undefined, 'Downloads'),
              value: 'exports',
            },
          ]}
          onChange={(val) => setSegment(String(val) as InspectorSegmentKey)}
        />
      </div>

      <div className={styles.panelBodyFlush}>
        {segment === 'scenes' && (
          <div
            className={styles.inspectorList}
            role="group"
            aria-label={t('player.segScenes', undefined, 'Scenes')}
          >
            {timeline.scenes.map((sc) => {
              const isCurrent = sc.sceneId === activeScene.sceneId;
              const settledSeekMs = sc.startMs + Math.min(480, Math.round(sc.durationMs * 0.22));
              return (
                <div
                  key={sc.sceneId}
                  role="button"
                  tabIndex={0}
                  className={[
                    styles.inspectorRow,
                    styles.inspectorSceneRow,
                    isCurrent && styles.inspectorRowActive,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onSeek(settledSeekMs)}
                  onKeyDown={(e) => handleRowKey(e, () => onSeek(settledSeekMs))}
                >
                  <div className={styles.inspectorSceneThumb}>
                    <SceneThumbCanvas
                      reel={reel}
                      timeMs={settledSeekMs}
                      aspect="16:9"
                      thumbWidth={92}
                      className={styles.thumbCanvas}
                    />
                  </div>
                  <div className={styles.inspectorSceneMeta}>
                    <div className={styles.inspectorRowHead}>
                      <span className={styles.inspectorRowTitle}>
                        {`${sc.index + 1}. ${sc.scene.title}`}
                      </span>
                      <span className={styles.timecodeReadout}>
                        {`${formatTimecode(sc.startMs)} – ${formatTimecode(sc.endMs)}`}
                      </span>
                    </div>
                    <div className={styles.inspectorRowHead}>
                      <UITag variant="neutral">{sc.scene.template}</UITag>
                      <span className={styles.tabularMeta}>
                        {sc.wpm > 0
                          ? `${(sc.durationMs / 1000).toFixed(1)}s · ${sc.wpm} WPM`
                          : `${(sc.durationMs / 1000).toFixed(1)}s`}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {segment === 'script' && (
          <div
            className={styles.inspectorList}
            role="group"
            aria-label={t('player.segScript', undefined, 'Script')}
          >
            {timeline.scenes.map((sc) => {
              const isCurrent = sc.sceneId === activeScene.sceneId;
              const beat = reel.script.find((b) => b.sceneId === sc.sceneId);
              const copy = beat?.text ?? sc.captionText;
              return (
                <div
                  key={sc.sceneId}
                  role="button"
                  tabIndex={0}
                  className={[
                    styles.inspectorRow,
                    isCurrent && styles.inspectorRowActive,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onSeek(sc.startMs)}
                  onKeyDown={(e) => handleRowKey(e, () => onSeek(sc.startMs))}
                >
                  <div className={styles.inspectorRowHead}>
                    <span className={styles.inspectorRowTitle}>{sc.scene.title}</span>
                    <span className={styles.timecodeReadout}>
                      {formatTimecode(sc.startMs)}
                    </span>
                  </div>
                  <span className={styles.inspectorRowBody}>
                    {copy || '—'}
                  </span>
                  {beat?.notes && (
                    <span className={styles.inspectorRowHint}>{beat.notes}</span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {segment === 'checks' && (
          <div className={styles.inspectorList}>
            {lint.findings.length === 0 ? (
              <div className={styles.inspectorRowStatic}>
                <span className={styles.inspectorRowTitle}>
                  {t('metrics.checksClean', undefined, 'All clear')}
                </span>
                <UITag variant="success">
                  {t(
                    'player.checkedFrames',
                    { count: lint.checkedFrames },
                    `${lint.checkedFrames} frames`,
                  )}
                </UITag>
              </div>
            ) : (
              lint.findings.map((finding) => (
                <div
                  key={finding.id}
                  role="button"
                  tabIndex={0}
                  className={styles.inspectorRow}
                  onClick={() => onSeek(finding.timeMs, finding.aspect)}
                  onKeyDown={(e) =>
                    handleRowKey(e, () => onSeek(finding.timeMs, finding.aspect))
                  }
                >
                  <div className={styles.inspectorRowHead}>
                    <div className={styles.tagCluster}>
                      <UITag variant={finding.severity === 'error' ? 'error' : 'warning'}>
                        {finding.code}
                      </UITag>
                      <UITag variant="neutral">{finding.aspect}</UITag>
                    </div>
                    <span className={styles.timecodeReadout}>
                      {formatTimecode(finding.timeMs)}
                    </span>
                  </div>
                  <span className={styles.inspectorRowBody}>{finding.message}</span>
                  <span className={styles.inspectorRowHint}>{finding.suggestion}</span>
                </div>
              ))
            )}
          </div>
        )}

        {segment === 'exports' && (
          <div className={styles.panelBody}>
            {engineReachable === false && (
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

            <div className={styles.tagCluster}>
              <UIButton
                variant="default"
                size="small"
                onClick={() => downloadSrtFile(reel, srt)}
              >
                {t('player.downloadSrt', undefined, 'Download .srt')}
              </UIButton>

              {canWrite &&
                reel.targets.map((targetAspect) => {
                  const isAspectActive = exportsList.some(
                    (e) =>
                      e.aspect === targetAspect &&
                      (e.status === 'queued' || e.status === 'running'),
                  );
                  return (
                    <UIButton
                      key={targetAspect}
                      variant="default"
                      size="small"
                      loading={startExportAction.isPending && pendingAspect === targetAspect}
                      disabled={
                        engineReachable === false ||
                        isHistoricalRevision ||
                        isAspectActive
                      }
                      title={
                        isHistoricalRevision
                          ? t(
                              'player.switchLatestToExport',
                              undefined,
                              'Switch to latest revision to export',
                            )
                          : undefined
                      }
                      onClick={() => void startExportAction.run(targetAspect)}
                    >
                      {t(
                        'player.renderFormat',
                        { aspect: targetAspect },
                        `Render ${targetAspect}`,
                      )}
                    </UIButton>
                  );
                })}
            </div>

            {exportsList.length > 0 && (
              <div className={styles.inspectorList}>
                {exportsList.map((exp) => (
                  <div key={exp.id} className={styles.inspectorRowStatic}>
                    <div className={styles.reelPrimaryCell}>
                      <div className={styles.tagCluster}>
                        <UITag variant="neutral">{exp.aspect}</UITag>
                        <UIStatusBadge status={exp.status} labels={statusLabels} />
                        <span className={styles.tabularMeta}>
                          {exp.status === 'queued' || exp.status === 'running'
                            ? t(
                                'player.renderingProgress',
                                {
                                  fps: exp.fps,
                                  done: exp.completedSegments,
                                  total: exp.totalSegments,
                                },
                                `${exp.fps} fps · ${exp.completedSegments}/${exp.totalSegments} scenes`,
                              )
                            : t(
                                'player.cachedSegments',
                                {
                                  fps: exp.fps,
                                  cached: exp.cachedSegments,
                                  total: exp.totalSegments,
                                },
                                `${exp.fps} fps · ${exp.cachedSegments}/${exp.totalSegments} cached`,
                              )}
                        </span>
                      </div>
                      {exp.byteSize !== undefined && (
                        <span className={styles.tabularMeta}>
                          {formatBytes(exp.byteSize)}
                        </span>
                      )}
                      {exp.error && (
                        <span className={styles.inspectorRowHint}>{exp.error}</span>
                      )}
                    </div>

                    {exp.status === 'ready' && (
                      <UIButton
                        variant="default"
                        size="small"
                        loading={downloadingId === exp.id}
                        onClick={() => void handleDownloadMp4(exp)}
                      >
                        {t('player.downloadMp4', undefined, 'Download MP4')}
                      </UIButton>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
