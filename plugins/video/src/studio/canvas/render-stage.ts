import {
  clamp,
  computeStageLayout,
  computeTimeline,
  type AspectRatio,
  type AudioConfig,
  type ComputedStageFrame,
  type ReelProject,
} from '../../contracts/index.js';
import {
  drawStageBackdrop,
  getPalette,
  renderCaptionPill,
  renderComposedPrimitives,
  renderOutroCta,
  type StageImageCache,
  type StageImageEntry,
} from './stage-primitives';
import {
  renderBrowserSpotlight,
  renderCodeDiff,
  renderFeatureBento,
  renderTerminalTyping,
  renderTitleHook,
} from './stage-templates';

export type { StageImageCache, StageImageEntry };

export interface RenderStageOptions {
  aspect?: AspectRatio;
  pixelWidth: number;
  pixelHeight: number;
  imageCache?: StageImageCache;
  onAssetLoaded?: () => void;
}

/**
 * High-DPI Canvas2D stage renderer matching `computeStageLayout` and `hitTestStageAtTime` 1:1.
 * Uses only `rgb(...)` and `rgba(...)` palette values (zero hex literals).
 */
export function renderStageFrame(
  ctx: CanvasRenderingContext2D,
  project: ReelProject,
  timeMs: number,
  options: RenderStageOptions,
): ComputedStageFrame {
  const aspect = options.aspect ?? project.defaultAspect;
  const frame = computeStageLayout(project, timeMs, aspect);
  const palette = getPalette(frame.theme);
  const timeline = computeTimeline(project);

  const scaleX = options.pixelWidth / frame.refWidth;
  const scaleY = options.pixelHeight / frame.refHeight;

  ctx.save();
  ctx.clearRect(0, 0, options.pixelWidth, options.pixelHeight);
  ctx.scale(scaleX, scaleY);

  drawStageBackdrop(ctx, frame, palette);

  ctx.save();
  ctx.globalAlpha = clamp(frame.exitOpacity, 0, 1);
  const enterOffset = (1 - clamp(frame.entranceProgress, 0, 1)) * 22;
  const slideOutOffset =
    frame.scene.transitionOut === 'slide' && frame.exitOpacity < 0.99
      ? -(1 - frame.exitOpacity) * 48
      : 0;
  ctx.translate(slideOutOffset, enterOffset);

  switch (frame.scene.template) {
    case 'title-hook':
      renderTitleHook(ctx, frame, palette);
      break;
    case 'browser-spotlight':
      renderBrowserSpotlight(ctx, project, frame, palette, options.imageCache, options.onAssetLoaded);
      break;
    case 'terminal-typing':
      renderTerminalTyping(ctx, frame, palette);
      break;
    case 'code-diff':
      renderCodeDiff(ctx, frame, palette);
      break;
    case 'feature-bento':
      renderFeatureBento(ctx, frame, palette);
      break;
    case 'outro-cta':
      renderOutroCta(ctx, frame, palette);
      break;
    case 'composed-primitives':
      renderComposedPrimitives(ctx, project, frame, palette, options.imageCache, options.onAssetLoaded);
      break;
  }

  ctx.restore();

  renderCaptionPill(ctx, frame, palette);

  if (timeline.totalDurationMs > 0) {
    const ratio = clamp(timeMs / timeline.totalDurationMs, 0, 1);
    ctx.fillStyle = palette.accentLine;
    ctx.fillRect(0, frame.refHeight - 4, frame.refWidth * ratio, 4);
  }

  ctx.restore();
  return frame;
}

const PRESET_FREQUENCIES: Record<string, readonly number[]> = {
  'obsidian-pulse': [110, 146.83, 164.81, 130.81],
  'minimal-grid': [130.81, 196.0, 164.81, 146.83],
  'launch-drive': [146.83, 185.0, 220.0, 196.0],
};

/**
 * Optional procedural WebAudio subtle BGM pulse preview.
 * Muted by default so mounting or autoplay never emits unexpected audio.
 */
export class StageAudioPulse {
  private ctx: AudioContext | null = null;
  private muted = true;
  private lastBeatIndex = -1;

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(nextMuted: boolean): void {
    this.muted = nextMuted;
    if (nextMuted) {
      this.lastBeatIndex = -1;
      if (this.ctx && this.ctx.state === 'running') {
        void this.ctx.suspend().catch(() => undefined);
      }
      return;
    }
    if (typeof window === 'undefined') {
      return;
    }
    const AudioCtor = window.AudioContext;
    if (!AudioCtor) {
      return;
    }
    if (!this.ctx) {
      try {
        this.ctx = new AudioCtor();
      } catch {
        this.ctx = null;
        return;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
  }

  tick(timeMs: number, audio: AudioConfig, isPlaying: boolean): void {
    if (this.muted || !isPlaying || !audio.bgm.enabled || !this.ctx || this.ctx.state !== 'running') {
      this.lastBeatIndex = -1;
      return;
    }
    const beatMs = 60_000 / clamp(audio.bgm.bpm, 60, 180);
    const beatIndex = Math.floor(Math.max(0, timeMs) / beatMs);
    if (beatIndex === this.lastBeatIndex) {
      return;
    }
    this.lastBeatIndex = beatIndex;

    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const notes = PRESET_FREQUENCIES[audio.bgm.preset] ?? PRESET_FREQUENCIES['obsidian-pulse']!;
      const freq = notes[beatIndex % notes.length] ?? 110;
      const linearVol = clamp(Math.pow(10, audio.bgm.volumeDb / 20) * 0.14, 0.008, 0.055);

      osc.type = audio.bgm.preset === 'minimal-grid' ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(linearVol, now + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.26);
    } catch {
      // Ignore WebAudio scheduling errors on restricted browsers
    }
  }

  dispose(): void {
    this.lastBeatIndex = -1;
    if (this.ctx) {
      const current = this.ctx;
      this.ctx = null;
      void current.close().catch(() => undefined);
    }
  }
}
