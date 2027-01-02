import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BaseDocument, IDocumentDatabase, PluginContextV3 } from '@kb-labs/sdk';
import {
  DEFAULT_VIDEO_PLUGIN_SETTINGS,
  ExportRecordSchema,
  ReelProjectSchema,
  SceneSpecSchema,
  VIDEO_COLLECTIONS,
  VIDEO_PROJECT_SCHEMA,
  computeTimeline,
  findSceneAtTime,
  formatPinDraftToken,
  generateSrt,
  hitTestStageAtTime,
  inspectFrames,
  type AspectRatio,
  type AssetRecord,
  type AudioConfig,
  type ExportRecord,
  type NormalizedRect,
  type Pin4D,
  type ReelProject,
  type SceneSpec,
  type ScriptBeat,
  type ThemeMode,
  type VideoPluginSettings,
} from '../contracts/index.js';

export class VideoProductError extends Error {
  readonly code: string;
  readonly hint: string;
  readonly statusCode: number;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    hint: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VideoProductError';
    this.code = code;
    this.hint = hint;
    this.statusCode = statusCode;
    this.httpStatus = statusCode;
    this.details = details;
  }
}

interface ReelDoc extends BaseDocument {
  docKey: string;
  tenantId: string;
  projectId: string;
  reelId: string;
  project: ReelProject;
}

interface RevisionDoc extends BaseDocument {
  docKey: string;
  tenantId: string;
  projectId: string;
  reelId: string;
  revision: number;
  project: ReelProject;
}

interface ExportDoc extends BaseDocument {
  docKey: string;
  tenantId: string;
  projectId: string;
  reelId: string;
  exportId: string;
  record: ExportRecord;
}

// In-process fallback store strictly for standalone CLI unit tests without bound documentDatabase
const memoryFallback = {
  reels: new Map<string, ReelProject>(),
  revisions: new Map<string, ReelProject>(),
  exports: new Map<string, ExportRecord>(),
};

const inProcessLocks = new Map<string, Promise<unknown>>();

async function withScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const chain = prev.then(() => gate, () => gate);
  inProcessLocks.set(key, chain);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (inProcessLocks.get(key) === chain) {
      inProcessLocks.delete(key);
    }
  }
}

const REEL_ID_RE = /^[a-z0-9][a-z0-9-_]{0,79}$/;
const FORBIDDEN_LOCAL_PATH_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.kb\/v2(?:\/|$)/i,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
  /secret-state\.json/i,
  /auth-token/i,
];

function detectMagicMime(buf: Buffer): AssetRecord['mimeType'] | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (buf.length >= 3 && (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0))) {
    return 'audio/mpeg';
  }
  return null;
}

export interface VideoExecutionScope {
  tenantId: string;
  projectId: string;
  mode: 'local' | 'secured';
  cwd: string;
  db?: IDocumentDatabase;
  settings: VideoPluginSettings;
}

export function resolveVideoScope(
  ctx: Pick<PluginContextV3, 'tenantId' | 'cwd' | 'platform' | 'caller'> & {
    mode?: 'local' | 'secured';
    runtimeMode?: 'local' | 'secured';
    projectId?: string;
    hostContext?: { securedMode?: boolean };
  },
  rawConfig?: Partial<VideoPluginSettings>,
): VideoExecutionScope {
  const isSecured =
    ctx.mode === 'secured' ||
    ctx.runtimeMode === 'secured' ||
    ctx.hostContext?.securedMode === true ||
    process.env.KB_SECURED_MODE === 'true';
  const mode = isSecured ? 'secured' : 'local';
  const tenantId = (ctx.caller?.tenantId ?? ctx.tenantId ?? 'local').trim() || 'local';
  const projectId = (ctx.caller?.projectId ?? ctx.projectId ?? 'default').trim() || 'default';
  const envEngineUrl = process.env.AGENT_REEL_URL?.trim();
  const settings: VideoPluginSettings = {
    ...DEFAULT_VIDEO_PLUGIN_SETTINGS,
    ...(rawConfig ?? {}),
    ...(envEngineUrl ? { engineUrl: envEngineUrl } : {}),
  };
  return {
    tenantId,
    projectId,
    mode,
    cwd: ctx.cwd ?? process.cwd(),
    db: ctx.platform?.documentDatabase,
    settings,
  };
}

export function engineNamespaceForScope(scope: Pick<VideoExecutionScope, 'tenantId' | 'projectId'>): string {
  return `${scope.tenantId}::${scope.projectId}`;
}

const ALLOWED_ENGINE_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', 'agent-reel']);

export function validateEngineBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid agent-reel engine URL: ${rawUrl}`,
      'Use an allowlisted http(s) loopback or agent-reel URL without credentials, query, or hash.',
      400,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Unsupported engine URL protocol: ${parsed.protocol}`,
      'Use http:// or https:// for agent-reel.',
      400,
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Engine URL must not contain credentials, query parameters, or fragments.',
      'Set engineUrl to http://127.0.0.1:47822 (or http://agent-reel:47822).',
      400,
    );
  }
  if (!ALLOWED_ENGINE_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      `Disallowed engine hostname "${parsed.hostname}".`,
      'Only loopback (127.0.0.1, localhost, [::1]) and agent-reel hosts are allowed.',
      403,
    );
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function validateDirectStreamUrl(rawMediaUrl: unknown, validatedBaseUrl: string): string | undefined {
  if (typeof rawMediaUrl !== 'string' || !rawMediaUrl.trim()) {
    return undefined;
  }
  try {
    const media = new URL(rawMediaUrl);
    const base = new URL(validatedBaseUrl);
    if ((media.protocol === 'http:' || media.protocol === 'https:') && media.origin === base.origin) {
      return media.toString();
    }
  } catch {
    // Ignore malformed engine mediaUrl
  }
  return undefined;
}

