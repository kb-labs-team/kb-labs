import { z } from 'zod';

export const VIDEO_PLUGIN_ID = '@kb-labs/video' as const;
export const VIDEO_BASE_PATH = '/v1/plugins/video' as const;
export const VIDEO_CACHE_PREFIX = 'video:' as const;
export const VIDEO_SURFACE_ID = 'video-player' as const;
export const VIDEO_SURFACE_PROPS_VERSION = 1 as const;
export const VIDEO_PROJECT_SCHEMA = 'kb.video-project/1' as const;

export const VIDEO_COLLECTIONS = Object.freeze({
  REELS: 'video_reels',
  REVISIONS: 'video_revisions',
  EXPORTS: 'video_exports',
});

export const VIDEO_RBAC_PERMISSIONS = Object.freeze({
  ACCESS: 'plugin:@kb-labs/video:access',
  WRITE: 'plugin:@kb-labs/video:write',
  MANAGE: 'plugin:@kb-labs/video:manage',
});

export const VIDEO_ROUTES = Object.freeze({
  OVERVIEW: '/overview',
  REELS: '/reels',
  REEL_DETAIL: '/reels/:id',
  REEL_SCRIPT: '/reels/:id/script',
  REEL_STORYBOARD: '/reels/:id/storyboard',
  REEL_AUDIO: '/reels/:id/audio',
  REEL_ASSETS: '/reels/:id/assets',
  REEL_LINT: '/reels/:id/lint',
  REEL_PINS: '/reels/:id/pins',
  REEL_PIN_DETAIL: '/reels/:id/pins/:pinId',
  REEL_ROLLBACK: '/reels/:id/rollback',
  REEL_EXPORTS: '/reels/:id/exports',
  REEL_EXPORT_DETAIL: '/reels/:id/exports/:exportId',
  REEL_EXPORT_CHUNK: '/reels/:id/exports/:exportId/chunk',
  TEMPLATES: '/templates',
  ENGINE_STATUS: '/engine/status',
});

export interface VideoPluginSettings {
  engineUrl: string;
  defaultAspect: '16:9' | '9:16' | '1:1';
  defaultFps: 30 | 60;
  defaultTheme: 'obsidian' | 'paper';
  defaultBgmPreset: 'obsidian-pulse' | 'minimal-grid' | 'launch-drive';
  autoLintOnEdit: boolean;
}

export const DEFAULT_BGM_PRESET = 'obsidian-pulse' as const;

export const DEFAULT_VIDEO_PLUGIN_SETTINGS: VideoPluginSettings = {
  engineUrl: 'http://127.0.0.1:47822',
  defaultAspect: '16:9',
  defaultFps: 60,
  defaultTheme: 'obsidian',
  defaultBgmPreset: DEFAULT_BGM_PRESET,
  autoLintOnEdit: true,
};

export const VIDEO_USER_OVERRIDABLE_SETTINGS = [
  'defaultAspect',
  'defaultTheme',
  'defaultBgmPreset',
] as const;

export const videoSettingsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    engineUrl: {
      type: 'string',
      description: 'HTTP endpoint of the agent-reel rendering engine.',
    },
    defaultAspect: {
      type: 'string',
      enum: ['16:9', '9:16', '1:1'],
      description: 'Default stage aspect ratio for newly created reels.',
    },
    defaultFps: {
      type: 'integer',
      enum: [30, 60],
      description: 'Default frame rate for exports.',
    },
    defaultTheme: {
      type: 'string',
      enum: ['obsidian', 'paper'],
      description: 'Default brand palette for stage scenes.',
    },
    defaultBgmPreset: {
      type: 'string',
      enum: [DEFAULT_BGM_PRESET, 'minimal-grid', 'launch-drive'],
      description: 'Default royalty-free procedural background music preset.',
    },
    autoLintOnEdit: {
      type: 'boolean',
      description: 'Automatically run proactive frame checks after script or storyboard edits.',
    },
  },
} as const;

// ─── Declarative Video Project Schema (`kb.video-project/1`) ──────────────

export const AspectRatioSchema = z.enum(['16:9', '9:16', '1:1']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const ASPECT_DIMENSIONS: Record<AspectRatio, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

export const NormalizedRectSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.01).max(1),
  h: z.number().min(0.01).max(1),
});
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const ThemeModeSchema = z.enum(['obsidian', 'paper']);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export const AssetRecordSchema = z.object({
  id: z.string().regex(SAFE_MEDIA_ID_RE),
  kind: z.enum(['image', 'audio']),
  label: z.string().min(1).max(200),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'audio/wav', 'audio/mpeg']),
  fileName: z.string().min(1).max(255),
  sha256: z.string().min(8).max(128),
  byteSize: z.number().int().nonnegative(),
  focusRect: NormalizedRectSchema.optional(),
  dataUrl: z.string().max(8_000_000).optional(),
});
export type AssetRecord = z.infer<typeof AssetRecordSchema>;

export const ScriptBeatSchema = z.object({
  id: z.string().min(1).max(80),
  sceneId: z.string().min(1).max(80),
  text: z.string().min(1).max(1000),
  notes: z.string().max(500).optional(),
});
export type ScriptBeat = z.infer<typeof ScriptBeatSchema>;

export const VoiceoverCueSchema = z.object({
  text: z.string().max(1000).optional(),
  audioAssetId: z.string().max(120).optional(),
  durationMs: z.number().positive().optional(),
  wordTimings: z.array(z.object({
    word: z.string().min(1).max(120),
    startMs: z.number().nonnegative(),
    endMs: z.number().positive(),
  })).max(400).optional(),
});

export const TitleHookPropsSchema = z.object({
  eyebrow: z.string().max(80).optional(),
  headline: z.string().min(1).max(160),
  subheadline: z.string().max(240).optional(),
  badge: z.string().max(60).optional(),
  commandHint: z.string().max(120).optional(),
}).strict();

