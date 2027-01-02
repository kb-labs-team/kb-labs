import * as React from 'react';
import {
  ASPECT_DIMENSIONS,
  clamp,
  computeTimeline,
  findSceneAtTime,
  formatTimecode,
  hitTestStageAtTime,
  type AspectRatio,
  type ComputedTimeline,
  type FrameLintReport,
  type HitLayer,
  type NormalizedRect,
  type Pin4D,
  type ReelProject,
} from '../../contracts/index.js';
import {
  UIButton,
  UIIcon,
  UIMessage,
  UISegmented,
  useContainerSize,
  usePluginI18n,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import {
  StageAudioPulse,
  renderStageFrame,
} from '../canvas/render-stage';
import { sharedStageImageCache } from '../canvas/stage-primitives';
import { TimelineTrackDeck } from './TimelineTrackDeck';
import { createOrFallbackPin, type TranslateFn } from './video-helpers';
import styles from './VideoStudio.module.css';

const HASH = String.fromCharCode(35);
type ComputedSceneWindow = ComputedTimeline['scenes'][number];

export type StageCompareMode = 'current' | 'before';
export type StageMonitorVariant = 'inline' | 'inspector' | 'theatre';
export type StageTimelineMode = 'compact' | 'full' | 'none';

export interface StagePlayerProps {
  reel: ReelProject;
  prevReel?: ReelProject | null;
  prevRevisionNumber?: number;
  lint?: FrameLintReport;
  variant?: StageMonitorVariant;
  showTimeline?: StageTimelineMode;
  topBarTitle?: string;
  readOnlyBadge?: string;
  aspect?: AspectRatio;
  initialAspect?: AspectRatio;
  timeMs?: number;
  initialTimeMs?: number;
  focusSceneId?: string;
  canWrite?: boolean;
  initialSelection?: NormalizedRect | null;
  compareMode?: StageCompareMode;
  defaultCompareMode?: StageCompareMode;
  headerExtra?: React.ReactNode;
  onAspectChange?: (aspect: AspectRatio) => void;
  onTimeChange?: (timeMs: number) => void;
  onCompareModeChange?: (mode: StageCompareMode) => void;
  onInsertPin?: (draftToken: string, pin: Pin4D) => void;
}

export function resolveSettledSceneTimeMs(scene: ComputedSceneWindow): number {
  return scene.startMs + Math.min(480, Math.round(scene.durationMs * 0.22));
}

function resolveInitialTimeMs(
  reel: ReelProject,
  explicitTimeMs?: number,
  focusSceneId?: string,
): number {
  const timeline = computeTimeline(reel);
  if (focusSceneId) {
    const match = timeline.scenes.find((s) => s.sceneId === focusSceneId);
    if (
      match &&
      (explicitTimeMs === undefined ||
        !Number.isFinite(explicitTimeMs) ||
        Math.abs(explicitTimeMs - match.startMs) <= 20)
    ) {
      return resolveSettledSceneTimeMs(match);
    }
  }
  if (typeof explicitTimeMs === 'number' && Number.isFinite(explicitTimeMs)) {
    return clamp(explicitTimeMs, 0, Math.max(0, timeline.totalDurationMs - 1));
  }
  const first = timeline.scenes[0];
  return first ? Math.min(260, Math.round(first.durationMs * 0.12)) : 0;
}

interface StageMonitorHeaderProps {
  t: TranslateFn;
  reel: ReelProject;
  topBarTitle?: string;
  readOnlyBadge?: string;
  pinNoticeOrHint: string;
  hasPrevComparison: boolean;
  compareMode: StageCompareMode;
  resolvedPrevRev: number;
  headerExtra?: React.ReactNode;
  onCompareSwitch: (val: string | number) => void;
}

function StageMonitorHeader({
  t,
  reel,
  topBarTitle,
  readOnlyBadge,
  pinNoticeOrHint,
  hasPrevComparison,
  compareMode,
  resolvedPrevRev,
  headerExtra,
  onCompareSwitch,
}: StageMonitorHeaderProps): React.ReactElement {
  const currentRevLabel = t(
    'player.revCurrent',
    { rev: reel.revision },
    `Rev ${HASH}${reel.revision}`,
  );

  return (
    <div className={styles.stageTopBar}>
      <div className={styles.stageTopLead}>
        {topBarTitle ? (
          <>
            <span className={styles.monitorLiveDot} aria-hidden="true" />
            <span className={styles.monitorTitle} title={topBarTitle}>
              {topBarTitle}
            </span>
            {!hasPrevComparison && (
              <span className={styles.monitorRevPill}>{currentRevLabel}</span>
            )}
          </>
        ) : (
          <span className={styles.stageHintPill}>
            <UIIcon name="pin" />
            <span>{pinNoticeOrHint}</span>
          </span>
        )}
        {readOnlyBadge && (
          <span className={styles.monitorReadOnlyPill}>{readOnlyBadge}</span>
        )}
      </div>

      <div className={styles.stageTopGroup}>
        {hasPrevComparison && (
          <UISegmented
            size="small"
            value={compareMode}
            options={[
              { label: currentRevLabel, value: 'current' },
              {
                label: t(
                  'player.revBefore',
                  { rev: resolvedPrevRev },
                  `Before (${HASH}${resolvedPrevRev})`,
                ),
                value: 'before',
              },
            ]}
            onChange={onCompareSwitch}
          />
        )}
        {headerExtra}
      </div>
    </div>
  );
}

interface PinReticleOverlayProps {
  selectionRect: NormalizedRect;
  topHitId: string;
}

function PinReticleOverlay({
  selectionRect,
  topHitId,
}: PinReticleOverlayProps): React.ReactElement {
  return (
    <div
      className={styles.pinMarquee}
      data-testid="video-pin-marquee"
      style={{
        left: `${Math.round(selectionRect.x * 1000) / 10}%`,
        top: `${Math.round(selectionRect.y * 1000) / 10}%`,
        width: `${Math.round(selectionRect.w * 1000) / 10}%`,
        height: `${Math.round(selectionRect.h * 1000) / 10}%`,
      }}
    >
      <span className={styles.pinCornerTL} aria-hidden="true" />
      <span className={styles.pinCornerTR} aria-hidden="true" />
      <span className={styles.pinCornerBL} aria-hidden="true" />
      <span className={styles.pinCornerBR} aria-hidden="true" />
      <span className={styles.pinFloatingTag}>{topHitId}</span>
    </div>
  );
}

interface StageTransportDeckProps {
  t: TranslateFn;
  variant: StageMonitorVariant;
  isPlaying: boolean;
  isMuted: boolean;
  bgmEnabled: boolean;
  activeTimeMs: number;
  fps: number;
  timeline: ComputedTimeline;
  activeScene: ComputedSceneWindow;
  activeAspect: AspectRatio;
  aspectOptions: Array<{ label: string; value: AspectRatio }>;
  onTogglePlay: () => void;
  onStepScene: (delta: -1 | 1) => void;
  onToggleAudio: () => void;
  onAspectChange: (aspect: AspectRatio) => void;
}

function StageTransportDeck({
  t,
  variant,
  isPlaying,
  isMuted,
  bgmEnabled,
  activeTimeMs,
  fps,
  timeline,
  activeScene,
  activeAspect,
  aspectOptions,
  onTogglePlay,
  onStepScene,
  onToggleAudio,
  onAspectChange,
}: StageTransportDeckProps): React.ReactElement {
  const currentFrame = Math.floor((activeTimeMs / 1000) * fps);
  const sceneNum = String(activeScene.index + 1).padStart(2, '0');
  const isCompact = variant !== 'theatre';

  return (
    <div className={styles.stageTransportBar}>
      <div className={styles.transportLeftGroup}>
        <div className={styles.transportButtonsCluster}>
          <UIButton
            variant="text"
            size="small"
            icon={<UIIcon name="chevron-left" />}
            aria-label={t('player.prevScene', undefined, 'Previous scene')}
            disabled={activeScene.index <= 0}
            onClick={() => onStepScene(-1)}
          />
          <UIButton
            variant="default"
            size="small"
            icon={<UIIcon name={isPlaying ? 'pause' : 'play'} />}
            onClick={onTogglePlay}
          >
            {isPlaying
              ? t('player.pause', undefined, 'Pause')
              : t('player.play', undefined, 'Play')}
          </UIButton>
          <UIButton
            variant="text"
            size="small"
            icon={<UIIcon name="chevron-right" />}
            aria-label={t('player.nextScene', undefined, 'Next scene')}
            disabled={activeScene.index >= timeline.scenes.length - 1}
            onClick={() => onStepScene(1)}
          />
        </div>

        <div className={styles.transportTimeCluster}>
          <span className={styles.timecodePrimary}>{formatTimecode(activeTimeMs)}</span>
          <span className={styles.timecodeDivider}>/</span>
          <span className={styles.timecodeReadout}>
            {formatTimecode(timeline.totalDurationMs)}
          </span>
          {!isCompact && (
            <span className={styles.frameCounterChip}>
              {`F${String(currentFrame).padStart(3, '0')}`}
            </span>
          )}
        </div>
      </div>

      <div className={styles.transportRightGroup}>
        {variant !== 'inspector' && (
          <span
            className={styles.activeSceneChip}
            title={`${sceneNum} · ${activeScene.scene.title}`}
          >
            <span className={styles.activeSceneIndex}>{sceneNum}</span>
            <span className={styles.activeSceneTitle}>{activeScene.scene.title}</span>
          </span>
        )}

        {bgmEnabled && (
          <UIButton
            variant="text"
            size="small"
            icon={<UIIcon name="audio-lines" />}
            aria-pressed={!isMuted}
            title={
              isMuted
                ? t('player.bgmOff', undefined, 'Music off')
                : t('player.bgmOn', undefined, 'Music on')
            }
            aria-label={
              isMuted
                ? t('player.bgmOff', undefined, 'Music off')
                : t('player.bgmOn', undefined, 'Music on')
            }
            onClick={onToggleAudio}
          />
        )}

        <UISegmented
          size="small"
          value={activeAspect}
          options={aspectOptions}
          onChange={(val) => onAspectChange(String(val) as AspectRatio)}
        />
      </div>
    </div>
  );
}

export function StagePlayer({
  reel,
  prevReel = null,
  prevRevisionNumber,
  lint,
  variant = 'theatre',
  showTimeline = 'compact',
  topBarTitle,
  readOnlyBadge,
  aspect: controlledAspect,
  initialAspect,
  timeMs: controlledTimeMs,
  initialTimeMs,
  focusSceneId,
  canWrite = false,
  initialSelection = null,
  compareMode: controlledCompareMode,
  defaultCompareMode = 'current',
  headerExtra,
  onAspectChange,
  onTimeChange,
  onCompareModeChange,
  onInsertPin,
}: StagePlayerProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const projectScope = useProjectScope();
  const { ref: containerRef, width: measuredWidth } = useContainerSize();

  const [internalAspect, setInternalAspect] = React.useState<AspectRatio>(
    () => controlledAspect ?? initialAspect ?? reel.defaultAspect,
  );
  const activeAspect = controlledAspect ?? internalAspect;

  const [internalCompareMode, setInternalCompareMode] = React.useState<StageCompareMode>(
    controlledCompareMode ?? defaultCompareMode,
  );
  const hasPrevComparison =
    Boolean(prevReel) ||
    (typeof prevRevisionNumber === 'number' &&
      prevRevisionNumber > 0 &&
      prevRevisionNumber < reel.revision);
  const compareMode: StageCompareMode = hasPrevComparison
    ? (controlledCompareMode ?? internalCompareMode)
    : 'current';
  const resolvedPrevRev =
    prevReel?.revision ?? prevRevisionNumber ?? Math.max(1, reel.revision - 1);
  const activeProject = compareMode === 'before' && prevReel ? prevReel : reel;

  React.useEffect(() => {
    if (controlledCompareMode === undefined) {
      setInternalCompareMode('current');
    }
  }, [controlledCompareMode, reel.id, reel.revision]);

  const timeline = React.useMemo(() => computeTimeline(activeProject), [activeProject]);
  const maxTimeMs = Math.max(0, timeline.totalDurationMs - 1);

  const [internalTimeMs, setInternalTimeMs] = React.useState<number>(() =>
    resolveInitialTimeMs(reel, controlledTimeMs ?? initialTimeMs, focusSceneId),
  );
  const activeTimeMs = clamp(
    controlledTimeMs !== undefined ? controlledTimeMs : internalTimeMs,
    0,
    maxTimeMs,
  );

  const [isPlaying, setIsPlaying] = React.useState(false);
  const [isMuted, setIsMuted] = React.useState(true);
  const [assetGeneration, setAssetGeneration] = React.useState(0);
  const [selectionRect, setSelectionRect] = React.useState<NormalizedRect | null>(
    initialSelection,
  );
  const [isPinning, setIsPinning] = React.useState(false);
  const [pinSavedNotice, setPinSavedNotice] = React.useState<string | null>(null);

  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const stageBoxRef = React.useRef<HTMLDivElement | null>(null);
  const audioPulseRef = React.useRef<StageAudioPulse | null>(null);
  const dragOriginRef = React.useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const timeRef = React.useRef<number>(activeTimeMs);
  const playheadFloatRef = React.useRef<number>(activeTimeMs);
  timeRef.current = activeTimeMs;

  React.useEffect(() => {
    if (controlledTimeMs === undefined && focusSceneId) {
      const next = resolveInitialTimeMs(activeProject, undefined, focusSceneId);
      setInternalTimeMs(next);
      onTimeChange?.(next);
    }
  }, [activeProject, controlledTimeMs, focusSceneId, onTimeChange]);

  React.useEffect(() => {
    return () => {
      audioPulseRef.current?.dispose();
      audioPulseRef.current = null;
    };
  }, []);

  const commitTime = React.useCallback(
    (nextRaw: number) => {
      const clamped = clamp(Math.round(nextRaw), 0, maxTimeMs);
      timeRef.current = clamped;
      playheadFloatRef.current = clamped;
      if (controlledTimeMs === undefined) {
        setInternalTimeMs(clamped);
      }
      onTimeChange?.(clamped);
    },
    [controlledTimeMs, maxTimeMs, onTimeChange],
  );

  const commitAspect = React.useCallback(
    (nextAspect: AspectRatio) => {
      if (controlledAspect === undefined) {
        setInternalAspect(nextAspect);
      }
      onAspectChange?.(nextAspect);
    },
    [controlledAspect, onAspectChange],
  );

  const handleCompareSwitch = React.useCallback(
    (nextVal: string | number) => {
      const mode: StageCompareMode = nextVal === 'before' ? 'before' : 'current';
      if (controlledCompareMode === undefined) {
        setInternalCompareMode(mode);
      }
      onCompareModeChange?.(mode);
      const targetProj = mode === 'before' && prevReel ? prevReel : reel;
      const targetTimeline = computeTimeline(targetProj);
      const preserved = clamp(
        timeRef.current,
        0,
        Math.max(0, targetTimeline.totalDurationMs - 1),
      );
      playheadFloatRef.current = preserved;
      if (controlledTimeMs === undefined) {
        setInternalTimeMs(preserved);
      }
      onTimeChange?.(preserved);
    },
    [controlledCompareMode, controlledTimeMs, onCompareModeChange, onTimeChange, prevReel, reel],
  );

  const handleToggleAudio = React.useCallback(() => {
    if (!audioPulseRef.current) {
      audioPulseRef.current = new StageAudioPulse();
    }
    const nextMuted = !isMuted;
    audioPulseRef.current.setMuted(nextMuted);
    setIsMuted(nextMuted);
  }, [isMuted]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }

    let active = true;
    const dpr = typeof window !== 'undefined' ? clamp(window.devicePixelRatio || 1, 1, 2) : 1;
    const refDims = ASPECT_DIMENSIONS[activeAspect];
    const cssWidth = Math.max(260, measuredWidth > 0 ? measuredWidth : 540);
    const rawW =
      activeAspect === '9:16'
        ? Math.min(280, cssWidth)
        : activeAspect === '1:1'
          ? Math.min(380, cssWidth)
          : cssWidth;
    const effectiveW = Math.max(320 / dpr, rawW);
    const pixelWidth = Math.round(effectiveW * dpr);
    const pixelHeight = Math.round((pixelWidth * refDims.height) / refDims.width);

    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }

    renderStageFrame(ctx, activeProject, activeTimeMs, {
      aspect: activeAspect,
      pixelWidth,
      pixelHeight,
      imageCache: sharedStageImageCache,
      onAssetLoaded: () => {
        if (active) {
          setAssetGeneration((g) => g + 1);
        }
      },
    });
    return () => {
      active = false;
    };
  }, [activeAspect, activeProject, activeTimeMs, assetGeneration, measuredWidth]);

  React.useEffect(() => {
    if (!isPlaying || timeline.totalDurationMs <= 0) {
      audioPulseRef.current?.tick(timeRef.current, activeProject.audio, false);
      return;
    }
    playheadFloatRef.current = timeRef.current;
    let rafId = 0;
    let lastTs: number | null = null;

    const step = (now: number) => {
      if (lastTs !== null) {
        const deltaMs = clamp(now - lastTs, 0, 100);
        const total = Math.max(1, timeline.totalDurationMs);
        const nextFloat = (playheadFloatRef.current + deltaMs) % total;
        playheadFloatRef.current = nextFloat;
        const nextMs = Math.round(nextFloat);
        timeRef.current = nextMs;
        if (controlledTimeMs === undefined) {
          setInternalTimeMs(nextMs);
        }
        onTimeChange?.(nextMs);
        audioPulseRef.current?.tick(nextFloat, activeProject.audio, true);
      }
      lastTs = now;
      rafId = window.requestAnimationFrame(step);
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [activeProject.audio, controlledTimeMs, isPlaying, onTimeChange, timeline.totalDurationMs]);

  const activeScene = React.useMemo(
    () => findSceneAtTime(timeline, activeTimeMs),
    [activeTimeMs, timeline],
  );

  const hitLayers: HitLayer[] = React.useMemo(() => {
    if (!selectionRect) {
      return [];
    }
    return hitTestStageAtTime(activeProject, activeTimeMs, activeAspect, selectionRect);
  }, [activeAspect, activeProject, activeTimeMs, selectionRect]);

  const resolveNormalizedPoint = (clientX: number, clientY: number) => {
    const box = stageBoxRef.current;
    if (!box) {
      return { x: 0.5, y: 0.5 };
    }
    const bounds = box.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return { x: 0.5, y: 0.5 };
    }
    return {
      x: clamp((clientX - bounds.left) / bounds.width, 0, 1),
      y: clamp((clientY - bounds.top) / bounds.height, 0, 1),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canWrite) {
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') {
      return;
    }
    setIsPlaying(false);
    setPinSavedNotice(null);
    const pt = resolveNormalizedPoint(e.clientX, e.clientY);
    dragOriginRef.current = { x: pt.x, y: pt.y, pointerId: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic test events may not implement pointer capture
    }
    setSelectionRect({
      x: clamp(pt.x, 0, 0.98),
      y: clamp(pt.y, 0, 0.98),
      w: 0.02,
      h: 0.02,
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) {
      return;
    }
    const pt = resolveNormalizedPoint(e.clientX, e.clientY);
    const x1 = Math.min(origin.x, pt.x);
    const y1 = Math.min(origin.y, pt.y);
    const w = clamp(Math.abs(pt.x - origin.x), 0.02, 1 - x1);
    const h = clamp(Math.abs(pt.y - origin.y), 0.02, 1 - y1);
    setSelectionRect({ x: x1, y: y1, w, h });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== e.pointerId) {
      return;
    }
    dragOriginRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer capture release
    }
    const pt = resolveNormalizedPoint(e.clientX, e.clientY);
    const dx = Math.abs(pt.x - origin.x);
    const dy = Math.abs(pt.y - origin.y);
    if (dx < 0.025 && dy < 0.025) {
      const tapSize = 0.16;
      const x = clamp(pt.x - tapSize / 2, 0, 1 - tapSize);
      const y = clamp(pt.y - tapSize / 2, 0, 1 - tapSize);
      setSelectionRect({ x, y, w: tapSize, h: tapSize });
      return;
    }
    const x1 = Math.min(origin.x, pt.x);
    const y1 = Math.min(origin.y, pt.y);
    setSelectionRect({
      x: x1,
      y: y1,
      w: clamp(dx, 0.02, 1 - x1),
      h: clamp(dy, 0.02, 1 - y1),
    });
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragOriginRef.current?.pointerId === e.pointerId) {
      dragOriginRef.current = null;
    }
  };

  const handlePinToChat = async () => {
    if (!selectionRect || isPinning || !canWrite) {
      return;
    }
    setIsPinning(true);
    try {
      const resolvedPin = await createOrFallbackPin({
        reelId: reel.id,
        activeProject,
        timeMs: activeTimeMs,
        aspect: activeAspect,
        rect: selectionRect,
        canWrite,
        projectId: projectScope,
      });
      onInsertPin?.(resolvedPin.draftToken, resolvedPin);
      const msg = t('player.pinInserted', undefined, 'Frame pin added to chat draft');
      setPinSavedNotice(msg);
      if (typeof document !== 'undefined') {
        void UIMessage.success(msg);
      }
    } catch (err) {
      const errMsg =
        err instanceof Error && err.message
          ? err.message
          : t('player.pinError', undefined, 'Could not save frame pin');
      setPinSavedNotice(errMsg);
      if (typeof document !== 'undefined') {
        void UIMessage.error(errMsg);
      }
    } finally {
      setIsPinning(false);
    }
  };

  const handleStepScene = React.useCallback(
    (delta: -1 | 1) => {
      setIsPlaying(false);
      const targetIdx = clamp(activeScene.index + delta, 0, timeline.scenes.length - 1);
      const targetScene = timeline.scenes[targetIdx];
      if (targetScene) {
        commitTime(resolveSettledSceneTimeMs(targetScene));
      }
    },
    [activeScene.index, commitTime, timeline.scenes],
  );

  const handleStageKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) {
      return;
    }
    const target = e.target as HTMLElement | null;
    const isChildControl =
      target !== null &&
      target !== e.currentTarget &&
      Boolean(
        target.closest(
          'button, a, input, textarea, select, [role="button"], [role="radio"], [role="tab"], [role="slider"], [contenteditable="true"]',
        ),
      );
    if (e.code === 'Escape' && selectionRect) {
      e.preventDefault();
      setSelectionRect(null);
      setPinSavedNotice(null);
      return;
    }
    if ((e.code === 'Space' || e.key === ' ') && !isChildControl) {
      e.preventDefault();
      setIsPlaying((prev) => !prev);
      return;
    }
    if (isChildControl) {
      return;
    }
    const frameStepMs = Math.max(16, Math.round(1000 / activeProject.fps));
    if (e.code === 'Comma') {
      e.preventDefault();
      setIsPlaying(false);
      commitTime(activeTimeMs - frameStepMs);
      return;
    }
    if (e.code === 'Period') {
      e.preventDefault();
      setIsPlaying(false);
      commitTime(activeTimeMs + frameStepMs);
      return;
    }
    if (e.code === 'BracketLeft') {
      e.preventDefault();
      handleStepScene(-1);
      return;
    }
    if (e.code === 'BracketRight') {
      e.preventDefault();
      handleStepScene(1);
    }
  };

  const aspectOptions = React.useMemo(() => {
    const base: Array<{ label: string; value: AspectRatio }> = [
      { label: '16:9', value: '16:9' },
      { label: '9:16', value: '9:16' },
    ];
    if (reel.targets.includes('1:1') || activeAspect === '1:1') {
      base.push({ label: '1:1', value: '1:1' });
    }
    return base;
  }, [activeAspect, reel.targets]);

  const viewportClass = [
    styles.stageViewportOuter,
    variant === 'inline' && styles.stageViewportInline,
    variant === 'inspector' && styles.stageViewportInspector,
    variant === 'theatre' && styles.stageViewportTheatre,
  ]
    .filter(Boolean)
    .join(' ');

  const frameBoxClass = [
    styles.stageFrameBox,
    variant === 'inline' && styles.stageFrameBoxInline,
    variant === 'inspector' && styles.stageFrameBoxInspector,
    activeAspect === '9:16' && styles.stageFramePortrait,
    activeAspect === '1:1' && styles.stageFrameSquare,
  ]
    .filter(Boolean)
    .join(' ');

  const topHitId = hitLayers[0]?.id ?? `${activeScene.sceneId}:stage`;

  return (
    <div
      ref={containerRef}
      className={styles.stagePlayerCard}
      data-variant={variant}
      tabIndex={0}
      role="region"
      aria-label={reel.title}
      onKeyDown={handleStageKeyDown}
    >
      <StageMonitorHeader
        t={t}
        reel={reel}
        topBarTitle={topBarTitle}
        readOnlyBadge={readOnlyBadge}
        pinNoticeOrHint={
          pinSavedNotice ??
          (canWrite
            ? t('player.pinHint', undefined, 'Drag frame to pin')
            : t('player.readOnlyNotice', undefined, 'Read-only access'))
        }
        hasPrevComparison={hasPrevComparison}
        compareMode={compareMode}
        resolvedPrevRev={resolvedPrevRev}
        headerExtra={headerExtra}
        onCompareSwitch={handleCompareSwitch}
      />

      <div className={viewportClass}>
        <div
          ref={stageBoxRef}
          className={frameBoxClass}
          data-testid="video-stage-frame"
          data-aspect={activeAspect}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
        >
          <canvas ref={canvasRef} className={styles.stageCanvas} />
          {selectionRect && canWrite && (
            <PinReticleOverlay selectionRect={selectionRect} topHitId={topHitId} />
          )}
        </div>
      </div>

      {selectionRect && canWrite && (
        <div className={styles.pinSelectionBar} data-testid="video-pin-bar">
          <div className={styles.pinHitSummary}>
            <UIIcon name="pin" />
            <span className={styles.pinLayerBadge}>{topHitId}</span>
            <span className={styles.timecodeReadout}>
              {`${formatTimecode(activeTimeMs)} · [${Math.round(selectionRect.x * 100)}%,${Math.round(selectionRect.y * 100)}%]`}
            </span>
          </div>
          <div className={styles.stageTopGroup}>
            <UIButton
              variant="default"
              size="small"
              onClick={() => {
                setSelectionRect(null);
                setPinSavedNotice(null);
              }}
            >
              {t('common.clear', undefined, 'Clear')}
            </UIButton>
            <UIButton
              variant="primary"
              size="small"
              icon={<UIIcon name="pin" />}
              loading={isPinning}
              onClick={() => void handlePinToChat()}
            >
              {t('player.pinToChat', undefined, 'Pin to chat')}
            </UIButton>
          </div>
        </div>
      )}

      <StageTransportDeck
        t={t}
        variant={variant}
        isPlaying={isPlaying}
        isMuted={isMuted}
        bgmEnabled={activeProject.audio.bgm.enabled}
        activeTimeMs={activeTimeMs}
        fps={activeProject.fps}
        timeline={timeline}
        activeScene={activeScene}
        activeAspect={activeAspect}
        aspectOptions={aspectOptions}
        onTogglePlay={() => setIsPlaying((prev) => !prev)}
        onStepScene={handleStepScene}
        onToggleAudio={handleToggleAudio}
        onAspectChange={commitAspect}
      />

      {showTimeline !== 'none' && (
        <TimelineTrackDeck
          reel={activeProject}
          timeline={timeline}
          lint={lint}
          activeTimeMs={activeTimeMs}
          aspect={activeAspect}
          variant={showTimeline}
          onSeek={(nextMs) => {
            setIsPlaying(false);
            commitTime(nextMs);
          }}
        />
      )}
    </div>
  );
}