function resolveEngineAuthToken(mode: 'local' | 'secured'): string | null {
  const envTok = process.env.AGENT_REEL_TOKEN?.trim();
  if (envTok) {return envTok;}
  if (mode === 'secured') {
    return null;
  }
  const tokPath = path.join(os.homedir(), '.agent-reel', 'auth-token');
  if (existsSync(tokPath)) {
    try {
      const val = readFileSync(tokPath, 'utf8').trim();
      return val || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function buildStarterStoryboard(title: string, brief: string): {
  script: ScriptBeat[];
  scenes: SceneSpec[];
} {
  return {
    script: [
      { id: 'beat-1', sceneId: 's1-hook', text: `${title} — ${brief.slice(0, 96)}` },
      { id: 'beat-2', sceneId: 's2-spotlight', text: 'Direct visual spotlight on the workflow that matters.' },
      { id: 'beat-3', sceneId: 's3-cli', text: 'One deterministic command from zero to running stand.' },
      { id: 'beat-4', sceneId: 's4-outro', text: 'Ready to ship across Local and Secured modes.' },
    ],
    scenes: [
      SceneSpecSchema.parse({
        id: 's1-hook',
        title: 'Release Hook',
        template: 'title-hook',
        props: {
          badge: 'KB LABS RELEASE',
          headline: title,
          subheadline: brief.slice(0, 160),
        },
      }),
      SceneSpecSchema.parse({
        id: 's2-spotlight',
        title: 'Studio Spotlight',
        template: 'browser-spotlight',
        props: {
          windowTitle: 'KB Labs Studio',
          urlHint: '/p/video',
          focusRect: { x: 0.14, y: 0.30, w: 0.72, h: 0.38 },
          zoomScale: 1.28,
          calloutTitle: 'Agents-First Direction',
          calloutBody: 'Pin any frame region, describe the adjustment, and review in seconds.',
          calloutPlacement: 'auto',
        },
      }),
      SceneSpecSchema.parse({
        id: 's3-cli',
        title: 'CLI Verification',
        template: 'terminal-typing',
        props: {
          title: 'Terminal — zsh',
          promptSymbol: '$',
          command: 'kb-create install --mode secured',
          outputLines: [
            '✓ Gateway, Studio V2 & RBAC configured',
            '✓ Project runtime healthy',
          ],
          highlightLine: 0,
        },
      }),
      SceneSpecSchema.parse({
        id: 's4-outro',
        title: 'Outro & CTA',
        template: 'outro-cta',
        props: {
          headline: title,
          url: 'kblabs.ru',
          installCommand: 'npx kb-create@latest',
        },
      }),
    ],
  };
}

function validateReelId(id: string): string {
  const trimmed = id.trim();
  if (!REEL_ID_RE.test(trimmed)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid reel ID "${id}".`,
      'Use lowercase letters, digits, hyphens, and underscores (1-80 chars).',
      400,
    );
  }
  return trimmed;
}

function parseWithCatalogError<T>(fn: () => T, hint: string): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof VideoProductError) {throw err;}
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      err instanceof Error ? err.message : 'Invalid video schema input.',
      hint,
      400,
    );
  }
}

const initializedDbs = new WeakSet<object>();

async function ensureVideoCollections(db: IDocumentDatabase): Promise<void> {
  if (initializedDbs.has(db)) {
    return;
  }
  const maybeEnsure = (db as { ensureCollection?: (name: string) => Promise<void> }).ensureCollection;
  if (typeof maybeEnsure === 'function') {
    await maybeEnsure.call(db, VIDEO_COLLECTIONS.REELS);
    await maybeEnsure.call(db, VIDEO_COLLECTIONS.REVISIONS);
    await maybeEnsure.call(db, VIDEO_COLLECTIONS.EXPORTS);
  }
  initializedDbs.add(db);
}

// ─── Storage Operations (IDocumentDatabase primary, scoped by tenantId+projectId) ─

async function saveReelAndRevision(scope: VideoExecutionScope, project: ReelProject, storeRevision = true): Promise<void> {
  const reelKey = `${scope.tenantId}::${scope.projectId}::${project.id}`;
  const revKey = `${reelKey}::rev::${project.revision}`;

  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const existing = (await scope.db.find<ReelDoc>(VIDEO_COLLECTIONS.REELS, { docKey: reelKey }, { limit: 1 }))[0];
    if (existing) {
      await scope.db.updateById<ReelDoc>(VIDEO_COLLECTIONS.REELS, existing.id, { $set: { project } });
    } else {
      await scope.db.insertOne<ReelDoc>(VIDEO_COLLECTIONS.REELS, {
        docKey: reelKey,
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        reelId: project.id,
        project,
      } as Omit<ReelDoc, 'id' | 'createdAt' | 'updatedAt'>);
    }
    if (storeRevision) {
      const existingRev = (await scope.db.find<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, { docKey: revKey }, { limit: 1 }))[0];
      if (existingRev) {
        await scope.db.updateById<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, existingRev.id, { $set: { project } });
      } else {
        await scope.db.insertOne<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, {
          docKey: revKey,
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          reelId: project.id,
          revision: project.revision,
          project,
        } as Omit<RevisionDoc, 'id' | 'createdAt' | 'updatedAt'>);
      }
    }
  } else {
    memoryFallback.reels.set(reelKey, project);
    if (storeRevision) {
      memoryFallback.revisions.set(revKey, project);
    }
  }
}

export async function listProjectReels(scope: VideoExecutionScope): Promise<ReelProject[]> {
  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const docs = await scope.db.find<ReelDoc>(VIDEO_COLLECTIONS.REELS, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
    });
    return docs.map((d) => d.project).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  const prefix = `${scope.tenantId}::${scope.projectId}::`;
  const out: ReelProject[] = [];
  for (const [k, v] of memoryFallback.reels.entries()) {
    if (k.startsWith(prefix)) {out.push(v);}
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getProjectReel(scope: VideoExecutionScope, reelId: string, revision?: number): Promise<ReelProject> {
  const validId = validateReelId(reelId);
  const reelKey = `${scope.tenantId}::${scope.projectId}::${validId}`;
  if (revision !== undefined) {
    const revKey = `${reelKey}::rev::${revision}`;
    if (scope.db) {
      await ensureVideoCollections(scope.db);
      const doc = (await scope.db.find<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, { docKey: revKey }, { limit: 1 }))[0];
      if (!doc) {
        throw new VideoProductError(
          'KB_RUNTIME_RESOURCE_NOT_FOUND',
          `Reel "${validId}" revision #${revision} was not found.`,
          'List available revisions with kb video project get --id <id>.',
          404,
        );
      }
      return doc.project;
    }
    const mem = memoryFallback.revisions.get(revKey);
    if (!mem) {
      throw new VideoProductError('KB_RUNTIME_RESOURCE_NOT_FOUND', `Reel "${validId}" rev #${revision} not found.`, 'Check revision number.', 404);
    }
    return mem;
  }

  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const doc = (await scope.db.find<ReelDoc>(VIDEO_COLLECTIONS.REELS, { docKey: reelKey }, { limit: 1 }))[0];
    if (!doc) {
      throw new VideoProductError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Reel "${validId}" was not found in this project.`,
        'Create a reel first with kb video project create --id <slug>.',
        404,
      );
    }
    return doc.project;
  }
  const mem = memoryFallback.reels.get(reelKey);
  if (!mem) {
    throw new VideoProductError('KB_RUNTIME_RESOURCE_NOT_FOUND', `Reel "${validId}" was not found in this project.`, 'Create a reel first.', 404);
  }
  return mem;
}

export async function listReelRevisions(scope: VideoExecutionScope, reelId: string): Promise<number[]> {
  const validId = validateReelId(reelId);
  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const docs = await scope.db.find<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      reelId: validId,
    });
    return docs.map((d) => d.revision).sort((a, b) => b - a);
  }
  const prefix = `${scope.tenantId}::${scope.projectId}::${validId}::rev::`;
  const revs: number[] = [];
  for (const k of memoryFallback.revisions.keys()) {
    if (k.startsWith(prefix)) {
      revs.push(Number(k.slice(prefix.length)));
    }
  }
  return revs.sort((a, b) => b - a);
}

export async function createProjectReel(
  scope: VideoExecutionScope,
  input: {
    id: string;
    title: string;
    brief: string;
    fps?: 30 | 60;
    defaultAspect?: AspectRatio;
    targets?: AspectRatio[];
    theme?: ThemeMode;
    script?: ScriptBeat[];
    scenes?: unknown[];
    audio?: Partial<AudioConfig>;
  },
): Promise<ReelProject> {
  const validId = validateReelId(input.id);
  const lockKey = `${scope.tenantId}::${scope.projectId}::${validId}`;
  return withScopeLock(lockKey, async () => {
    let exists = false;
    try {
      await getProjectReel(scope, validId);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      throw new VideoProductError(
        'VIDEO_ALREADY_EXISTS',
        `Reel "${validId}" already exists in this project.`,
        'Choose a distinct slug or patch the existing reel.',
        409,
      );
    }

    const now = new Date().toISOString();
    const starter = buildStarterStoryboard(input.title.trim() || validId, input.brief.trim() || input.title);
    const project = parseWithCatalogError(
      () => ReelProjectSchema.parse({
        schema: VIDEO_PROJECT_SCHEMA,
        id: validId,
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        title: input.title.trim(),
        brief: input.brief.trim() || input.title.trim(),
        fps: input.fps ?? scope.settings.defaultFps,
        defaultAspect: input.defaultAspect ?? scope.settings.defaultAspect,
        targets: input.targets ?? ['16:9', '9:16'],
        theme: input.theme ?? scope.settings.defaultTheme,
        script: input.script ?? starter.script,
        scenes: input.scenes && input.scenes.length > 0 ? input.scenes : starter.scenes,
        assets: [],
        audio: input.audio ?? {
          bgm: {
            enabled: true,
            preset: scope.settings.defaultBgmPreset,
            volumeDb: -12,
            bpm: 116,
            fadeInMs: 400,
            fadeOutMs: 900,
            autoDuckingDb: -14,
          },
          voiceoverEnabled: false,
        },
        pins: [],
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }),
      'Verify scene templates (title-hook, browser-spotlight, terminal-typing, code-diff, feature-bento, outro-cta, composed-primitives); raw HTML is not allowed.',
    );

    await saveReelAndRevision(scope, project, true);
    return project;
  });
}

async function mutateProjectReel(
  scope: VideoExecutionScope,
  reelId: string,
  mutator: (curr: ReelProject) => ReelProject,
  options: { expectedRevision?: number; bumpRevision?: boolean } = {},
): Promise<ReelProject> {
  const validId = validateReelId(reelId);
  const lockKey = `${scope.tenantId}::${scope.projectId}::${validId}`;
  return withScopeLock(lockKey, async () => {
    const current = await getProjectReel(scope, validId);
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      throw new VideoProductError(
        'VIDEO_REVISION_CONFLICT',
        `Revision conflict on "${validId}": expected rev #${options.expectedRevision}, current is rev #${current.revision}.`,
        'Fetch the latest reel revision and reapply your change.',
        409,
        { currentRevision: current.revision },
      );
    }
    const next = mutator(structuredClone(current));
    const bump = options.bumpRevision !== false;
    const validated = parseWithCatalogError(
      () => ReelProjectSchema.parse({
        ...next,
        id: current.id,
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        revision: bump ? current.revision + 1 : current.revision,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
      }),
      'Ensure patched scenes and script beats conform to kb.video-project/1.',
    );
    await saveReelAndRevision(scope, validated, bump);
    return validated;
  });
}