export const BrowserSpotlightPropsSchema = z.object({
  assetId: z.string().max(120).optional(),
  windowTitle: z.string().max(120).default('KB Labs Studio'),
  urlHint: z.string().max(160).optional(),
  focusRect: NormalizedRectSchema.optional(),
  zoomScale: z.number().min(1).max(2.4).default(1.32),
  calloutTitle: z.string().min(1).max(120),
  calloutBody: z.string().max(240).optional(),
  calloutPlacement: z.enum(['auto', 'left', 'right', 'top', 'bottom']).default('auto'),
  mockElements: z.array(z.object({
    id: z.string().min(1).max(60),
    label: z.string().min(1).max(100),
    rect: NormalizedRectSchema,
    emphasis: z.enum(['default', 'primary', 'muted']).default('default'),
  })).max(12).optional(),
}).strict();

export const TerminalTypingPropsSchema = z.object({
  title: z.string().max(100).default('Terminal — zsh'),
  promptSymbol: z.string().max(12).default('$'),
  command: z.string().min(1).max(220),
  outputLines: z.array(z.string().max(220)).max(14).default([]),
  highlightLine: z.number().int().nonnegative().optional(),
}).strict();

export const CodeDiffPropsSchema = z.object({
  filePath: z.string().min(1).max(160),
  callout: z.string().max(180).optional(),
  lines: z.array(z.object({
    kind: z.enum(['context', 'add', 'del']),
    text: z.string().max(220),
  })).min(1).max(18),
}).strict();

export const FeatureBentoPropsSchema = z.object({
  heading: z.string().min(1).max(140),
  subheading: z.string().max(200).optional(),
  items: z.array(z.object({
    id: z.string().min(1).max(60),
    title: z.string().min(1).max(90),
    metric: z.string().max(40).optional(),
    body: z.string().min(1).max(180),
    status: z.enum(['neutral', 'success', 'warning']).default('neutral'),
  })).min(1).max(4),
}).strict();

export const OutroCtaPropsSchema = z.object({
  headline: z.string().min(1).max(140),
  subheadline: z.string().max(220).optional(),
  url: z.string().min(1).max(120),
  installCommand: z.string().max(140).optional(),
  versionBadge: z.string().max(60).optional(),
}).strict();

export const PrimitiveNodeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('badge'), id: z.string().min(1).max(60), text: z.string().min(1).max(80), tone: z.enum(['neutral', 'success', 'warning']).default('neutral') }).strict(),
  z.object({ kind: z.literal('text'), id: z.string().min(1).max(60), text: z.string().min(1).max(260), role: z.enum(['headline', 'subheadline', 'body', 'mono']).default('body') }).strict(),
  z.object({ kind: z.literal('card'), id: z.string().min(1).max(60), title: z.string().min(1).max(120), body: z.string().max(240).optional(), metric: z.string().max(50).optional() }).strict(),
  z.object({ kind: z.literal('code'), id: z.string().min(1).max(60), title: z.string().max(100).optional(), lines: z.array(z.string().max(200)).min(1).max(10) }).strict(),
  z.object({ kind: z.literal('image'), id: z.string().min(1).max(60), assetId: z.string().min(1).max(120), caption: z.string().max(120).optional() }).strict(),
]);

export const ComposedPrimitivesPropsSchema = z.object({
  heading: z.string().max(140).optional(),
  layout: z.enum(['stack', 'split', 'grid']).default('stack'),
  nodes: z.array(PrimitiveNodeSchema).min(1).max(8),
}).strict();

const SceneCommon = {
  id: z.string().min(1).max(60),
  title: z.string().min(1).max(140),
  durationMs: z.number().int().min(1200).max(60_000).optional(),
  padBeforeMs: z.number().int().min(0).max(5000).default(150),
  padAfterMs: z.number().int().min(0).max(5000).default(250),
  transitionOut: z.enum(['cut', 'fade', 'slide']).default('fade'),
  transitionDurationMs: z.number().int().min(0).max(1000).default(240),
  caption: z.string().max(320).optional(),
  captionEnabled: z.boolean().default(true),
  voiceover: VoiceoverCueSchema.optional(),
};

export const SceneSpecSchema = z.discriminatedUnion('template', [
  z.object({ ...SceneCommon, template: z.literal('title-hook'), props: TitleHookPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('browser-spotlight'), props: BrowserSpotlightPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('terminal-typing'), props: TerminalTypingPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('code-diff'), props: CodeDiffPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('feature-bento'), props: FeatureBentoPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('outro-cta'), props: OutroCtaPropsSchema }).strict(),
  z.object({ ...SceneCommon, template: z.literal('composed-primitives'), props: ComposedPrimitivesPropsSchema }).strict(),
]);
export type SceneSpec = z.infer<typeof SceneSpecSchema>;
export type SceneTemplateKind = SceneSpec['template'];

export const BgmPresetSchema = z.enum([DEFAULT_BGM_PRESET, 'minimal-grid', 'launch-drive', 'custom']);
export type BgmPreset = z.infer<typeof BgmPresetSchema>;

export const AudioConfigSchema = z.object({
  bgm: z.object({
    enabled: z.boolean().default(true),
    preset: BgmPresetSchema.default(DEFAULT_BGM_PRESET),
    assetId: z.string().max(120).optional(),
    volumeDb: z.number().min(-36).max(0).default(-12),
    bpm: z.number().min(60).max(180).default(116),
    fadeInMs: z.number().int().min(0).max(5000).default(400),
    fadeOutMs: z.number().int().min(0).max(5000).default(900),
    autoDuckingDb: z.number().min(-24).max(0).default(-14),
  }).default({
    enabled: true,
    preset: DEFAULT_BGM_PRESET,
    volumeDb: -12,
    bpm: 116,
    fadeInMs: 400,
    fadeOutMs: 900,
    autoDuckingDb: -14,
  }),
  voiceoverEnabled: z.boolean().default(false),
}).default({
  bgm: {
    enabled: true,
    preset: DEFAULT_BGM_PRESET,
    volumeDb: -12,
    bpm: 116,
    fadeInMs: 400,
    fadeOutMs: 900,
    autoDuckingDb: -14,
  },
  voiceoverEnabled: false,
});
export type AudioConfig = z.infer<typeof AudioConfigSchema>;

