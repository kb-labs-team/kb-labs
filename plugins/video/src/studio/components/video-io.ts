import { StudioApiError, studioFetch } from '@kb-labs/sdk/studio';
import {
  DEFAULT_VIDEO_PLUGIN_SETTINGS,
  VIDEO_BASE_PATH,
  computeTimeline,
  findSceneAtTime,
  formatPinDraftToken,
  generateSrt,
  hitTestStageAtTime,
  type AspectRatio,
  type ExportRecord,
  type HitLayer,
  type NormalizedRect,
  type Pin4D,
  type ReelProject,
  type VideoPluginSettings,
} from '../../contracts/index.js';

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export function buildVideoApiPath(subpath: string, projectId?: string | null): string {
  const normalized = subpath.startsWith('/') ? subpath : `/${subpath}`;
  if (projectId) {
    return `/v1/projects/${encodeURIComponent(projectId)}/rest/plugins/video${normalized}`;
  }
  return `${VIDEO_BASE_PATH}${normalized}`;
}

export function slugifyReelTitle(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'release-reel';
}

export function createClientFallbackPin(
  reel: ReelProject,
  timeMs: number,
  aspect: AspectRatio,
  rect: NormalizedRect,
): { pin: Pin4D; hitLayers: HitLayer[] } {
  const timeline = computeTimeline(reel);
  const sceneTiming = findSceneAtTime(timeline, timeMs);
  const hitLayers = hitTestStageAtTime(reel, timeMs, aspect, rect);
  const deterministicNum = Math.abs(
    Math.round(timeMs * 7 + rect.x * 997 + rect.y * 991 + reel.revision * 31),
  )
    .toString(36)
    .slice(0, 6);
  const id = `pin_${deterministicNum}`;
  const base = {
    id,
    reelId: reel.id,
    revision: reel.revision,
    createdAt: new Date().toISOString(),
    sceneId: sceneTiming.sceneId,
    timeMs: Math.round(timeMs),
    aspect,
    rect,
    hitLayers,
  };
  return {
    pin: {
      ...base,
      draftToken: formatPinDraftToken(base),
    },
    hitLayers,
  };
}

interface PinCreateResponse {
  pin?: Pin4D;
  draftToken?: string;
  id?: string;
}

export async function createOrFallbackPin(options: {
  reelId: string;
  activeProject: ReelProject;
  timeMs: number;
  aspect: AspectRatio;
  rect: NormalizedRect;
  canWrite: boolean;
  projectId?: string | null;
}): Promise<Pin4D> {
  const { reelId, activeProject, timeMs, aspect, rect, canWrite, projectId } = options;
  if (canWrite) {
    try {
      const res = await studioFetch<PinCreateResponse>(
        buildVideoApiPath(`/reels/${encodeURIComponent(reelId)}/pins`, projectId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            timeMs: Math.round(timeMs),
            aspect,
            rect,
            revision: activeProject.revision,
          }),
        },
      );
      if (res?.pin?.draftToken) {
        return res.pin;
      }
      if (typeof res?.draftToken === 'string') {
        const fb = createClientFallbackPin(activeProject, timeMs, aspect, rect).pin;
        return {
          ...fb,
          id: typeof res.id === 'string' ? res.id : fb.id,
          draftToken: res.draftToken,
        };
      }
    } catch (err) {
      // Rethrow auth/validation/not-found API errors instead of fabricating an unpersisted pin ID
      if (err instanceof StudioApiError && err.status >= 400 && err.status < 500) {
        throw err;
      }
      // Offline / unreachable network fallback uses deterministic client Pin4D token
    }
  }
  return createClientFallbackPin(activeProject, timeMs, aspect, rect).pin;
}

function triggerBrowserBlobDownload(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function downloadSrtFile(reel: ReelProject, precomputedSrt?: string): void {
  const content = precomputedSrt ?? generateSrt(reel);
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  triggerBrowserBlobDownload(blob, `${reel.id}-rev${reel.revision}.srt`);
}

interface ExportChunkPayload {
  exportId: string;
  offset: number;
  byteLength: number;
  totalBytes: number;
  eof: boolean;
  mimeType: string;
  base64: string;
}

function decodeBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const arr = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i += 1) {
      arr[i] = bin.charCodeAt(i);
    }
    return arr;
  }
  const buf = Buffer.from(b64, 'base64');
  const arr = new Uint8Array(new ArrayBuffer(buf.length));
  arr.set(buf);
  return arr;
}