export async function updateReelScript(
  scope: VideoExecutionScope,
  reelId: string,
  script: ScriptBeat[],
  syncCaptions = true,
  expectedRevision?: number,
): Promise<ReelProject> {
  return mutateProjectReel(
    scope,
    reelId,
    (curr) => {
      const byScene = new Map(script.map((b) => [b.sceneId, b.text]));
      const scenes = syncCaptions
        ? curr.scenes.map((sc) => (byScene.has(sc.id) ? { ...sc, caption: byScene.get(sc.id) } : sc))
        : curr.scenes;
      return { ...curr, script, scenes };
    },
    { expectedRevision },
  );
}

function applySceneUpsert(scenes: SceneSpec[], upsert: { scene: unknown; index?: number }): SceneSpec[] {
  const parsed = parseWithCatalogError(
    () => SceneSpecSchema.parse(upsert.scene),
    'Invalid scene payload.',
  );
  const next = [...scenes];
  const idx = next.findIndex((s) => s.id === parsed.id);
  if (idx >= 0) {
    next[idx] = parsed;
  } else if (upsert.index !== undefined) {
    const pos = Math.max(0, Math.min(next.length, upsert.index));
    next.splice(pos, 0, parsed);
  } else {
    next.push(parsed);
  }
  return next;
}