export const HitLayerSchema = z.object({
  id: z.string().min(1).max(120),
  kind: z.string().min(1).max(60),
  label: z.string().min(1).max(200),
  bounds: NormalizedRectSchema,
  overlapRatio: z.number().min(0).max(1),
});
export type HitLayer = z.infer<typeof HitLayerSchema>;

export const Pin4DSchema = z.object({
  id: z.string().min(1).max(80),
  reelId: z.string().min(1).max(120),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  sceneId: z.string().min(1).max(60),
  timeMs: z.number().nonnegative(),
  rangeEndMs: z.number().nonnegative().optional(),
  aspect: AspectRatioSchema.default('16:9'),
  rect: NormalizedRectSchema,
  hitLayers: z.array(HitLayerSchema).max(12),
  note: z.string().max(600).optional(),
  draftToken: z.string().min(1).max(400),
});
export type Pin4D = z.infer<typeof Pin4DSchema>;

export const FrameLintFindingSchema = z.object({
  id: z.string(),
  severity: z.enum(['warning', 'error']),
  code: z.enum([
    'TEXT_OVERFLOW',
    'FOCAL_COLLISION',
    'SAFE_ZONE_VIOLATION',
    'PACE_TOO_FAST',
    'MISSING_ASSET',
  ]),
  sceneId: z.string(),
  aspect: AspectRatioSchema,
  timeMs: z.number().nonnegative(),
  layerId: z.string().optional(),
  message: z.string(),
  suggestion: z.string(),
});
export type FrameLintFinding = z.infer<typeof FrameLintFindingSchema>;

export interface FrameLintReport {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  checkedFrames: number;
  findings: FrameLintFinding[];
}

