import * as React from 'react';
import {
  UIButton,
  UIErrorState,
  UIIcon,
  UIModal,
  UISkeleton,
  formatErrorMessage,
  useData,
  usePermissions,
  usePluginI18n,
  useStudioSurface,
} from '@kb-labs/sdk/studio';
import {
  VIDEO_BASE_PATH,
  VIDEO_RBAC_PERMISSIONS,
  type AspectRatio,
  type NormalizedRect,
  type ReelProject,
  type VideoPlayerSurfaceProps,
} from '../../contracts/index.js';
import { ReelInspectorTabs } from '../components/ReelInspectorTabs';
import {
  StagePlayer,
  resolveSettledSceneTimeMs,
  type StageCompareMode,
} from '../components/StagePlayer';
import { TimelineTrackDeck } from '../components/TimelineTrackDeck';
import {
  normalizeReelBundle,
  type ReelDetailBundle,
  type TranslateFn,
} from '../components/video-helpers';
import styles from '../components/VideoStudio.module.css';

const HASH = String.fromCharCode(35);

function parseSurfaceProps(raw: unknown): Partial<VideoPlayerSurfaceProps> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const aspect = obj.aspect;
  return {
    ...(typeof obj.reelId === 'string' && obj.reelId.trim()
      ? { reelId: obj.reelId.trim() }
      : {}),
    ...(typeof obj.revision === 'number' && Number.isFinite(obj.revision)
      ? { revision: obj.revision }
      : {}),
    ...(typeof obj.prevRevision === 'number' && Number.isFinite(obj.prevRevision)
      ? { prevRevision: obj.prevRevision }
      : {}),
    ...(typeof obj.focusSceneId === 'string' && obj.focusSceneId.trim()
      ? { focusSceneId: obj.focusSceneId.trim() }
      : {}),
    ...(typeof obj.focusTimeMs === 'number' && Number.isFinite(obj.focusTimeMs)
      ? { focusTimeMs: obj.focusTimeMs }
      : {}),
    ...(aspect === '16:9' || aspect === '9:16' || aspect === '1:1' ? { aspect } : {}),
  };
}

function resolveCanWriteVideo(
  permissions: readonly string[] | undefined,
  hasPermission: (permission: string) => boolean,
): boolean {
  if (
    Array.isArray(permissions) &&
    (permissions.includes('*') ||
      permissions.includes(`plugin:@kb-labs/video:*`) ||
      permissions.includes(VIDEO_RBAC_PERMISSIONS.WRITE) ||
      permissions.includes(VIDEO_RBAC_PERMISSIONS.MANAGE))
  ) {
    return true;
  }
  try {
    return hasPermission('write') || hasPermission('manage');
  } catch {
    return false;
  }
}

interface ExpandedWorkbenchModalProps {
  t: TranslateFn;
  open: boolean;
  bundle: ReelDetailBundle;
  activeBundle: ReelDetailBundle;
  distinctPrevReel: ReelProject | null;
  requestedPrevRev?: number;
  compareMode: StageCompareMode;
  onCompareModeChange: (mode: StageCompareMode) => void;
  readOnlyBadge?: string;
  activeAspect: AspectRatio;
  activeTimeMs: number;
  focusSceneId?: string;
  canWrite: boolean;
  initialSelection?: NormalizedRect | null;
  onClose: () => void;
  onAspectChange: (aspect: AspectRatio) => void;
  onTimeChange: (timeMs: number) => void;
  onInsertPin: (draftToken: string) => void;
  onExportsChanged: () => void;
}