function applySceneReorder(scenes: SceneSpec[], orderedIds: string[]): SceneSpec[] {
  const byId = new Map(scenes.map((s) => [s.id, s]));
  const next: SceneSpec[] = [];
  for (const id of orderedIds) {
    const hit = byId.get(id);
    if (hit) {
      next.push(hit);
      byId.delete(id);
    }
  }
  for (const rem of byId.values()) {
    next.push(rem);
  }
  return next;
}

export async function patchReelStoryboard(
  scope: VideoExecutionScope,
  reelId: string,
  patch: {
    replaceScenes?: unknown[];
    upsertScene?: { scene: unknown; index?: number };
    removeSceneId?: string;
    reorderSceneIds?: string[];
    theme?: ThemeMode;
    title?: string;
    brief?: string;
  },
  expectedRevision?: number,
): Promise<ReelProject> {
  return mutateProjectReel(
    scope,
    reelId,
    (curr) => {
      let scenes = patch.replaceScenes && patch.replaceScenes.length > 0
        ? patch.replaceScenes.map((s) => parseWithCatalogError(
            () => SceneSpecSchema.parse(s),
            'Unknown or malformed scene template; raw HTML is forbidden.',
          ))
        : [...curr.scenes];
      if (patch.upsertScene) {
        scenes = applySceneUpsert(scenes, patch.upsertScene);
      }
      if (patch.removeSceneId) {
        scenes = scenes.filter((s) => s.id !== patch.removeSceneId);
        if (scenes.length === 0) {
          throw new VideoProductError(
            'KB_RUNTIME_INPUT_INVALID',
            'Cannot remove the last remaining scene of a reel.',
            'Add a replacement scene before removing this one.',
            400,
          );
        }
      }
      if (patch.reorderSceneIds && patch.reorderSceneIds.length > 0) {
        scenes = applySceneReorder(scenes, patch.reorderSceneIds);
      }
      return {
        ...curr,
        ...(patch.title ? { title: patch.title.trim() } : {}),
        ...(patch.brief ? { brief: patch.brief.trim() } : {}),
        ...(patch.theme ? { theme: patch.theme } : {}),
        scenes,
      };
    },
    { expectedRevision },
  );
}

export async function configureReelAudio(
  scope: VideoExecutionScope,
  reelId: string,
  audioPatch: Partial<AudioConfig['bgm']> & { voiceoverEnabled?: boolean },
  expectedRevision?: number,
): Promise<ReelProject> {
  return mutateProjectReel(
    scope,
    reelId,
    (curr) => {
      const { voiceoverEnabled, ...bgm } = audioPatch;
      return {
        ...curr,
        audio: {
          bgm: { ...curr.audio.bgm, ...bgm },
          voiceoverEnabled: voiceoverEnabled ?? curr.audio.voiceoverEnabled,
        },
      };
    },
    { expectedRevision },
  );
}

export async function rollbackProjectReel(
  scope: VideoExecutionScope,
  reelId: string,
  targetRevision: number,
): Promise<ReelProject> {
  const snapshot = await getProjectReel(scope, reelId, targetRevision);
  return mutateProjectReel(scope, reelId, (curr) => ({
    ...snapshot,
    pins: curr.pins,
  }));
}

export async function deleteProjectReel(scope: VideoExecutionScope, reelId: string): Promise<void> {
  const validId = validateReelId(reelId);
  const reelKey = `${scope.tenantId}::${scope.projectId}::${validId}`;
  await withScopeLock(reelKey, async () => {
    await getProjectReel(scope, validId);

    if (scope.db) {
      await ensureVideoCollections(scope.db);
      await scope.db.deleteMany<ReelDoc>(VIDEO_COLLECTIONS.REELS, { docKey: reelKey });
      await scope.db.deleteMany<RevisionDoc>(VIDEO_COLLECTIONS.REVISIONS, {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        reelId: validId,
      });
      await scope.db.deleteMany<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, {
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        reelId: validId,
      });
    } else {
      memoryFallback.reels.delete(reelKey);
      const revPrefix = `${reelKey}::rev::`;
      for (const k of memoryFallback.revisions.keys()) {
        if (k.startsWith(revPrefix)) {memoryFallback.revisions.delete(k);}
      }
      const expPrefix = `${reelKey}::exp::`;
      for (const k of memoryFallback.exports.keys()) {
        if (k.startsWith(expPrefix)) {memoryFallback.exports.delete(k);}
      }
    }
  });
}