export const ExportRecordSchema = z.object({
  id: z.string().regex(SAFE_MEDIA_ID_RE),
  engineExportId: z.string().optional(),
  reelId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  revision: z.number().int().positive(),
  aspect: AspectRatioSchema,
  fps: z.union([z.literal(30), z.literal(60)]),
  status: z.enum(['queued', 'running', 'ready', 'failed', 'cancelled']),
  cachedSegments: z.number().int().nonnegative().default(0),
  completedSegments: z.number().int().nonnegative().default(0),
  totalSegments: z.number().int().positive(),
  byteSize: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  directStreamUrl: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExportRecord = z.infer<typeof ExportRecordSchema>;

export const ReelProjectSchema = z.object({
  schema: z.literal(VIDEO_PROJECT_SCHEMA),
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]{0,79}$/),
  tenantId: z.string().min(1).max(120).default('local'),
  projectId: z.string().min(1).max(120).default('default'),
  title: z.string().min(1).max(160),
  brief: z.string().min(1).max(800),
  fps: z.union([z.literal(30), z.literal(60)]).default(60),
  defaultAspect: AspectRatioSchema.default('16:9'),
  targets: z.array(AspectRatioSchema).min(1).max(3).default(['16:9', '9:16']),
  theme: ThemeModeSchema.default('obsidian'),
  script: z.array(ScriptBeatSchema).max(60).default([]),
  scenes: z.array(SceneSpecSchema).min(1).max(40),
  assets: z.array(AssetRecordSchema).max(120).default([]),
  audio: AudioConfigSchema,
  pins: z.array(Pin4DSchema).max(200).default([]),
  revision: z.number().int().positive().default(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReelProject = z.infer<typeof ReelProjectSchema>;

// ─── Bounded `_meta.kbSurface` Descriptor Builder (< 512 bytes, depth <= 3) ─

export interface VideoPlayerSurfaceProps {
  reelId: string;
  revision: number;
  prevRevision?: number;
  focusSceneId?: string;
  focusTimeMs?: number;
  aspect?: AspectRatio;
}

export function buildVideoSurfaceDescriptor(
  reel: Pick<ReelProject, 'id' | 'title' | 'revision' | 'defaultAspect'>,
  options: {
    prevRevision?: number;
    focusSceneId?: string;
    focusTimeMs?: number;
    aspect?: AspectRatio;
    placement?: 'inline' | 'inspector';
  } = {},
): Record<string, unknown> {
  return {
    schema: 'kb.studio-surface/1',
    instanceId: `video-reel:${reel.id}`,
    provider: 'plugin',
    ownerId: VIDEO_PLUGIN_ID,
    surfaceId: VIDEO_SURFACE_ID,
    propsVersion: VIDEO_SURFACE_PROPS_VERSION,
    placement: options.placement ?? 'inline',
    props: {
      reelId: reel.id,
      revision: reel.revision,
      ...(options.prevRevision !== undefined ? { prevRevision: options.prevRevision } : {}),
      ...(options.focusSceneId ? { focusSceneId: options.focusSceneId } : {}),
      ...(options.focusTimeMs !== undefined ? { focusTimeMs: options.focusTimeMs } : {}),
      aspect: options.aspect ?? reel.defaultAspect,
    },
    fallback: {
      title: reel.title,
      summary: `Revision #${reel.revision}`,
      destination: `/p/video?reel=${encodeURIComponent(reel.id)}`,
    },
  };
}

// ─── Shared Isomorphic Stage Math, Linter & Canvas2D Renderer ───────────────

export interface ComputedSceneTiming {
  index: number;
  scene: SceneSpec;
  sceneId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  startFrame: number;
  endFrame: number;
  durationFrames: number;
  captionText: string;
  wordCount: number;
  wpm: number;
}

export interface ComputedTimeline {
  fps: number;
  totalDurationMs: number;
  totalFrames: number;
  scenes: ComputedSceneTiming[];
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function interpolate(
  value: number,
  inputRange: readonly [number, number],
  outputRange: readonly [number, number],
): number {
  const [inMin, inMax] = inputRange;
  const [outMin, outMax] = outputRange;
  if (Math.abs(inMax - inMin) < 1e-6) {return outMax;}
  const raw = clamp((value - inMin) / (inMax - inMin), 0, 1);
  const eased = 1 - Math.pow(1 - raw, 3);
  return outMin + (outMax - outMin) * eased;
}

export function spring(frame: number, fps: number, delayFrames = 0): number {
  const local = frame - delayFrames;
  if (local <= 0) {return 0;}
  const t = local / fps;
  const omega0 = Math.sqrt(165);
  const zeta = 23 / (2 * omega0);
  const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
  const env = Math.exp(-zeta * omega0 * t);
  const osc = Math.cos(omegaD * t) + ((zeta * omega0) / omegaD) * Math.sin(omegaD * t);
  return clamp(1 - env * osc, 0, 1.06);
}

function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).filter(Boolean).length : 0;
}

export function resolveSceneCaption(project: ReelProject, scene: SceneSpec): string {
  if (!scene.captionEnabled) {return '';}
  if (scene.caption?.trim()) {return scene.caption.trim();}
  if (scene.voiceover?.text?.trim()) {return scene.voiceover.text.trim();}
  return project.script.find((b) => b.sceneId === scene.id)?.text.trim() ?? '';
}

export function deriveAutoSceneDurationMs(project: ReelProject, scene: SceneSpec): number {
  if (typeof scene.durationMs === 'number' && scene.durationMs >= 1200) {return scene.durationMs;}
  if (scene.voiceover?.durationMs && scene.voiceover.durationMs > 0) {
    return Math.round(scene.padBeforeMs + scene.voiceover.durationMs + scene.padAfterMs);
  }
  const words = countWords(resolveSceneCaption(project, scene));
  const readingMs = words > 0 ? words * 385 + 1400 : 0;
  const floorMs = scene.template === 'terminal-typing'
    ? Math.max(4200, scene.props.command.length * 55 + scene.props.outputLines.length * 360 + 1400)
    : scene.template === 'browser-spotlight'
      ? 5200
      : 3800;
  return clamp(Math.round(Math.max(readingMs, floorMs)), 2200, 30_000);
}

export function computeTimeline(project: ReelProject): ComputedTimeline {
  let cursorMs = 0;
  const scenes: ComputedSceneTiming[] = [];
  for (let i = 0; i < project.scenes.length; i += 1) {
    const scene = project.scenes[i]!;
    const durationMs = deriveAutoSceneDurationMs(project, scene);
    const startMs = cursorMs;
    const endMs = startMs + durationMs;
    const startFrame = Math.round((startMs / 1000) * project.fps);
    const endFrame = Math.max(startFrame + 1, Math.round((endMs / 1000) * project.fps));
    const captionText = resolveSceneCaption(project, scene);
    const wordCount = countWords(captionText);
    const wpm = wordCount > 0 ? Math.round((wordCount / (durationMs / 1000)) * 60) : 0;
    scenes.push({
      index: i,
      scene,
      sceneId: scene.id,
      startMs,
      endMs,
      durationMs,
      startFrame,
      endFrame,
      durationFrames: endFrame - startFrame,
      captionText,
      wordCount,
      wpm,
    });
    cursorMs = endMs;
  }
  const last = scenes[scenes.length - 1];
  return {
    fps: project.fps,
    totalDurationMs: last ? last.endMs : 0,
    totalFrames: last ? last.endFrame : 0,
    scenes,
  };
}

export function findSceneAtTime(timeline: ComputedTimeline, timeMs: number): ComputedSceneTiming {
  const c = clamp(timeMs, 0, Math.max(0, timeline.totalDurationMs - 1));
  return timeline.scenes.find((s) => c >= s.startMs && c < s.endMs) ?? timeline.scenes[timeline.scenes.length - 1]!;
}

export function splitCaptionIntoPhraseCues(
  captionText: string,
  sceneStartMs: number,
  sceneEndMs: number,
  maxCharsPerCue = 58,
): Array<{ text: string; startMs: number; endMs: number }> {
  const clean = captionText.trim();
  if (!clean) {return [];}
  const totalDuration = Math.max(400, sceneEndMs - sceneStartMs);
  if (clean.length <= maxCharsPerCue) {
    return [{ text: clean, startMs: sceneStartMs, endMs: sceneEndMs }];
  }
  const words = clean.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length > maxCharsPerCue && current) {
      chunks.push(current);
      current = w;
    } else if (/[,.;:—–]$/.test(candidate) && candidate.length >= maxCharsPerCue * 0.55) {
      chunks.push(candidate);
      current = '';
    } else {
      current = candidate;
    }
  }
  if (current) {chunks.push(current);}
  const totalChars = Math.max(1, chunks.reduce((a, c) => a + c.length, 0));
  let cursor = sceneStartMs;
  return chunks.map((chunk, idx) => {
    const isLast = idx === chunks.length - 1;
    const share = Math.round((chunk.length / totalChars) * totalDuration);
    const nextEnd = isLast ? sceneEndMs : Math.min(sceneEndMs, cursor + Math.max(300, share));
    const cue = { text: chunk, startMs: cursor, endMs: nextEnd };
    cursor = nextEnd;
    return cue;
  });
}

