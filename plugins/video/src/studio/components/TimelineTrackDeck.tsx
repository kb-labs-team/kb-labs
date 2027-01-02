import * as React from 'react';
import { UIIcon, usePluginI18n } from '@kb-labs/sdk/studio';
import {
  ASPECT_DIMENSIONS,
  clamp,
  findSceneAtTime,
  formatTimecode,
  type AspectRatio,
  type ComputedTimeline,
  type FrameLintReport,
  type ReelProject,
} from '../../contracts/index.js';
import { renderStageFrame } from '../canvas/render-stage';
import { sharedStageImageCache } from '../canvas/stage-primitives';
import styles from './VideoStudio.module.css';

export interface SceneThumbCanvasProps {
  reel: ReelProject;
  timeMs: number;
  aspect?: AspectRatio;
  thumbWidth?: number;
  className?: string;
}

export function SceneThumbCanvas({
  reel,
  timeMs,
  aspect,
  thumbWidth = 112,
  className,
}: SceneThumbCanvasProps): React.ReactElement {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const [assetTick, setAssetTick] = React.useState(0);
  const resolvedAspect = aspect ?? reel.defaultAspect;

  React.useEffect(() => {
    let active = true;
    const canvas = canvasRef.current;
    if (!canvas) {
      return undefined;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return undefined;
    }
    const dpr = typeof window !== 'undefined' ? clamp(window.devicePixelRatio || 1, 1, 2) : 1;
    const dims = ASPECT_DIMENSIONS[resolvedAspect];
    const targetW = Math.max(56, thumbWidth);
    const targetH = Math.round((targetW * dims.height) / dims.width);
    const pw = Math.round(targetW * dpr);
    const ph = Math.round(targetH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    renderStageFrame(ctx, reel, timeMs, {
      aspect: resolvedAspect,
      pixelWidth: pw,
      pixelHeight: ph,
      imageCache: sharedStageImageCache,
      onAssetLoaded: () => {
        if (active) {
          setAssetTick((v) => v + 1);
        }
      },
    });
    return () => {
      active = false;
    };
  }, [assetTick, reel, resolvedAspect, thumbWidth, timeMs]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={className ?? styles.thumbCanvas}
    />
  );
}

export interface TimelineTrackDeckProps {
  reel: ReelProject;
  timeline: ComputedTimeline;
  lint?: FrameLintReport;
  activeTimeMs: number;
  aspect: AspectRatio;
  variant?: 'compact' | 'full';
  onSeek: (timeMs: number) => void;
}

interface RulerTick {
  ms: number;
  pct: number;
  major: boolean;
  label?: string;
}

function buildRulerTicks(totalMs: number): RulerTick[] {
  const safeTotal = Math.max(1000, totalMs);
  const majorStep = safeTotal <= 12_000 ? 2000 : safeTotal <= 35_000 ? 5000 : 10_000;
  const minorStep = majorStep / 5;
  const ticks: RulerTick[] = [];

  for (let ms = 0; ms <= safeTotal; ms += minorStep) {
    const rounded = Math.round(ms);
    const isMajor = rounded % majorStep === 0;
    const totalSec = Math.floor(rounded / 1000);
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    ticks.push({
      ms: rounded,
      pct: Math.round((rounded / safeTotal) * 10_000) / 100,
      major: isMajor,
      ...(isMajor ? { label: `${mm}:${ss}` } : {}),
    });
  }
  return ticks;
}

interface WaveformSample {
  id: string;
  heightPct: number;
  positionPct: number;
}

function buildWaveformSamples(
  reel: ReelProject,
  timeline: ComputedTimeline,
  barCount: number,
): WaveformSample[] {
  const safeTotal = Math.max(1, timeline.totalDurationMs);
  const bpm = clamp(reel.audio.bgm.bpm, 60, 180);
  const beatPeriodMs = 60_000 / bpm;
  const duckRatio = clamp(1 + reel.audio.bgm.autoDuckingDb / 36, 0.42, 0.95);
  const samples: WaveformSample[] = [];

  for (let i = 0; i < barCount; i += 1) {
    const positionPct = ((i + 0.5) / barCount) * 100;
    if (!reel.audio.bgm.enabled) {
      samples.push({ id: `wf-${i}`, heightPct: 14, positionPct });
      continue;
    }
    const sampleMs = (positionPct / 100) * safeTotal;
    const phase = (sampleMs / beatPeriodMs) * Math.PI * 2;
    const pulse =
      0.52 + 0.34 * Math.abs(Math.sin(phase * 0.5)) + 0.14 * Math.abs(Math.cos(phase * 1.3));
    const sc = findSceneAtTime(timeline, sampleMs);
    const hasSpeech = Boolean(sc.captionText && sc.captionText.trim().length > 0);
    const envelope = hasSpeech ? pulse * duckRatio : pulse;
    samples.push({
      id: `wf-${i}`,
      heightPct: Math.round(clamp(envelope * 100, 18, 96)),
      positionPct,
    });
  }
  return samples;
}

export function TimelineTrackDeck({
  reel,
  timeline,
  lint,
  activeTimeMs,
  aspect,
  variant = 'compact',
  onSeek,
}: TimelineTrackDeckProps): React.ReactElement {
  const { t } = usePluginI18n('@kb-labs/video');
  const laneRef = React.useRef<HTMLDivElement | null>(null);
  const scrubbingRef = React.useRef<number | null>(null);

  const safeTotal = Math.max(1, timeline.totalDurationMs);
  const playheadPct = clamp((activeTimeMs / safeTotal) * 100, 0, 100);
  const activeScene = React.useMemo(
    () => findSceneAtTime(timeline, activeTimeMs),
    [activeTimeMs, timeline],
  );

  const ticks = React.useMemo(() => buildRulerTicks(safeTotal), [safeTotal]);
  const waveformBars = React.useMemo(
    () => buildWaveformSamples(reel, timeline, variant === 'full' ? 64 : 40),
    [reel, timeline, variant],
  );

  const seekAtClientX = React.useCallback(
    (clientX: number) => {
      const el = laneRef.current;
      if (!el) {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      onSeek(Math.round(ratio * Math.max(0, safeTotal - 1)));
    },
    [onSeek, safeTotal],
  );

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') {
      return;
    }
    scrubbingRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in unit tests
    }
    seekAtClientX(e.clientX);
  };

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubbingRef.current !== e.pointerId) {
      return;
    }
    seekAtClientX(e.clientX);
  };

  const handleRulerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubbingRef.current !== e.pointerId) {
      return;
    }
    scrubbingRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer capture release
    }
  };

  const isFull = variant === 'full';

  return (
    <div
      className={isFull ? styles.nleDeckFull : styles.nleDeckCompact}
      data-testid="video-nle-timeline"
      data-variant={variant}
    >
      {isFull && (
        <div className={styles.nleGutterCol} aria-hidden="true">
          <div className={styles.nleGutterRuler}>TC</div>
          <div className={styles.nleGutterTrack} title={t('player.trackVideo', undefined, 'V1 · Storyboard')}>
            <UIIcon name="layers" />
            <span>V1</span>
          </div>
          <div className={styles.nleGutterTrackSmall} title={t('player.trackCaptions', undefined, 'CC · Subtitles')}>
            <UIIcon name="file-text" />
            <span>CC</span>
          </div>
          <div className={styles.nleGutterTrackSmall} title={t('player.trackAudio', undefined, 'A1 · Audio')}>
            <UIIcon name="audio-lines" />
            <span>A1</span>
          </div>
        </div>
      )}

      <div ref={laneRef} className={styles.nleLanesCol}>
        <div
          className={styles.nleRuler}
          role="slider"
          tabIndex={0}
          aria-label={t('player.scrubberLabel', undefined, 'Timeline scrubber')}
          aria-valuemin={0}
          aria-valuemax={safeTotal}
          aria-valuenow={Math.round(activeTimeMs)}
          onPointerDown={handleRulerPointerDown}
          onPointerMove={handleRulerPointerMove}
          onPointerUp={handleRulerPointerUp}
          onPointerCancel={handleRulerPointerUp}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              onSeek(clamp(activeTimeMs - 250, 0, safeTotal - 1));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              onSeek(clamp(activeTimeMs + 250, 0, safeTotal - 1));
            }
          }}
        >
          {ticks.map((tk) => (
            <div
              key={tk.ms}
              className={tk.major ? styles.nleTickMajor : styles.nleTickMinor}
              style={{ left: `${tk.pct}%` }}
            >
              {tk.label && <span className={styles.nleTickLabel}>{tk.label}</span>}
            </div>
          ))}

          {lint?.findings.map((f) => {
            const pct = clamp((f.timeMs / safeTotal) * 100, 0.5, 99.5);
            return (
              <div
                key={f.id}
                title={`${f.code}: ${f.message}`}
                className={
                  f.severity === 'error' ? styles.nleIssuePinError : styles.nleIssuePinWarn
                }
                style={{ left: `${Math.round(pct * 100) / 100}%` }}
              />
            );
          })}
        </div>

        <div
          className={styles.nleStoryboardLane}
          role="group"
          aria-label={t('player.trackVideo', undefined, 'V1 · Storyboard')}
        >
          {timeline.scenes.map((sc) => {
            const widthPct = Math.max(4, (sc.durationMs / safeTotal) * 100);
            const isCurrent = sc.sceneId === activeScene.sceneId;
            const settledMs = sc.startMs + Math.min(480, Math.round(sc.durationMs * 0.22));
            const indexLabel = String(sc.index + 1).padStart(2, '0');
            const secLabel = `${(sc.durationMs / 1000).toFixed(1)}s`;

            return (
              <div
                key={sc.sceneId}
                role="button"
                tabIndex={0}
                title={`${indexLabel}. ${sc.scene.title} (${formatTimecode(sc.startMs)} – ${formatTimecode(sc.endMs)})`}
                className={[
                  isFull ? styles.nleSceneClipFull : styles.nleSceneClipCompact,
                  isCurrent && styles.nleSceneClipActive,
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{ width: `${Math.round(widthPct * 100) / 100}%` }}
                onClick={() => onSeek(settledMs)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSeek(settledMs);
                  }
                }}
              >
                {isFull ? (
                  <>
                    <div className={styles.nleClipThumbWrap}>
                      <SceneThumbCanvas
                        reel={reel}
                        timeMs={settledMs}
                        aspect="16:9"
                        thumbWidth={120}
                        className={styles.nleClipThumbCanvas}
                      />
                    </div>
                    <div className={styles.nleClipMeta}>
                      <div className={styles.nleClipTopRow}>
                        <span className={styles.nleClipIndex}>{indexLabel}</span>
                        <span className={styles.nleClipTitle}>{sc.scene.title}</span>
                      </div>
                      <span className={styles.nleClipDuration}>
                        {`${sc.scene.template} · ${secLabel}`}
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className={styles.nleClipHeaderRibbon}>
                      <span className={styles.nleClipIndex}>{indexLabel}</span>
                      <span className={styles.nleClipTitle}>{sc.scene.title}</span>
                      {aspect !== '9:16' && (
                        <span className={styles.nleClipSecBadge}>{secLabel}</span>
                      )}
                    </div>
                    <div className={styles.nleClipBrickStage}>
                      <SceneThumbCanvas
                        reel={reel}
                        timeMs={settledMs}
                        aspect="16:9"
                        thumbWidth={128}
                        className={styles.nleClipThumbCanvas}
                      />
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>

        {isFull && (
          <>
            <div className={styles.nleCaptionsLane}>
              {timeline.scenes.map((sc) => {
                const widthPct = Math.max(4, (sc.durationMs / safeTotal) * 100);
                const beat = reel.script.find((b) => b.sceneId === sc.sceneId);
                const text = beat?.text ?? sc.captionText;
                const settledMs = sc.startMs + Math.min(480, Math.round(sc.durationMs * 0.22));
                return (
                  <div
                    key={sc.sceneId}
                    role="button"
                    tabIndex={0}
                    className={[
                      styles.nleCaptionBlock,
                      sc.sceneId === activeScene.sceneId && styles.nleCaptionBlockActive,
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ width: `${Math.round(widthPct * 100) / 100}%` }}
                    onClick={() => onSeek(settledMs)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSeek(settledMs);
                      }
                    }}
                  >
                    <span className={styles.nleCaptionText}>{text || '—'}</span>
                  </div>
                );
              })}
            </div>

            <div
              className={styles.nleAudioLane}
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={handleRulerPointerUp}
              onPointerCancel={handleRulerPointerUp}
            >
              <div className={styles.nleWaveformBars}>
                {waveformBars.map((bar) => {
                  const played = bar.positionPct <= playheadPct;
                  return (
                    <span
                      key={bar.id}
                      className={played ? styles.nleWaveBarPlayed : styles.nleWaveBarIdle}
                      style={{ height: `${bar.heightPct}%` }}
                    />
                  );
                })}
              </div>
              <span className={styles.nleAudioMetaLabel}>
                {reel.audio.bgm.enabled
                  ? t(
                      'player.audioDuckMeta',
                      {
                        preset: reel.audio.bgm.preset,
                        bpm: reel.audio.bgm.bpm,
                        duck: reel.audio.bgm.autoDuckingDb,
                      },
                      `${reel.audio.bgm.preset} · ${reel.audio.bgm.bpm} BPM · ${reel.audio.bgm.autoDuckingDb} dB duck`,
                    )
                  : t('player.bgmMutedLabel', undefined, 'BGM muted')}
              </span>
            </div>
          </>
        )}

        <div
          className={styles.nlePlayhead}
          aria-hidden="true"
          style={{ left: `${Math.round(playheadPct * 100) / 100}%` }}
        >
          <span className={styles.nlePlayheadCap} />
        </div>
      </div>
    </div>
  );
}