function readValidatedLocalAssetBytes(
  scope: VideoExecutionScope,
  localFilePath: string,
  allowedLocalRoots?: readonly string[],
): Buffer {
  if (scope.mode === 'secured') {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      'Local host filesystem path imports are disabled in secured mode.',
      'Upload base64 media bytes instead of passing a server file path.',
      403,
    );
  }
  let canonical: string;
  try {
    canonical = realpathSync(path.resolve(scope.cwd, localFilePath));
  } catch {
    throw new VideoProductError(
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
      `Local asset file not found: ${localFilePath}`,
      'Check the file path inside the workspace or AgentDesk captures.',
      404,
    );
  }
  const normalized = canonical.replace(/\\/g, '/');
  if (FORBIDDEN_LOCAL_PATH_PATTERNS.some((re) => re.test(normalized))) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      'Importing sensitive dotfiles, keys, or secret state paths is forbidden.',
      'Select a PNG/JPEG/WebP/WAV/MP3 media file inside the project or AgentDesk directory.',
      403,
    );
  }
  const roots = allowedLocalRoots ?? [scope.cwd, path.join(os.homedir(), '.agent-desk')];
  const allowed = roots.some((root) => {
    try {
      const realRoot = realpathSync(root);
      return canonical === realRoot || canonical.startsWith(`${realRoot}${path.sep}`);
    } catch {
      return false;
    }
  });
  if (!allowed) {
    throw new VideoProductError(
      'KB_AUTH_FORBIDDEN',
      'Asset path is outside the project workspace and AgentDesk capture directories.',
      'Copy the media file into the project workspace before importing.',
      403,
    );
  }
  const st = statSync(canonical);
  if (!st.isFile() || st.size > 10 * 1024 * 1024) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Asset file must be a regular file <= 10 MB.',
      'Compress oversized captures before attaching.',
      400,
    );
  }
  return readFileSync(canonical);
}

const MIME_EXTENSIONS: Record<AssetRecord['mimeType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
};

export async function importReelAsset(
  scope: VideoExecutionScope,
  reelId: string,
  input: {
    id?: string;
    label: string;
    base64Data?: string;
    localFilePath?: string;
    focusRect?: NormalizedRect;
    allowedLocalRoots?: readonly string[];
  },
): Promise<{ reel: ReelProject; asset: AssetRecord }> {
  let rawBytes: Buffer;
  if (input.base64Data) {
    const stripped = input.base64Data.replace(/^data:[^;]+;base64,/, '');
    if (stripped.length > 14 * 1024 * 1024) {
      throw new VideoProductError(
        'KB_RUNTIME_INPUT_INVALID',
        'Base64 asset payload exceeds the 10 MB limit.',
        'Compress oversized captures before importing.',
        400,
      );
    }
    rawBytes = Buffer.from(stripped, 'base64');
    if (rawBytes.length > 10 * 1024 * 1024) {
      throw new VideoProductError(
        'KB_RUNTIME_INPUT_INVALID',
        'Decoded asset bytes exceed the 10 MB limit.',
        'Compress oversized captures before importing.',
        400,
      );
    }
  } else if (input.localFilePath) {
    rawBytes = readValidatedLocalAssetBytes(scope, input.localFilePath, input.allowedLocalRoots);
  } else {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Asset import requires either base64Data or localFilePath.',
      'Pass base64Data (PNG/JPEG/WebP/WAV/MP3).',
      400,
    );
  }

  const mimeType = detectMagicMime(rawBytes);
  if (!mimeType) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      'Unsupported or corrupted media bytes.',
      'Only magic-verified PNG, JPEG, WebP, WAV, and MP3 files are accepted.',
      400,
    );
  }

  const sha256 = createHash('sha256').update(rawBytes).digest('hex');
  const ext = MIME_EXTENSIONS[mimeType];
  const assetId = input.id?.trim() || `asset-${sha256.slice(0, 10)}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(assetId)) {
    throw new VideoProductError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid asset ID "${assetId}".`,
      'Use alphanumeric characters, dots, underscores, or hyphens.',
      400,
    );
  }
  const kind: AssetRecord['kind'] = mimeType.startsWith('image/') ? 'image' : 'audio';
  const dataUrl = rawBytes.length <= 4 * 1024 * 1024
    ? `data:${mimeType};base64,${rawBytes.toString('base64')}`
    : undefined;

  const asset: AssetRecord = {
    id: assetId,
    kind,
    label: input.label.trim() || assetId,
    mimeType,
    fileName: `${assetId}.${ext}`,
    sha256,
    byteSize: rawBytes.length,
    ...(input.focusRect ? { focusRect: input.focusRect } : {}),
    ...(dataUrl ? { dataUrl } : {}),
  };

  const reel = await mutateProjectReel(scope, reelId, (curr) => ({
    ...curr,
    assets: [...curr.assets.filter((a) => a.id !== asset.id), asset],
  }));

  return { reel, asset };
}