export function formatTimecode(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSec = clamped / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const tenths = Math.floor((clamped % 1000) / 100);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function formatSrtTs(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const rem = total % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

export function generateSrt(project: ReelProject): string {
  const timeline = computeTimeline(project);
  const blocks: string[] = [];
  let idx = 1;
  for (const sc of timeline.scenes) {
    if (!sc.captionText) {continue;}
    const pad = Math.min(160, sc.durationMs * 0.06);
    const cues = splitCaptionIntoPhraseCues(sc.captionText, sc.startMs + pad, Math.max(sc.startMs + pad + 400, sc.endMs - pad));
    for (const cue of cues) {
      blocks.push(`${idx}\n${formatSrtTs(cue.startMs)} --> ${formatSrtTs(cue.endMs)}\n${cue.text}`);
      idx += 1;
    }
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

export function rectIntersectionArea(a: NormalizedRect, b: NormalizedRect): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return ix * iy;
}

export interface ComputedLayerBox {
  id: string;
  kind: string;
  label: string;
  bounds: NormalizedRect;
  text?: string;
  overflowRatio?: number;
  opacity: number;
}

export interface ComputedStageFrame {
  aspect: AspectRatio;
  refWidth: number;
  refHeight: number;
  timeMs: number;
  localTimeMs: number;
  sceneTiming: ComputedSceneTiming;
  scene: SceneSpec;
  theme: ThemeMode;
  entranceProgress: number;
  exitOpacity: number;
  layers: ComputedLayerBox[];
  focalStageRect?: NormalizedRect;
  captionLayer?: ComputedLayerBox;
}

function estimateOverflow(text: string, boxW: number, boxH: number, fontPx: number, mono = false): number {
  const maxChars = Math.max(4, Math.floor(boxW / (fontPx * (mono ? 0.61 : 0.54))));
  const maxLines = Math.max(1, Math.floor(boxH / (fontPx * 1.36)));
  const words = text.split(/\s+/).filter(Boolean);
  let lines = 1;
  let lineLen = 0;
  let longest = 0;
  for (const w of words) {
    longest = Math.max(longest, w.length);
    if (lineLen === 0) {lineLen = w.length;}
    else if (lineLen + 1 + w.length <= maxChars) {lineLen += 1 + w.length;}
    else { lines += 1; lineLen = w.length; }
  }
  return Number(Math.max(longest / maxChars, lines / maxLines).toFixed(3));
}

type AddStageLayerFn = (
  id: string,
  kind: string,
  label: string,
  bounds: NormalizedRect,
  text?: string,
  fontPx?: number,
  mono?: boolean,
  op?: number,
) => ComputedLayerBox;

function layoutTitleHook(
  scene: Extract<SceneSpec, { template: 'title-hook' }>,
  padX: number,
  isPortrait: boolean,
  entranceProgress: number,
  add: AddStageLayerFn,
): void {
  const p = scene.props;
  let cy = 0.24;
  if (p.badge) {
    add(`${scene.id}:badge`, 'badge', `Badge "${p.badge}"`, { x: padX, y: cy, w: isPortrait ? 0.56 : 0.28, h: 0.055 }, p.badge, 24, true, entranceProgress);
    cy += 0.085;
  } else if (p.eyebrow) {
    add(`${scene.id}:eyebrow`, 'eyebrow', `Eyebrow "${p.eyebrow}"`, { x: padX, y: cy, w: 0.65, h: 0.05 }, p.eyebrow, 24, true, entranceProgress);
    cy += 0.07;
  }
  add(`${scene.id}:headline`, 'headline', `Headline "${p.headline}"`, { x: padX, y: cy, w: 1 - padX * 2, h: isPortrait ? 0.22 : 0.24 }, p.headline, isPortrait ? 64 : 78, false, entranceProgress);
  cy += isPortrait ? 0.24 : 0.26;
  if (p.subheadline) {
    add(`${scene.id}:subheadline`, 'subheadline', 'Subheadline', { x: padX, y: cy, w: isPortrait ? 0.85 : 0.72, h: 0.13 }, p.subheadline, isPortrait ? 32 : 36, false, entranceProgress);
    cy += 0.15;
  }
  if (p.commandHint) {
    add(`${scene.id}:command`, 'terminal', `Command "${p.commandHint}"`, { x: padX, y: cy, w: isPortrait ? 0.85 : 0.52, h: 0.085 }, p.commandHint, 28, true, entranceProgress);
  }
}

function resolveCalloutBounds(placement: string | undefined, padX: number, isPortrait: boolean): NormalizedRect {
  if (isPortrait) {
    return { x: padX, y: 0.55, w: 1 - padX * 2, h: 0.19 };
  }
  if (placement === 'left') {
    return { x: padX + 0.02, y: 0.22, w: 0.34, h: 0.32 };
  }
  if (placement === 'top') {
    return { x: 0.63, y: 0.13, w: 0.30, h: 0.28 };
  }
  if (placement === 'bottom') {
    return { x: 0.63, y: 0.46, w: 0.30, h: 0.28 };
  }
  return { x: 0.63, y: 0.20, w: 0.30, h: 0.38 };
}

function layoutBrowserSpotlight(
  scene: Extract<SceneSpec, { template: 'browser-spotlight' }>,
  padX: number,
  isPortrait: boolean,
  localFrame: number,
  fps: number,
  entranceProgress: number,
  add: AddStageLayerFn,
): NormalizedRect | undefined {
  const p = scene.props;
  const winBounds: NormalizedRect = isPortrait
    ? { x: padX, y: 0.09, w: 1 - padX * 2, h: 0.43 }
    : { x: padX, y: 0.12, w: 0.53, h: 0.64 };
  add(`${scene.id}:window`, 'window', `Window "${p.windowTitle}"`, winBounds, p.windowTitle, 24, false, entranceProgress);

  let focalStageRect: NormalizedRect | undefined;
  if (p.focusRect) {
    focalStageRect = {
      x: clamp(winBounds.x + p.focusRect.x * winBounds.w, 0, 0.96),
      y: clamp(winBounds.y + 0.06 + p.focusRect.y * (winBounds.h - 0.06), 0, 0.96),
      w: clamp(p.focusRect.w * winBounds.w, 0.03, winBounds.w),
      h: clamp(p.focusRect.h * (winBounds.h - 0.06), 0.03, winBounds.h),
    };
    add(`${scene.id}:focus`, 'focus-target', 'Spotlight FocusRect', focalStageRect);
  }
  const calloutBounds = resolveCalloutBounds(p.calloutPlacement, padX, isPortrait);
  add(
    `${scene.id}:callout`,
    'callout',
    `Callout "${p.calloutTitle}"`,
    calloutBounds,
    p.calloutBody ? `${p.calloutTitle} ${p.calloutBody}` : p.calloutTitle,
    isPortrait ? 30 : 32,
    false,
    spring(localFrame, fps, Math.round(fps * 0.18)),
  );
  return focalStageRect;
}

function layoutTerminalAndDiff(
  scene: Extract<SceneSpec, { template: 'terminal-typing' | 'code-diff' }>,
  padX: number,
  isPortrait: boolean,
  entranceProgress: number,
  add: AddStageLayerFn,
): void {
  if (scene.template === 'terminal-typing') {
    const p = scene.props;
    const tb: NormalizedRect = isPortrait ? { x: padX, y: 0.16, w: 1 - padX * 2, h: 0.54 } : { x: 0.10, y: 0.14, w: 0.80, h: 0.62 };
    const longest = [`${p.promptSymbol} ${p.command}`, ...p.outputLines].sort((a, b) => b.length - a.length)[0] ?? p.command;
    add(`${scene.id}:terminal`, 'terminal', `Terminal "${p.command}"`, tb, longest, isPortrait ? 26 : 30, true, entranceProgress);
    return;
  }
  const p = scene.props;
  const cb: NormalizedRect = isPortrait ? { x: padX, y: 0.13, w: 1 - padX * 2, h: 0.56 } : { x: 0.08, y: 0.13, w: p.callout ? 0.58 : 0.84, h: 0.63 };
  const longest = p.lines.map((l) => `+ ${l.text}`).sort((a, b) => b.length - a.length)[0] ?? p.filePath;
  add(`${scene.id}:diff`, 'code-diff', `Diff "${p.filePath}"`, cb, longest, isPortrait ? 23 : 26, true, entranceProgress);
  if (p.callout) {
    add(`${scene.id}:callout`, 'callout', `Callout "${p.callout}"`, isPortrait ? { x: padX, y: 0.70, w: 1 - padX * 2, h: 0.10 } : { x: 0.69, y: 0.24, w: 0.24, h: 0.34 }, p.callout, 28, false, entranceProgress);
  }
}

function describePrimitiveNodeText(node: z.infer<typeof PrimitiveNodeSchema>): string {
  if (node.kind === 'text' || node.kind === 'badge') {
    return node.text;
  }
  if (node.kind === 'card') {
    return `${node.title} ${node.body ?? ''}`;
  }
  if (node.kind === 'code') {
    return node.lines.join(' ');
  }
  return node.caption ?? node.assetId;
}

function layoutFeatureBento(
  scene: Extract<SceneSpec, { template: 'feature-bento' }>,
  padX: number,
  isPortrait: boolean,
  localFrame: number,
  fps: number,
  entranceProgress: number,
  add: AddStageLayerFn,
): void {
  const p = scene.props;
  add(`${scene.id}:heading`, 'headline', `Heading "${p.heading}"`, { x: padX, y: 0.10, w: 1 - padX * 2, h: 0.11 }, p.heading, isPortrait ? 44 : 52, false, entranceProgress);
  const cols = isPortrait ? 1 : 2;
  const rows = Math.ceil(p.items.length / cols);
  const cellW = (1 - padX * 2 - (cols - 1) * 0.025) / cols;
  const cellH = (0.50 - (rows - 1) * 0.025) / rows;
  p.items.forEach((item, idx) => {
    add(
      `${scene.id}:bento-${item.id}`,
      'bento-card',
      `Card "${item.title}"`,
      { x: padX + (idx % cols) * (cellW + 0.025), y: 0.24 + Math.floor(idx / cols) * (cellH + 0.025), w: cellW, h: cellH },
      `${item.title} ${item.body}`,
      28,
      false,
      spring(localFrame, fps, idx * 6),
    );
  });
}

function layoutBentoOutroOrPrimitives(
  scene: Extract<SceneSpec, { template: 'feature-bento' | 'outro-cta' | 'composed-primitives' }>,
  padX: number,
  isPortrait: boolean,
  localFrame: number,
  fps: number,
  entranceProgress: number,
  add: AddStageLayerFn,
): void {
  if (scene.template === 'feature-bento') {
    layoutFeatureBento(scene, padX, isPortrait, localFrame, fps, entranceProgress, add);
    return;
  }
  if (scene.template === 'outro-cta') {
    const p = scene.props;
    add(`${scene.id}:headline`, 'headline', `CTA "${p.headline}"`, { x: padX, y: 0.25, w: 1 - padX * 2, h: 0.18 }, p.headline, isPortrait ? 56 : 68, false, entranceProgress);
    add(`${scene.id}:url`, 'cta', `URL "${p.url}"`, { x: padX, y: 0.47, w: isPortrait ? 0.80 : 0.44, h: 0.10 }, p.url, 36, true, entranceProgress);
    if (p.installCommand) {
      add(`${scene.id}:install`, 'terminal', `Install "${p.installCommand}"`, { x: padX, y: 0.60, w: isPortrait ? 0.84 : 0.54, h: 0.09 }, p.installCommand, 28, true, entranceProgress);
    }
    return;
  }
  const p = scene.props;
  let cy = 0.11;
  if (p.heading) {
    add(`${scene.id}:heading`, 'headline', `Heading "${p.heading}"`, { x: padX, y: cy, w: 1 - padX * 2, h: 0.10 }, p.heading, 46, false, entranceProgress);
    cy += 0.13;
  }
  const stepH = Math.min(0.18, 0.62 / Math.max(1, p.nodes.length));
  p.nodes.forEach((node, idx) => {
    add(`${scene.id}:node-${node.id}`, 'primitive', `${node.kind}#${node.id}`, { x: padX, y: cy + idx * (stepH + 0.015), w: 1 - padX * 2, h: stepH }, describePrimitiveNodeText(node), 28, node.kind === 'code', entranceProgress);
  });
}

function buildActiveCaptionLayer(
  sceneId: string,
  sceneTiming: ComputedTimeline['scenes'][number],
  timeMs: number,
  isPortrait: boolean,
  add: AddStageLayerFn,
): ComputedLayerBox | undefined {
  if (!sceneTiming.captionText) {
    return undefined;
  }
  const cues = splitCaptionIntoPhraseCues(sceneTiming.captionText, sceneTiming.startMs, sceneTiming.endMs, isPortrait ? 40 : 58);
  const active = cues.find((c) => timeMs >= c.startMs && timeMs < c.endMs) ?? cues[cues.length - 1];
  if (!active) {
    return undefined;
  }
  const capW = isPortrait ? 0.84 : 0.72;
  return add(`${sceneId}:caption`, 'caption', `Caption "${active.text.slice(0, 40)}"`, { x: (1 - capW) / 2, y: isPortrait ? 0.775 : 0.825, w: capW, h: 0.115 }, active.text, isPortrait ? 26 : 28, false, 1);
}

export function computeStageLayout(
  project: ReelProject,
  timeMs: number,
  aspect: AspectRatio = project.defaultAspect,
): ComputedStageFrame {
  const timeline = computeTimeline(project);
  const sceneTiming = findSceneAtTime(timeline, timeMs);
  const scene = sceneTiming.scene;
  const { width: refWidth, height: refHeight } = ASPECT_DIMENSIONS[aspect];
  const isPortrait = aspect === '9:16';
  const localTimeMs = clamp(timeMs - sceneTiming.startMs, 0, sceneTiming.durationMs);
  const localFrame = Math.round((localTimeMs / 1000) * project.fps);
  const entranceProgress = spring(localFrame, project.fps);
  const exitOpacity = scene.transitionOut === 'cut' || scene.transitionDurationMs <= 0
    ? 1
    : clamp((sceneTiming.durationMs - localTimeMs) / scene.transitionDurationMs, 0.15, 1);

  const layers: ComputedLayerBox[] = [];
  let focalStageRect: NormalizedRect | undefined;
  const padX = isPortrait ? 0.075 : 0.07;

  const add: AddStageLayerFn = (id, kind, label, bounds, text, fontPx = 34, mono = false, op = 1) => {
    const layer: ComputedLayerBox = {
      id,
      kind,
      label,
      bounds,
      ...(text ? {
        text,
        overflowRatio: estimateOverflow(text, Math.max(40, bounds.w * refWidth - 36), Math.max(24, bounds.h * refHeight - 24), fontPx, mono),
      } : {}),
      opacity: clamp(op * exitOpacity, 0, 1),
    };
    layers.push(layer);
    return layer;
  };

  if (scene.template === 'title-hook') {
    layoutTitleHook(scene, padX, isPortrait, entranceProgress, add);
  } else if (scene.template === 'browser-spotlight') {
    focalStageRect = layoutBrowserSpotlight(scene, padX, isPortrait, localFrame, project.fps, entranceProgress, add);
  } else if (scene.template === 'terminal-typing' || scene.template === 'code-diff') {
    layoutTerminalAndDiff(scene, padX, isPortrait, entranceProgress, add);
  } else {
    layoutBentoOutroOrPrimitives(scene, padX, isPortrait, localFrame, project.fps, entranceProgress, add);
  }

  const captionLayer = buildActiveCaptionLayer(scene.id, sceneTiming, timeMs, isPortrait, add);

  return {
    aspect,
    refWidth,
    refHeight,
    timeMs,
    localTimeMs,
    sceneTiming,
    scene,
    theme: project.theme,
    entranceProgress,
    exitOpacity,
    layers,
    focalStageRect,
    captionLayer,
  };
}

export function hitTestStageAtTime(
  project: ReelProject,
  timeMs: number,
  aspect: AspectRatio,
  selection: NormalizedRect,
): HitLayer[] {
  const frame = computeStageLayout(project, timeMs, aspect);
  const selArea = Math.max(1e-6, selection.w * selection.h);
  const hits: HitLayer[] = [];
  for (const l of frame.layers) {
    const inter = rectIntersectionArea(selection, l.bounds);
    const layerArea = Math.max(1e-6, l.bounds.w * l.bounds.h);
    const overlapRatio = clamp(Math.max(inter / selArea, inter / layerArea), 0, 1);
    if (inter > 0.0002 || (
      selection.x >= l.bounds.x && selection.x <= l.bounds.x + l.bounds.w &&
      selection.y >= l.bounds.y && selection.y <= l.bounds.y + l.bounds.h
    )) {
      hits.push({
        id: l.id,
        kind: l.kind,
        label: l.label,
        bounds: l.bounds,
        overlapRatio: Number(Math.max(overlapRatio, 0.05).toFixed(3)),
      });
    }
  }
  return hits.sort((a, b) => {
    const scoreA = a.overlapRatio / Math.pow(a.bounds.w * a.bounds.h + 0.02, 0.35);
    const scoreB = b.overlapRatio / Math.pow(b.bounds.w * b.bounds.h + 0.02, 0.35);
    return scoreB - scoreA;
  });
}

export function formatPinDraftToken(pin: Pick<Pin4D, 'id' | 'reelId' | 'revision' | 'sceneId' | 'timeMs' | 'rangeEndMs' | 'aspect' | 'rect' | 'hitLayers'>): string {
  const timePart = pin.rangeEndMs && pin.rangeEndMs > pin.timeMs + 80
    ? `${formatTimecode(pin.timeMs)}-${formatTimecode(pin.rangeEndMs)}`
    : formatTimecode(pin.timeMs);
  const rectPart = `[${Math.round(pin.rect.x * 100)}%,${Math.round(pin.rect.y * 100)}%,${Math.round(pin.rect.w * 100)}%,${Math.round(pin.rect.h * 100)}%]`;
  return `@video-pin(${pin.id} · reel=${pin.reelId} · rev${pin.revision} · ${pin.sceneId} @ ${timePart} · ${pin.aspect} · rect=${rectPart} · hit=${pin.hitLayers[0]?.id ?? 'stage'}) `;
}

function collectSceneAssetAndPaceFindings(
  sc: ComputedTimeline['scenes'][number],
  assetIds: ReadonlySet<string>,
  defaultAspect: AspectRatio,
  findings: FrameLintFinding[],
): void {
  const scene = sc.scene;
  if (scene.template === 'browser-spotlight' && scene.props.assetId && !assetIds.has(scene.props.assetId)) {
    findings.push({
      id: `${scene.id}:missing-asset`,
      severity: 'error',
      code: 'MISSING_ASSET',
      sceneId: scene.id,
      aspect: defaultAspect,
      timeMs: sc.startMs,
      message: `Scene "${scene.title}" references missing image asset "${scene.props.assetId}".`,
      suggestion: 'Import the screenshot asset first or clear assetId to use the Studio mockup.',
    });
  }
  if (scene.template === 'composed-primitives') {
    for (const node of scene.props.nodes) {
      if (node.kind === 'image' && !assetIds.has(node.assetId)) {
        findings.push({
          id: `${scene.id}:missing-asset:${node.id}`,
          severity: 'error',
          code: 'MISSING_ASSET',
          sceneId: scene.id,
          aspect: defaultAspect,
          timeMs: sc.startMs,
          layerId: `${scene.id}:node-${node.id}`,
          message: `Primitive image "${node.id}" references missing asset "${node.assetId}".`,
          suggestion: 'Attach the asset first via video assets import.',
        });
      }
    }
  }
  if (sc.wpm > 225) {
    findings.push({
      id: `${scene.id}:pace`,
      severity: 'warning',
      code: 'PACE_TOO_FAST',
      sceneId: scene.id,
      aspect: defaultAspect,
      timeMs: sc.startMs,
      message: `Caption reading pace in "${scene.title}" is ${sc.wpm} WPM.`,
      suggestion: 'Shorten copy or increase scene durationMs so reading speed stays <= 190 WPM.',
    });
  }
}

function checkSingleLayerGeometry(
  layer: ComputedLayerBox,
  sceneId: string,
  aspect: AspectRatio,
  sampleTimeMs: number,
  maxBottom: number,
  focalStageRect: NormalizedRect | undefined,
  findings: FrameLintFinding[],
): void {
  if (layer.overflowRatio !== undefined && layer.overflowRatio > 1.05) {
    findings.push({
      id: `${sceneId}:${aspect}:overflow:${layer.id}`,
      severity: layer.overflowRatio > 1.35 ? 'error' : 'warning',
      code: 'TEXT_OVERFLOW',
      sceneId,
      aspect,
      timeMs: sampleTimeMs,
      layerId: layer.id,
      message: `Text in ${layer.label} overflows its box in ${aspect}.`,
      suggestion: 'Tighten copy or split into two scenes.',
    });
  }
  const outOfSafeZone =
    layer.bounds.x < 0.03 ||
    layer.bounds.x + layer.bounds.w > 0.97 ||
    layer.bounds.y < 0.04 ||
    layer.bounds.y + layer.bounds.h > maxBottom;
  if (outOfSafeZone) {
    findings.push({
      id: `${sceneId}:${aspect}:safezone:${layer.id}`,
      severity: 'warning',
      code: 'SAFE_ZONE_VIOLATION',
      sceneId,
      aspect,
      timeMs: sampleTimeMs,
      layerId: layer.id,
      message: `Layer ${layer.label} breaches the ${aspect} safe zone.`,
      suggestion: 'Keep elements inside safe title margins.',
    });
  }
  if (focalStageRect && (layer.kind === 'callout' || layer.kind === 'caption')) {
    const inter = rectIntersectionArea(layer.bounds, focalStageRect);
    const fArea = Math.max(1e-6, focalStageRect.w * focalStageRect.h);
    if (inter / fArea > 0.12) {
      findings.push({
        id: `${sceneId}:${aspect}:collision:${layer.id}`,
        severity: 'error',
        code: 'FOCAL_COLLISION',
        sceneId,
        aspect,
        timeMs: sampleTimeMs,
        layerId: layer.id,
        message: `${layer.label} overlaps the spotlight focusRect in ${aspect}.`,
        suggestion: 'Set calloutPlacement to "auto" or an opposite quadrant.',
      });
    }
  }
}

function collectLayerGeometryFindings(
  sceneId: string,
  aspect: AspectRatio,
  sampleTimeMs: number,
  frame: ComputedStageFrame,
  findings: FrameLintFinding[],
): void {
  const maxBottom = aspect === '9:16' ? 0.905 : 0.955;
  for (const layer of frame.layers) {
    checkSingleLayerGeometry(layer, sceneId, aspect, sampleTimeMs, maxBottom, frame.focalStageRect, findings);
  }
}

export function inspectFrames(project: ReelProject, aspects: readonly AspectRatio[] = project.targets): FrameLintReport {
  const timeline = computeTimeline(project);
  const assetIds = new Set(project.assets.map((a) => a.id));
  const findings: FrameLintFinding[] = [];
  let checkedFrames = 0;

  for (const sc of timeline.scenes) {
    collectSceneAssetAndPaceFindings(sc, assetIds, project.defaultAspect, findings);
    const sampleTimeMs = sc.startMs + Math.round(sc.durationMs * 0.7);
    for (const aspect of aspects) {
      const frame = computeStageLayout(project, sampleTimeMs, aspect);
      checkedFrames += 1;
      collectLayerGeometryFindings(sc.scene.id, aspect, sampleTimeMs, frame, findings);
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  return { ok: errorCount === 0, errorCount, warningCount, checkedFrames, findings };
}