/**
 * Downloads an exported MP4 via authenticated 384 KB Gateway chunks assembled
 * into a same-origin browser Blob so file downloads never suffer from expired
 * media URLs or cross-origin `<a download>` tab navigation.
 */
export async function downloadExportMp4(
  reelId: string,
  record: ExportRecord,
  projectId?: string | null,
): Promise<void> {
  const safeAspect = record.aspect.replace(':', 'x');
  const fileName = `${reelId}-rev${record.revision}-${safeAspect}.mp4`;

  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  const chunkLimit = 393_216;
  let mimeType = 'video/mp4';
  let reachedEof = false;

  for (let guard = 0; guard < 4096; guard += 1) {
    const res = await studioFetch<ExportChunkPayload>(
      buildVideoApiPath(
        `/reels/${encodeURIComponent(reelId)}/exports/${encodeURIComponent(record.id)}/chunk?offset=${offset}&limit=${chunkLimit}`,
        projectId,
      ),
    );
    if (res.mimeType) {
      mimeType = res.mimeType;
    }
    if (res.base64) {
      chunks.push(decodeBase64ToBytes(res.base64));
    }
    offset += res.byteLength;
    if (res.eof || (res.totalBytes > 0 && offset >= res.totalBytes)) {
      reachedEof = true;
      break;
    }
    if (res.byteLength <= 0) {
      throw new Error('Incomplete MP4 download stream: received empty chunk before EOF.');
    }
  }

  if (!reachedEof) {
    throw new Error('Incomplete MP4 download stream: file exceeded maximum chunk limit.');
  }

  const blob = new Blob(chunks, { type: mimeType });
  triggerBrowserBlobDownload(blob, fileName);
}

export interface HostSettingsWireDoc {
  values?: Record<string, unknown>;
  ownLayer?: Record<string, unknown>;
  effectiveValues?: Record<string, unknown>;
  effective?: Record<string, unknown>;
  revision?: string;
  expectedRevision?: string;
  fileRevision?: string;
  registrationId?: string;
}

export interface NormalizedHostSettingsDoc {
  effectiveValues: Record<string, unknown>;
  expectedRevision: string;
  registrationId?: string;
}

export function normalizeHostSettingsDoc(raw: unknown): NormalizedHostSettingsDoc {
  const obj = isPlainRecord(raw) ? (raw as HostSettingsWireDoc) : {};
  const effectiveValues = isPlainRecord(obj.effectiveValues)
    ? obj.effectiveValues
    : isPlainRecord(obj.effective)
      ? obj.effective
      : isPlainRecord(obj.values)
        ? obj.values
        : {};
  return {
    effectiveValues,
    expectedRevision: obj.expectedRevision ?? obj.revision ?? obj.fileRevision ?? '',
    ...(typeof obj.registrationId === 'string' && obj.registrationId
      ? { registrationId: obj.registrationId }
      : {}),
  };
}

export function extractVideoSettingsDraft(
  effective: Record<string, unknown>,
): VideoPluginSettings {
  const aspect = effective.defaultAspect;
  const fps = effective.defaultFps;
  const theme = effective.defaultTheme;
  const bgm = effective.defaultBgmPreset;

  return {
    engineUrl:
      typeof effective.engineUrl === 'string' && effective.engineUrl.trim()
        ? effective.engineUrl.trim()
        : DEFAULT_VIDEO_PLUGIN_SETTINGS.engineUrl,
    defaultAspect:
      aspect === '16:9' || aspect === '9:16' || aspect === '1:1'
        ? aspect
        : DEFAULT_VIDEO_PLUGIN_SETTINGS.defaultAspect,
    defaultFps: fps === 30 || fps === 60 ? fps : DEFAULT_VIDEO_PLUGIN_SETTINGS.defaultFps,
    defaultTheme:
      theme === 'obsidian' || theme === 'paper'
        ? theme
        : DEFAULT_VIDEO_PLUGIN_SETTINGS.defaultTheme,
    defaultBgmPreset:
      bgm === 'obsidian-pulse' || bgm === 'minimal-grid' || bgm === 'launch-drive'
        ? bgm
        : DEFAULT_VIDEO_PLUGIN_SETTINGS.defaultBgmPreset,
    autoLintOnEdit:
      typeof effective.autoLintOnEdit === 'boolean'
        ? effective.autoLintOnEdit
        : DEFAULT_VIDEO_PLUGIN_SETTINGS.autoLintOnEdit,
  };
}