export async function createReelPin(
  scope: VideoExecutionScope,
  reelId: string,
  input: {
    timeMs: number;
    rangeEndMs?: number;
    aspect?: AspectRatio;
    rect: NormalizedRect;
    note?: string;
    revision?: number;
  },
): Promise<{ reel: ReelProject; pin: Pin4D }> {
  const target = await getProjectReel(scope, reelId, input.revision);
  const aspect = input.aspect ?? target.defaultAspect;
  const timeline = computeTimeline(target);
  const sc = findSceneAtTime(timeline, input.timeMs);
  const hitLayers = hitTestStageAtTime(target, input.timeMs, aspect, input.rect);
  const pinId = `pin_${randomBytes(3).toString('hex')}`;
  const base = {
    id: pinId,
    reelId: target.id,
    revision: target.revision,
    createdAt: new Date().toISOString(),
    sceneId: sc.sceneId,
    timeMs: Math.round(input.timeMs),
    ...(input.rangeEndMs !== undefined ? { rangeEndMs: Math.round(input.rangeEndMs) } : {}),
    aspect,
    rect: input.rect,
    hitLayers,
    ...(input.note ? { note: input.note.trim() } : {}),
  };
  const pin: Pin4D = {
    ...base,
    draftToken: formatPinDraftToken(base),
  };
  const reel = await mutateProjectReel(
    scope,
    reelId,
    (curr) => ({ ...curr, pins: [pin, ...curr.pins].slice(0, 200) }),
    { bumpRevision: false },
  );
  return { reel, pin };
}

export async function inspectReelPin(
  scope: VideoExecutionScope,
  reelId: string,
  pinId: string,
): Promise<{ pin: Pin4D; scene?: SceneSpec }> {
  const reel = await getProjectReel(scope, reelId);
  const pin = reel.pins.find((p) => p.id === pinId);
  if (!pin) {
    throw new VideoProductError(
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
      `Pin "${pinId}" was not found on reel "${reelId}".`,
      'Create a pin from the video player stage first.',
      404,
    );
  }
  const revProject = await getProjectReel(scope, reelId, pin.revision);
  return {
    pin,
    scene: revProject.scenes.find((s) => s.id === pin.sceneId),
  };
}

// ─── `agent-reel` HTTP Bridge (`kb.agent-reel-api/1`) ───────────────────────

export async function probeVideoEngine(scope: VideoExecutionScope): Promise<{
  reachable: boolean;
  engineUrl: string;
  version?: string;
  authenticated: boolean;
}> {
  let engineUrl: string;
  try {
    engineUrl = validateEngineBaseUrl(scope.settings.engineUrl);
  } catch {
    return {
      reachable: false,
      engineUrl: scope.settings.engineUrl.replace(/\/$/, ''),
      authenticated: false,
    };
  }
  const token = resolveEngineAuthToken(scope.mode);
  try {
    const res = await fetch(`${engineUrl}/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { reachable: false, engineUrl, authenticated: Boolean(token) };
    }
    const json = await res.json() as { ok?: boolean; service?: string; schema?: string; version?: string };
    const isAgentReel = json.schema === 'kb.agent-reel-api/1' || json.service === 'agent-reel';
    return {
      reachable: Boolean(json.ok && isAgentReel),
      engineUrl,
      version: json.version,
      authenticated: Boolean(token),
    };
  } catch {
    return { reachable: false, engineUrl, authenticated: Boolean(token) };
  }
}

async function assertEngineOk(res: Response, step: string): Promise<void> {
  if (res.ok) {
    return;
  }
  throw new VideoProductError(
    'VIDEO_EXPORT_FAILED',
    `Failed to sync ${step} on agent-reel (HTTP ${res.status}).`,
    'Check agent-reel daemon logs and auth token configuration.',
    502,
  );
}

async function syncReelToEngine(
  scope: VideoExecutionScope,
  reel: ReelProject,
  baseUrl: string,
  token: string,
): Promise<void> {
  const ns = engineNamespaceForScope(scope);
  const headers = {
    Authorization: `Bearer ${token}`,
    'X-Reel-Namespace': ns,
    'Content-Type': 'application/json',
  };

  const getRes = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}`, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (getRes.status === 404) {
    const createRes = await fetch(`${baseUrl}/api/v1/reels`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        id: reel.id,
        title: reel.title,
        brief: reel.brief,
        fps: reel.fps,
        defaultAspect: reel.defaultAspect,
        targets: reel.targets,
        theme: reel.theme,
        script: reel.script,
        scenes: reel.scenes,
      }),
    });
    await assertEngineOk(createRes, 'reel creation');
  } else {
    await assertEngineOk(getRes, 'reel lookup');
    const scriptRes = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}/script`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ script: reel.script, syncCaptions: false }),
    });
    await assertEngineOk(scriptRes, 'script');
    const sbRes = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}/storyboard`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        title: reel.title,
        brief: reel.brief,
        theme: reel.theme,
        replaceScenes: reel.scenes,
      }),
    });
    await assertEngineOk(sbRes, 'storyboard');
  }

  // Sync embedded image & audio dataUrls and audio config
  for (const asset of reel.assets) {
    if (asset.dataUrl) {
      const assetRes = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}/assets`, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          id: asset.id,
          label: asset.label,
          base64Data: asset.dataUrl,
          focusRect: asset.focusRect,
          allowLocalPathImport: false,
        }),
      });
      await assertEngineOk(assetRes, `asset "${asset.id}"`);
    }
  }
  const audioRes = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}/audio`, {
    method: 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      ...reel.audio.bgm,
      voiceoverEnabled: reel.audio.voiceoverEnabled,
    }),
  });
  await assertEngineOk(audioRes, 'audio config');
}

async function saveExportDoc(scope: VideoExecutionScope, record: ExportRecord): Promise<void> {
  const docKey = `${scope.tenantId}::${scope.projectId}::${record.reelId}::exp::${record.id}`;
  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const existing = (await scope.db.find<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, { docKey }, { limit: 1 }))[0];
    if (existing) {
      await scope.db.updateById<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, existing.id, { $set: { record } });
    } else {
      await scope.db.insertOne<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, {
        docKey,
        tenantId: scope.tenantId,
        projectId: scope.projectId,
        reelId: record.reelId,
        exportId: record.id,
        record,
      } as Omit<ExportDoc, 'id' | 'createdAt' | 'updatedAt'>);
    }
  } else {
    memoryFallback.exports.set(docKey, record);
  }
}