function ExpandedWorkbenchModal({
  t,
  open,
  bundle,
  activeBundle,
  distinctPrevReel,
  requestedPrevRev,
  compareMode,
  onCompareModeChange,
  readOnlyBadge,
  activeAspect,
  activeTimeMs,
  focusSceneId,
  canWrite,
  initialSelection,
  onClose,
  onAspectChange,
  onTimeChange,
  onInsertPin,
  onExportsChanged,
}: ExpandedWorkbenchModalProps): React.ReactElement {
  return (
    <UIModal
      open={open}
      width={1140}
      centered
      footer={null}
      title={`${activeBundle.reel.title} · ${t(
        'player.revCurrent',
        { rev: activeBundle.reel.revision },
        `Rev ${HASH}${activeBundle.reel.revision}`,
      )}`}
      onCancel={onClose}
    >
      <div className={styles.nleWorkbench}>
        <div className={styles.nleWorkbenchTop}>
          <StagePlayer
            reel={bundle.reel}
            prevReel={distinctPrevReel}
            prevRevisionNumber={requestedPrevRev}
            compareMode={compareMode}
            onCompareModeChange={onCompareModeChange}
            lint={activeBundle.lint}
            variant="theatre"
            showTimeline="none"
            readOnlyBadge={readOnlyBadge}
            aspect={activeAspect}
            timeMs={activeTimeMs}
            focusSceneId={focusSceneId}
            canWrite={canWrite}
            initialSelection={initialSelection}
            onAspectChange={onAspectChange}
            onTimeChange={onTimeChange}
            onInsertPin={(draftToken) => {
              onInsertPin(draftToken);
              onClose();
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
            isHistoricalRevision={compareMode === 'before'}
            onSeek={(nextMs, nextAspect) => {
              onTimeChange(nextMs);
              if (nextAspect) {
                onAspectChange(nextAspect);
              }
            }}
            onExportsChanged={onExportsChanged}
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
            onSeek={onTimeChange}
          />
        </section>
      </div>
    </UIModal>
  );
}

function resolveDistinctPrevReel(
  bundle: ReelDetailBundle | null,
  prevBundle: ReelDetailBundle | null,
): ReelProject | null {
  if (!bundle || !prevBundle || prevBundle.reel.revision === bundle.reel.revision) {
    return null;
  }
  return prevBundle.reel;
}

function resolveInitialFocusTimeMs(
  bundle: ReelDetailBundle,
  focusTimeMs: number | undefined,
  focusSceneId: string | undefined,
): number {
  if (focusSceneId) {
    const hit = bundle.timeline.scenes.find((s) => s.sceneId === focusSceneId);
    if (hit && (focusTimeMs === undefined || Math.abs(focusTimeMs - hit.startMs) <= 20)) {
      return resolveSettledSceneTimeMs(hit);
    }
  }
  if (typeof focusTimeMs === 'number' && Number.isFinite(focusTimeMs)) {
    return Math.max(0, Math.min(focusTimeMs, Math.max(0, bundle.timeline.totalDurationMs - 1)));
  }
  const first = bundle.timeline.scenes[0];
  return first ? Math.min(260, Math.round(first.durationMs * 0.12)) : 0;
}

function resolveSurfaceActiveBundle(
  bundle: ReelDetailBundle,
  prevBundle: ReelDetailBundle | null,
  compareMode: StageCompareMode,
): { distinctPrevReel: ReelProject | null; activeBundle: ReelDetailBundle } {
  const distinctPrevReel = resolveDistinctPrevReel(bundle, prevBundle);
  const activeBundle =
    compareMode === 'before' && prevBundle && distinctPrevReel ? prevBundle : bundle;
  return { distinctPrevReel, activeBundle };
}

export interface VideoPlayerSurfaceComponentProps {
  /** Optional initial 4D pin selection box for deep-linked pin inspection and tests. */
  initialSelection?: NormalizedRect | null;
}

export default function VideoPlayerSurface({
  initialSelection = null,
}: VideoPlayerSurfaceComponentProps = {}): React.ReactElement {
  const { descriptor, bridge } = useStudioSurface();
  const { t } = usePluginI18n('@kb-labs/video');
  const { permissions, hasPermission } = usePermissions();

  const surfaceProps = React.useMemo(
    () => parseSurfaceProps(descriptor.props),
    [descriptor.props],
  );
  const reelId = surfaceProps.reelId ?? '';
  const isInspector = descriptor.placement === 'inspector';
  const canWrite = React.useMemo(
    () => resolveCanWriteVideo(permissions, hasPermission),
    [hasPermission, permissions],
  );

  const reelEndpoint = reelId
    ? `${VIDEO_BASE_PATH}/reels/${encodeURIComponent(reelId)}`
    : '';

  const currentQuery = useData<unknown>(reelEndpoint, {
    params:
      surfaceProps.revision !== undefined ? { revision: surfaceProps.revision } : undefined,
    enabled: Boolean(reelId),
  });
  const { refetch: refetchCurrent } = currentQuery;

  const bundle = React.useMemo(
    () => normalizeReelBundle(currentQuery.data),
    [currentQuery.data],
  );

  const requestedPrevRev =
    surfaceProps.prevRevision ??
    (bundle && bundle.reel.revision > 1 ? bundle.reel.revision - 1 : undefined);

  const prevQuery = useData<unknown>(reelEndpoint, {
    params: requestedPrevRev !== undefined ? { revision: requestedPrevRev } : undefined,
    enabled: Boolean(
      reelId &&
        requestedPrevRev !== undefined &&
        (!bundle || requestedPrevRev !== bundle.reel.revision),
    ),
  });

  const prevBundle = React.useMemo(
    () => normalizeReelBundle(prevQuery.data),
    [prevQuery.data],
  );

  const [activeAspect, setActiveAspect] = React.useState<AspectRatio>(
    () => surfaceProps.aspect ?? '16:9',
  );
  const [activeTimeMs, setActiveTimeMs] = React.useState<number>(
    () => surfaceProps.focusTimeMs ?? 0,
  );
  const [compareMode, setCompareMode] = React.useState<StageCompareMode>('current');
  const [expandedOpen, setExpandedOpen] = React.useState(false);
  const lastAppliedFocusSigRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (surfaceProps.aspect) {
      setActiveAspect(surfaceProps.aspect);
    } else if (bundle?.reel.defaultAspect) {
      setActiveAspect(bundle.reel.defaultAspect);
    }
  }, [bundle?.reel.defaultAspect, surfaceProps.aspect]);

  // Apply initial focus time ONCE per distinct surface target so background polling never yanks playhead
  const focusSig = `${reelId}:${surfaceProps.revision ?? 'head'}:${surfaceProps.focusSceneId ?? ''}:${surfaceProps.focusTimeMs ?? ''}`;
  React.useEffect(() => {
    if (!bundle || bundle.reel.id !== reelId) {
      return;
    }
    if (lastAppliedFocusSigRef.current === focusSig) {
      return;
    }
    lastAppliedFocusSigRef.current = focusSig;
    setCompareMode('current');
    setActiveTimeMs(
      resolveInitialFocusTimeMs(bundle, surfaceProps.focusTimeMs, surfaceProps.focusSceneId),
    );
  }, [bundle, focusSig, reelId, surfaceProps.focusSceneId, surfaceProps.focusTimeMs]);

  const hasRunningExport = Boolean(
    bundle?.exports.some((e) => e.status === 'queued' || e.status === 'running'),
  );
  React.useEffect(() => {
    if (!hasRunningExport) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      void refetchCurrent();
    }, 1100);
    return () => window.clearInterval(timer);
  }, [hasRunningExport, refetchCurrent]);

  const wrapperClass = isInspector ? styles.surfaceWrap : styles.surfaceWrapInline;

  if (!reelId || (currentQuery.isError && !currentQuery.isLoading)) {
    return (
      <UIErrorState
        layout="panel"
        title={t('error.loadTitle', undefined, 'Could not load video workspace')}
        description={formatErrorMessage(
          currentQuery.error,
          t(
            'error.loadDescription',
            undefined,
            'Check project permissions or workspace runtime connectivity and retry.',
          ),
        )}
        showRetry={Boolean(reelId)}
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => void refetchCurrent()}
      />
    );
  }

  if (!bundle) {
    return (
      <div className={wrapperClass}>
        <UISkeleton active lines={4} />
      </div>
    );
  }

  const { distinctPrevReel, activeBundle } = resolveSurfaceActiveBundle(
    bundle,
    prevBundle,
    compareMode,
  );

  const readOnlyBadge = !canWrite
    ? t('player.readOnlyNotice', undefined, 'Read-only access')
    : undefined;

  const handleOpenInspector = () => {
    bridge.openInspector?.({
      ...descriptor,
      placement: 'inspector',
      props: {
        ...(descriptor.props ?? {}),
        reelId: bundle.reel.id,
        revision: bundle.reel.revision,
        aspect: activeAspect,
        focusTimeMs: Math.round(activeTimeMs),
      },
    });
  };

  const inlineHeaderActions = !isInspector ? (
    <>
      <UIButton
        variant="default"
        size="small"
        icon={<UIIcon name="maximize-2" />}
        onClick={() => setExpandedOpen(true)}
      >
        {t('player.expand', undefined, 'Studio view')}
      </UIButton>
      {bridge.openInspector && (
        <UIButton
          variant="default"
          size="small"
          icon={<UIIcon name="panel-right-open" />}
          onClick={handleOpenInspector}
        >
          {t('player.openInspector', undefined, 'Open in Inspector')}
        </UIButton>
      )}
    </>
  ) : undefined;

  return (
    <div className={wrapperClass} data-placement={descriptor.placement}>
      <StagePlayer
        reel={bundle.reel}
        prevReel={distinctPrevReel}
        prevRevisionNumber={requestedPrevRev}
        compareMode={compareMode}
        onCompareModeChange={setCompareMode}
        lint={activeBundle.lint}
        variant={isInspector ? 'inspector' : 'inline'}
        showTimeline="compact"
        topBarTitle={isInspector ? undefined : activeBundle.reel.title}
        readOnlyBadge={readOnlyBadge}
        headerExtra={inlineHeaderActions}
        aspect={activeAspect}
        timeMs={activeTimeMs}
        focusSceneId={surfaceProps.focusSceneId}
        canWrite={canWrite}
        initialSelection={initialSelection}
        onAspectChange={setActiveAspect}
        onTimeChange={setActiveTimeMs}
        onInsertPin={(draftToken) => {
          bridge.insertDraft?.(draftToken);
        }}
      />

      {!isInspector && expandedOpen && (
        <ExpandedWorkbenchModal
          t={t}
          open={expandedOpen}
          bundle={bundle}
          activeBundle={activeBundle}
          distinctPrevReel={distinctPrevReel}
          requestedPrevRev={requestedPrevRev}
          compareMode={compareMode}
          onCompareModeChange={setCompareMode}
          readOnlyBadge={readOnlyBadge}
          activeAspect={activeAspect}
          activeTimeMs={activeTimeMs}
          focusSceneId={surfaceProps.focusSceneId}
          canWrite={canWrite}
          initialSelection={initialSelection}
          onClose={() => setExpandedOpen(false)}
          onAspectChange={setActiveAspect}
          onTimeChange={setActiveTimeMs}
          onInsertPin={(draftToken) => bridge.insertDraft?.(draftToken)}
          onExportsChanged={() => void refetchCurrent()}
        />
      )}

      {isInspector && (
        <ReelInspectorTabs
          reel={activeBundle.reel}
          timeline={activeBundle.timeline}
          lint={activeBundle.lint}
          exports={bundle.exports}
          srt={activeBundle.srt}
          activeTimeMs={activeTimeMs}
          canWrite={canWrite}
          isHistoricalRevision={compareMode === 'before'}
          onSeek={(nextMs, nextAspect) => {
            setActiveTimeMs(nextMs);
            if (nextAspect) {
              setActiveAspect(nextAspect);
            }
          }}
          onExportsChanged={() => void refetchCurrent()}
        />
      )}
    </div>
  );
}