export async function listReelExports(scope: VideoExecutionScope, reelId: string): Promise<ExportRecord[]> {
  const validId = validateReelId(reelId);
  if (scope.db) {
    await ensureVideoCollections(scope.db);
    const docs = await scope.db.find<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      reelId: validId,
    });
    return docs.map((d) => d.record).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  const prefix = `${scope.tenantId}::${scope.projectId}::${validId}::exp::`;
  const out: ExportRecord[] = [];
  for (const [k, v] of memoryFallback.exports.entries()) {
    if (k.startsWith(prefix)) {out.push(v);}
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function startReelExport(
  scope: VideoExecutionScope,
  reelId: string,
  options: { aspect?: AspectRatio; fps?: 30 | 60; scale?: 0.5 | 1; wait?: boolean } = {},
): Promise<ExportRecord> {
  const reel = await getProjectReel(scope, reelId);
  const baseUrl = validateEngineBaseUrl(scope.settings.engineUrl);
  const probe = await probeVideoEngine(scope);
  const token = resolveEngineAuthToken(scope.mode);
  if (!probe.reachable || !token) {
    throw new VideoProductError(
      'VIDEO_ENGINE_UNAVAILABLE',
      `Video rendering engine is offline at ${baseUrl}.`,
      'Live preview works without the engine. Start agent-reel-daemon to encode MP4 files.',
      503,
    );
  }

  await syncReelToEngine(scope, reel, baseUrl, token);
  const ns = engineNamespaceForScope(scope);
  const res = await fetch(`${baseUrl}/api/v1/reels/${encodeURIComponent(reel.id)}/exports`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(options.wait ? 120_000 : 15_000),
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Reel-Namespace': ns,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      aspect: options.aspect ?? reel.defaultAspect,
      fps: options.fps ?? reel.fps,
      scale: options.scale ?? 1,
      wait: options.wait ?? false,
    }),
  });

  const payload = await res.json() as {
    ok: boolean;
    data?: { export: Record<string, unknown> };
    error?: { message?: string };
  };
  if (!res.ok || !payload.ok || !payload.data?.export) {
    throw new VideoProductError(
      'VIDEO_EXPORT_FAILED',
      payload.error?.message ?? 'Engine failed to start MP4 export.',
      'Check agent-reel daemon logs and ffmpeg installation.',
      502,
    );
  }

  const eng = payload.data.export;
  const directStreamUrl = scope.mode === 'local'
    ? validateDirectStreamUrl(eng.mediaUrl, baseUrl)
    : undefined;
  const record = ExportRecordSchema.parse({
    id: String(eng.id),
    engineExportId: String(eng.id),
    reelId: reel.id,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    revision: reel.revision,
    aspect: eng.aspect ?? options.aspect ?? reel.defaultAspect,
    fps: eng.fps ?? options.fps ?? reel.fps,
    status: eng.status,
    cachedSegments: Number(eng.cachedSegments ?? 0),
    completedSegments: Number(eng.completedSegments ?? 0),
    totalSegments: Number(eng.totalSegments ?? reel.scenes.length),
    ...(typeof eng.byteSize === 'number' ? { byteSize: eng.byteSize } : {}),
    ...(typeof eng.durationMs === 'number' ? { durationMs: eng.durationMs } : {}),
    ...(directStreamUrl ? { directStreamUrl } : {}),
    ...(typeof eng.error === 'string' ? { error: eng.error } : {}),
    createdAt: String(eng.createdAt ?? new Date().toISOString()),
    updatedAt: String(eng.updatedAt ?? new Date().toISOString()),
  });

  await saveExportDoc(scope, record);
  return record;
}

async function fetchRemoteExportSnapshot(
  scope: VideoExecutionScope,
  validId: string,
  current: ExportRecord,
  exportId: string,
  baseUrl: string,
  token: string,
): Promise<ExportRecord | null> {
  const res = await fetch(
    `${baseUrl}/api/v1/reels/${encodeURIComponent(validId)}/exports/${encodeURIComponent(current.engineExportId ?? exportId)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Reel-Namespace': engineNamespaceForScope(scope),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    },
  );
  if (!res.ok) {
    return null;
  }
  const json = await res.json() as { ok: boolean; data?: { export: Record<string, unknown> } };
  const eng = json.data?.export;
  if (!eng) {
    return null;
  }
  const directStreamUrl = scope.mode === 'local'
    ? validateDirectStreamUrl(eng.mediaUrl, baseUrl)
    : undefined;
  return ExportRecordSchema.parse({
    ...current,
    status: eng.status ?? current.status,
    cachedSegments: Number(eng.cachedSegments ?? current.cachedSegments),
    completedSegments: Number(eng.completedSegments ?? current.completedSegments),
    ...(typeof eng.byteSize === 'number' ? { byteSize: eng.byteSize } : {}),
    ...(directStreamUrl ? { directStreamUrl } : {}),
    ...(typeof eng.error === 'string' ? { error: eng.error } : {}),
    updatedAt: new Date().toISOString(),
  });
}

function isMediaUrlMissingOrExpiring(url: string | undefined): boolean {
  if (!url) {
    return true;
  }
  try {
    const marker = '/media/';
    const idx = url.indexOf(marker);
    if (idx === -1) {
      return false;
    }
    const tokenPart = url.slice(idx + marker.length).split('.')[0];
    if (!tokenPart) {
      return true;
    }
    const decoded = JSON.parse(Buffer.from(tokenPart, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    if (typeof decoded.exp === 'number') {
      return decoded.exp <= Date.now() + 120_000;
    }
    return false;
  } catch {
    return true;
  }
}

export async function refreshReelExportStatus(
  scope: VideoExecutionScope,
  reelId: string,
  exportId: string,
): Promise<ExportRecord> {
  const validId = validateReelId(reelId);
  const docKey = `${scope.tenantId}::${scope.projectId}::${validId}::exp::${exportId}`;
  if (scope.db) {
    await ensureVideoCollections(scope.db);
  }
  const persisted = scope.db
    ? (await scope.db.find<ExportDoc>(VIDEO_COLLECTIONS.EXPORTS, { docKey }, { limit: 1 }))[0]?.record
    : memoryFallback.exports.get(docKey);
  if (!persisted) {
    throw new VideoProductError(
      'KB_RUNTIME_RESOURCE_NOT_FOUND',
      `Export "${exportId}" was not found on reel "${validId}".`,
      'List reel exports first.',
      404,
    );
  }

  let current = persisted;
  const token = resolveEngineAuthToken(scope.mode);
  const needsSync =
    current.status === 'queued' ||
    current.status === 'running' ||
    (scope.mode === 'local' && isMediaUrlMissingOrExpiring(current.directStreamUrl));
  if (token && needsSync) {
    try {
      const baseUrl = validateEngineBaseUrl(scope.settings.engineUrl);
      const synced = await fetchRemoteExportSnapshot(scope, validId, current, exportId, baseUrl, token);
      if (synced) {
        current = synced;
        await saveExportDoc(scope, current);
      }
    } catch {
      // Return last persisted export snapshot cleanly if engine became unreachable
    }
  }
  return current;
}

export async function readReelExportChunk(
  scope: VideoExecutionScope,
  reelId: string,
  exportId: string,
  offset = 0,
  limit = 393_216,
): Promise<{
  exportId: string;
  offset: number;
  byteLength: number;
  totalBytes: number;
  eof: boolean;
  mimeType: string;
  base64: string;
}> {
  const current = await refreshReelExportStatus(scope, reelId, exportId);
  const baseUrl = validateEngineBaseUrl(scope.settings.engineUrl);
  const token = resolveEngineAuthToken(scope.mode);
  if (!token) {
    throw new VideoProductError('VIDEO_ENGINE_UNAVAILABLE', 'Engine auth token is unavailable.', 'Start agent-reel-daemon.', 503);
  }
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLimit = Math.min(393_216, Math.max(256, Math.floor(limit)));
  const res = await fetch(
    `${baseUrl}/api/v1/reels/${encodeURIComponent(current.reelId)}/exports/${encodeURIComponent(current.engineExportId ?? exportId)}/chunk?offset=${safeOffset}&limit=${safeLimit}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Reel-Namespace': engineNamespaceForScope(scope),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await res.json() as {
    ok: boolean;
    data?: {
      exportId: string;
      offset: number;
      byteLength: number;
      totalBytes: number;
      eof: boolean;
      mimeType: string;
      base64: string;
    };
    error?: { message?: string };
  };
  if (!res.ok || !payload.ok || !payload.data) {
    throw new VideoProductError(
      'VIDEO_EXPORT_NOT_READY',
      payload.error?.message ?? 'Export chunk is not available.',
      'Wait for the export job status to reach ready.',
      res.status === 409 ? 409 : 502,
    );
  }
  return payload.data;
}

export async function buildReelDetailBundle(
  scope: VideoExecutionScope,
  reelId: string,
  revision?: number,
) {
  const reel = await getProjectReel(scope, reelId, revision);
  const revisions = await listReelRevisions(scope, reel.id);
  const timeline = computeTimeline(reel);
  const lint = inspectFrames(reel);
  const rawExports = await listReelExports(scope, reel.id);
  const exports = await Promise.all(
    rawExports.slice(0, 8).map((e) => refreshReelExportStatus(scope, reel.id, e.id).catch(() => e)),
  );
  return {
    reel,
    revisions,
    timeline,
    lint,
    exports,
    srt: generateSrt(reel),
  };
}

export const SCENE_TEMPLATES_CATALOG = [
  {
    id: 'title-hook',
    name: 'Title Hook',
    description: 'High-contrast opening headline, release badge, and optional CLI hint.',
    fields: ['badge', 'eyebrow', 'headline', 'subheadline', 'commandHint'],
  },
  {
    id: 'browser-spotlight',
    name: 'Browser Spotlight (AgentDesk)',
    description: 'Window frame with spring camera zoom to focusRect and collision-safe callout.',
    fields: ['assetId', 'windowTitle', 'urlHint', 'focusRect', 'zoomScale', 'calloutTitle', 'calloutBody'],
  },
  {
    id: 'terminal-typing',
    name: 'Terminal Typing',
    description: 'Deterministic CLI command typing animation with highlighted verification lines.',
    fields: ['title', 'promptSymbol', 'command', 'outputLines', 'highlightLine'],
  },
  {
    id: 'code-diff',
    name: 'Code Diff Spotlight',
    description: 'Monospace diff view highlighting added/removed configuration or code lines.',
    fields: ['filePath', 'lines', 'callout'],
  },
  {
    id: 'feature-bento',
    name: 'Feature Bento Grid',
    description: '2-4 capability or metric cards that automatically stack vertically in 9:16.',
    fields: ['heading', 'subheading', 'items'],
  },
  {
    id: 'outro-cta',
    name: 'Outro & CTA',
    description: 'Closing release call-to-action with destination URL and install command.',
    fields: ['headline', 'subheadline', 'url', 'installCommand'],
  },
  {
    id: 'composed-primitives',
    name: 'Composed Primitives',
    description: 'Safe declarative stack/grid of badges, cards, metrics, code blocks, and assets (zero raw HTML).',
    fields: ['heading', 'layout', 'nodes'],
  },
] as const;
