import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  BaseDocument,
  DocumentFilter,
  DocumentUpdate,
  PluginCommandContextV3,
  PluginContextV3,
} from '@kb-labs/sdk';
import {
  InMemoryDocumentDatabase,
  createCapturedUI,
  createMockContext,
  createMockTrace,
  mockCache,
  mockLogger,
} from '@kb-labs/sdk/testing';
import { VIDEO_PLUGIN_ID, VIDEO_SURFACE_ID } from '../../src/contracts/index.js';

/**
 * InMemoryDocumentDatabase subclass that supports both standard `$set` updates + `find(..., { limit: 1 })`
 * and convenience `findOne` / plain-field `updateById` calls.
 */
export class VideoTestDocumentDatabase extends InMemoryDocumentDatabase {
  async findOne<T extends BaseDocument>(
    collection: string,
    filter: DocumentFilter<T>,
  ): Promise<T | null> {
    const rows = await this.find<T>(collection, filter, { limit: 1 });
    return rows[0] ?? null;
  }

  override async updateById<T extends BaseDocument>(
    collection: string,
    id: string,
    update: DocumentUpdate<T>,
  ): Promise<T | null> {
    const rec = update as Record<string, unknown>;
    const hasOperator = '$set' in rec || '$unset' in rec || '$inc' in rec;
    const normalized = hasOperator
      ? update
      : ({ $set: rec } as unknown as DocumentUpdate<T>);
    return super.updateById(collection, id, normalized);
  }
}

/** Valid 1x1 RGBA PNG binary payload (magic: 89 50 4E 47 0D 0A 1A 0A). */
export const SAMPLE_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** Valid minimal PCM RIFF/WAVE header + 4 sample bytes. */
export const SAMPLE_WAV_BUFFER = (() => {
  const buf = Buffer.alloc(48);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(40, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(4, 40);
  return buf;
})();

export interface CallerSpec {
  authenticated?: boolean;
  principalId?: string;
  userId?: string;
  tenantId?: string;
  projectId?: string;
  permissions?: string[];
}

export function buildCaller(spec: CallerSpec): PluginContextV3['caller'] {
  const authenticated = spec.authenticated ?? true;
  const permSet = new Set(spec.permissions ?? []);
  const hasPermission = (slug: string): boolean => {
    // Mirror real V3 `permissionSetAllows`: querying '*' directly is rejected.
    if (!slug || slug === '*' || slug.includes('*')) {
      throw Object.assign(new Error(`Invalid permission check input "${slug}"`), {
        statusCode: 400,
        code: 'KB_RUNTIME_INPUT_INVALID',
      });
    }
    return (
      permSet.has('*') ||
      permSet.has(`plugin:${VIDEO_PLUGIN_ID}:*`) ||
      permSet.has(slug) ||
      permSet.has(`plugin:${VIDEO_PLUGIN_ID}:${slug}`)
    );
  };

  return {
    authenticated,
    principalId: spec.principalId ?? 'user:dev-1',
    principalType: 'user',
    source: 'browser-session',
    userId: spec.userId ?? 'dev-1',
    tenantId: spec.tenantId ?? 'tenant-alpha',
    projectId: spec.projectId ?? 'proj-alpha',
    permissions: permSet,
    hasPermission,
    requirePermission(slug: string) {
      if (!hasPermission(slug)) {
        throw Object.assign(new Error(`Forbidden: ${slug}`), {
          statusCode: 403,
          code: 'KB_AUTH_FORBIDDEN',
        });
      }
    },
  };
}

export function createVideoCliContext(options: {
  cwd: string;
  db: InMemoryDocumentDatabase;
  mode?: 'local' | 'secured';
  tenantId?: string;
  projectId?: string;
  caller?: PluginContextV3['caller'] | null;
}) {
  const captured = createCapturedUI();
  const base = createMockContext({
    ui: captured.ui,
    cwd: options.cwd,
  });
  const platform = base.platform as unknown as Record<string, unknown>;
  platform.documentDatabase = options.db;
  platform.cache = mockCache();
  platform.logger = mockLogger();

  const ctxRecord = base as unknown as Record<string, unknown>;
  ctxRecord.tenantId = options.tenantId ?? 'local';
  ctxRecord.mode = options.mode ?? 'local';
  ctxRecord.runtimeMode = options.mode ?? 'local';
  ctxRecord.projectId = options.projectId ?? 'default';
  if (options.caller === null) {
    ctxRecord.caller = undefined;
  } else if (options.caller !== undefined) {
    ctxRecord.caller = options.caller;
  }

  return {
    ctx: base as unknown as PluginCommandContextV3,
    ui: captured.ui,
    captured,
  };
}

export function createVideoRestContext(options: {
  cwd: string;
  db: InMemoryDocumentDatabase;
  mode?: 'local' | 'secured';
  tenantId?: string;
  projectId?: string;
  caller?: PluginContextV3['caller'] | null;
}): PluginContextV3 {
  const mode = options.mode ?? 'local';
  const tenantId = options.tenantId ?? (mode === 'local' ? 'local' : 'tenant-alpha');
  const projectId = options.projectId ?? (mode === 'local' ? 'default' : 'proj-alpha');
  const caller =
    options.caller === null
      ? undefined
      : options.caller ??
        buildCaller({
          tenantId,
          projectId,
          permissions: ['*'],
        });

  const ctxRecord: Record<string, unknown> = {
    host: 'rest',
    requestId: 'req-video-test',
    pluginId: VIDEO_PLUGIN_ID,
    pluginVersion: '2.0.0',
    tenantId,
    projectId,
    mode,
    runtimeMode: mode,
    cwd: options.cwd,
    caller,
    trace: createMockTrace(),
    hostContext: {
      host: 'rest',
      method: 'GET',
      path: '/v1/plugins/video',
      requestId: 'req-video-test',
      traceId: 'trace-video-test',
      securedMode: mode === 'secured',
      headers: { origin: 'http://127.0.0.1:3000' },
    } as PluginContextV3['hostContext'],
    ui: createCapturedUI().ui,
    platform: {
      logger: mockLogger(),
      cache: mockCache(),
      documentDatabase: options.db,
    } as unknown as PluginContextV3['platform'],
    runtime: {} as PluginContextV3['runtime'],
    api: {} as PluginContextV3['api'],
  };
  return ctxRecord as unknown as PluginContextV3;
}

// ─── Mirror of `plugins/agents/src/mcp/client/surface-guard.ts` bounds ──────

export const SURFACE_GUARD_MAX_BYTES = 65_536;
export const SURFACE_GUARD_MAX_DEPTH = 8;
const ALLOWED_STUDIO_PREFIXES = [
  '/p/',
  '/observability/logs',
  '/account/',
  '/admin/',
  '/settings/',
];

export function measureJsonDepth(value: unknown): number {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): number => {
    if (node === null || typeof node !== 'object') {
      return depth;
    }
    if (seen.has(node)) {
      return Number.POSITIVE_INFINITY;
    }
    seen.add(node);
    const children = Array.isArray(node)
      ? node
      : Object.values(node as Record<string, unknown>);
    if (children.length === 0) {
      return depth;
    }
    return Math.max(...children.map((child) => walk(child, depth + 1)));
  };
  return walk(value, 0);
}

function isAllowedSurfaceDestination(rawDest: unknown): string | null {
  if (rawDest === undefined) {
    return null;
  }
  if (typeof rawDest !== 'string') {
    return 'invalid-destination';
  }
  const dest = rawDest.trim();
  if (dest.startsWith('//') || dest.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
    return 'unsafe-destination-scheme';
  }
  const pathOnly = dest.split(/[?#]/, 1)[0] ?? '';
  const hasAllowedPrefix = ALLOWED_STUDIO_PREFIXES.some(
    (p) => pathOnly === p || pathOnly.startsWith(p),
  );
  if (!pathOnly.startsWith('/') || pathOnly.split('/').some((seg) => seg === '..') || !hasAllowedPrefix) {
    return 'disallowed-destination-prefix';
  }
  return null;
}

function checkSurfaceDescriptorFields(
  obj: Record<string, unknown>,
  trustedProducer: {
    provider: 'plugin';
    ownerId: string;
    allowedSurfaceIds: readonly string[];
  },
): string | null {
  if (obj.schema !== 'kb.studio-surface/1') {
    return 'invalid-schema';
  }
  if (typeof obj.instanceId !== 'string' || !obj.instanceId) {
    return 'invalid-instanceId';
  }
  if (obj.provider !== trustedProducer.provider || obj.ownerId !== trustedProducer.ownerId) {
    return 'producer-mismatch';
  }
  if (typeof obj.surfaceId !== 'string' || !trustedProducer.allowedSurfaceIds.includes(obj.surfaceId)) {
    return 'surfaceId-not-allowed';
  }
  if (typeof obj.propsVersion !== 'number' || !Number.isInteger(obj.propsVersion) || obj.propsVersion < 1) {
    return 'invalid-propsVersion';
  }
  if (obj.placement !== 'inline' && obj.placement !== 'inspector') {
    return 'invalid-placement';
  }
  if (!obj.props || typeof obj.props !== 'object' || Array.isArray(obj.props)) {
    return 'invalid-props';
  }
  const fb = obj.fallback as Record<string, unknown> | undefined;
  if (!fb || typeof fb !== 'object' || typeof fb.title !== 'string' || typeof fb.summary !== 'string') {
    return 'invalid-fallback';
  }
  return isAllowedSurfaceDestination(fb.destination);
}

export function validateVideoSurfaceGuard(
  raw: unknown,
  trustedProducer = {
    provider: 'plugin' as const,
    ownerId: VIDEO_PLUGIN_ID,
    allowedSurfaceIds: [VIDEO_SURFACE_ID] as readonly string[],
  },
): {
  valid: boolean;
  byteLength: number;
  depth: number;
  reason?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, byteLength: 0, depth: 0, reason: 'not-an-object' };
  }
  const depth = measureJsonDepth(raw);
  if (!Number.isFinite(depth) || depth > SURFACE_GUARD_MAX_DEPTH) {
    return { valid: false, byteLength: 0, depth, reason: 'depth-exceeded' };
  }
  const serialized = JSON.stringify(raw);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > SURFACE_GUARD_MAX_BYTES) {
    return { valid: false, byteLength, depth, reason: 'bytes-exceeded' };
  }
  const fieldIssue = checkSurfaceDescriptorFields(
    raw as Record<string, unknown>,
    trustedProducer,
  );
  if (fieldIssue) {
    return { valid: false, byteLength, depth, reason: fieldIssue };
  }
  return { valid: true, byteLength, depth };
}

// ─── Ephemeral `kb.agent-reel-api/1` HTTP Protocol Double ───────────────────

export interface AgentReelProtocolDouble {
  baseUrl: string;
  token: string;
  observedNamespaces: string[];
  close: () => Promise<void>;
}

async function readBodyJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Lightweight ephemeral HTTP server implementing `kb.agent-reel-api/1` with:
 * - Bearer token authentication + `X-Reel-Namespace` isolation
 * - Content-addressed per-scene segment cache (`cachedSegments` tracking across edits)
 * - Deterministic synthetic MP4 byte payload (> 450 KB so 384 KB multi-chunk streaming is exercised)
 * - HTTP `206 Partial Content` Range streaming on `/media/<exportId>.mp4`
 */
export async function startAgentReelProtocolDouble(
  token = 'test-agent-reel-token',
): Promise<AgentReelProtocolDouble> {
  interface EngineStoredReel {
    id: string;
    title: string;
    scenes: Array<Record<string, unknown>>;
    script: Array<Record<string, unknown>>;
    assets: Array<Record<string, unknown>>;
    audio: Record<string, unknown>;
  }

  interface EngineStoredExport {
    id: string;
    reelId: string;
    aspect: string;
    fps: number;
    status: 'ready';
    cachedSegments: number;
    completedSegments: number;
    totalSegments: number;
    byteSize: number;
    durationMs: number;
    mediaUrl: string;
    mp4Bytes: Buffer;
    createdAt: string;
    updatedAt: string;
  }

  const reelsByNs = new Map<string, EngineStoredReel>();
  const exportsByNs = new Map<string, EngineStoredExport>();
  const segmentCacheByNs = new Map<string, Set<string>>();
  const mediaByExportId = new Map<string, Buffer>();
  const observedNamespaces: string[] = [];

  // Deterministic synthetic ISO BMFF (ftypisom) payload of 500 KB (> 384 KB chunk size)
  const makeMp4Payload = (exportId: string): Buffer => {
    const total = 500 * 1024;
    const buf = Buffer.alloc(total);
    // ISO Base Media File Format header: size=24, 'ftyp', 'isom'
    buf.writeUInt32BE(24, 0);
    buf.write('ftypisom', 4, 'ascii');
    const seed = Buffer.from(`kb-agent-reel:${exportId}:`, 'utf8');
    for (let offset = 24; offset < total; offset += seed.length) {
      seed.copy(buf, offset, 0, Math.min(seed.length, total - offset));
    }
    return buf;
  };

  let baseUrl = '';
  let exportSeq = 1;

  const serveMediaRange = (req: IncomingMessage, res: ServerResponse, expId: string): void => {
    const mp4 = mediaByExportId.get(expId);
    if (!mp4) {
      sendJson(res, 404, { ok: false, error: { message: 'Media not found' } });
      return;
    }
    const rangeMatch = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = rangeMatch[2] ? Math.min(mp4.length - 1, Number(rangeMatch[2])) : mp4.length - 1;
      const slice = mp4.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${mp4.length}`,
        'Content-Length': slice.length,
      });
      res.end(slice);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': mp4.length,
    });
    res.end(mp4);
  };

  const handleReelSubAction = async (
    req: IncomingMessage,
    res: ServerResponse,
    ns: string,
    id: string,
    action: string,
  ): Promise<void> => {
    const stored = reelsByNs.get(`${ns}::${id}`);
    if (!stored) {
      sendJson(res, 404, { ok: false, error: { message: 'Reel not found' } });
      return;
    }
    const body = await readBodyJson(req);
    if (action === 'script' && Array.isArray(body.script)) {
      stored.script = body.script as Array<Record<string, unknown>>;
    } else if (action === 'storyboard' && Array.isArray(body.replaceScenes)) {
      stored.scenes = body.replaceScenes as Array<Record<string, unknown>>;
    } else if (action === 'assets') {
      stored.assets.push(body);
    } else if (action === 'audio') {
      stored.audio = body;
    }
    sendJson(res, 200, { ok: true });
  };

  const handleCreateExport = async (
    req: IncomingMessage,
    res: ServerResponse,
    ns: string,
    id: string,
  ): Promise<void> => {
    const stored = reelsByNs.get(`${ns}::${id}`);
    if (!stored) {
      sendJson(res, 404, { ok: false, error: { message: 'Reel not found' } });
      return;
    }
    const body = await readBodyJson(req);
    const aspect = String(body.aspect ?? '16:9');
    const fps = Number(body.fps ?? 60);
    const cacheSet = segmentCacheByNs.get(ns) ?? new Set<string>();
    segmentCacheByNs.set(ns, cacheSet);

    let cachedSegments = 0;
    for (const sc of stored.scenes) {
      const sceneBeat = stored.script.find((b) => b.sceneId === sc.id);
      const digest = createHash('sha256')
        .update(JSON.stringify({ sc, sceneBeat, aspect, fps }))
        .digest('hex');
      if (cacheSet.has(digest)) {
        cachedSegments += 1;
      } else {
        cacheSet.add(digest);
      }
    }

    const exportId = `exp_${exportSeq++}`;
    const mp4Bytes = makeMp4Payload(exportId);
    mediaByExportId.set(exportId, mp4Bytes);
    const now = new Date().toISOString();
    const record: EngineStoredExport = {
      id: exportId,
      reelId: id,
      aspect,
      fps,
      status: 'ready',
      cachedSegments,
      completedSegments: stored.scenes.length,
      totalSegments: Math.max(1, stored.scenes.length),
      byteSize: mp4Bytes.length,
      durationMs: stored.scenes.length * 4000,
      mediaUrl: `${baseUrl}/media/${exportId}.mp4`,
      mp4Bytes,
      createdAt: now,
      updatedAt: now,
    };
    exportsByNs.set(`${ns}::${id}::${exportId}`, record);
    const { mp4Bytes: _omitted, ...publicRecord } = record;
    sendJson(res, 201, { ok: true, data: { export: publicRecord } });
  };

  const handleReadChunk = (
    url: URL,
    res: ServerResponse,
    ns: string,
    id: string,
    exportId: string,
  ): void => {
    const record = exportsByNs.get(`${ns}::${id}::${exportId}`);
    if (!record) {
      sendJson(res, 404, { ok: false, error: { message: 'Export not found' } });
      return;
    }
    const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
    const limit = Math.min(393_216, Math.max(256, Number(url.searchParams.get('limit') ?? 393_216)));
    const slice = record.mp4Bytes.subarray(offset, offset + limit);
    const eof = offset + slice.length >= record.mp4Bytes.length;
    sendJson(res, 200, {
      ok: true,
      data: {
        exportId,
        offset,
        byteLength: slice.length,
        totalBytes: record.mp4Bytes.length,
        eof,
        mimeType: 'video/mp4',
        base64: slice.toString('base64'),
      },
    });
  };

  const handleAuthedExportRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ns: string,
  ): Promise<boolean> => {
    const pathname = url.pathname;
    const exportsCreateMatch = pathname.match(/^\/api\/v1\/reels\/([^/]+)\/exports$/);
    if (req.method === 'POST' && exportsCreateMatch) {
      await handleCreateExport(req, res, ns, decodeURIComponent(exportsCreateMatch[1]!));
      return true;
    }

    const exportDetailMatch = pathname.match(/^\/api\/v1\/reels\/([^/]+)\/exports\/([^/]+)$/);
    if (req.method === 'GET' && exportDetailMatch) {
      const record = exportsByNs.get(
        `${ns}::${decodeURIComponent(exportDetailMatch[1]!)}::${decodeURIComponent(exportDetailMatch[2]!)}`,
      );
      if (!record) {
        sendJson(res, 404, { ok: false, error: { message: 'Export not found' } });
      } else {
        const { mp4Bytes: _omitted, ...publicRecord } = record;
        sendJson(res, 200, { ok: true, data: { export: publicRecord } });
      }
      return true;
    }

    const chunkMatch = pathname.match(/^\/api\/v1\/reels\/([^/]+)\/exports\/([^/]+)\/chunk$/);
    if (req.method === 'GET' && chunkMatch) {
      handleReadChunk(url, res, ns, decodeURIComponent(chunkMatch[1]!), decodeURIComponent(chunkMatch[2]!));
      return true;
    }
    return false;
  };

  const handleAuthedRoute = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ns: string,
  ): Promise<boolean> => {
    const pathname = url.pathname;
    if (req.method === 'POST' && pathname === '/api/v1/reels') {
      const body = await readBodyJson(req);
      const id = String(body.id);
      reelsByNs.set(`${ns}::${id}`, {
        id,
        title: String(body.title ?? id),
        scenes: (body.scenes as Array<Record<string, unknown>>) ?? [],
        script: (body.script as Array<Record<string, unknown>>) ?? [],
        assets: [],
        audio: {},
      });
      sendJson(res, 201, { ok: true, data: { id } });
      return true;
    }

    const reelMatch = pathname.match(/^\/api\/v1\/reels\/([^/]+)$/);
    if (req.method === 'GET' && reelMatch) {
      const stored = reelsByNs.get(`${ns}::${decodeURIComponent(reelMatch[1]!)}`);
      if (!stored) {
        sendJson(res, 404, { ok: false, error: { message: 'Not found' } });
      } else {
        sendJson(res, 200, { ok: true, data: { reel: stored } });
      }
      return true;
    }

    const subMatch = pathname.match(/^\/api\/v1\/reels\/([^/]+)\/(script|storyboard|assets|audio)$/);
    if (req.method === 'POST' && subMatch) {
      await handleReelSubAction(req, res, ns, decodeURIComponent(subMatch[1]!), subMatch[2]!);
      return true;
    }

    return handleAuthedExportRoute(req, res, url, ns);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, schema: 'kb.agent-reel-api/1', version: '1.4.0-test' });
      return;
    }

    const mediaMatch = pathname.match(/^\/media\/([^/]+)\.mp4$/);
    if (req.method === 'GET' && mediaMatch) {
      serveMediaRange(req, res, decodeURIComponent(mediaMatch[1]!));
      return;
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      sendJson(res, 401, { ok: false, error: { message: 'Unauthorized engine request' } });
      return;
    }
    const ns = String(req.headers['x-reel-namespace'] ?? 'default');
    observedNamespaces.push(ns);

    const handled = await handleAuthedRoute(req, res, url, ns);
    if (!handled) {
      sendJson(res, 404, { ok: false, error: { message: `Unhandled route ${pathname}` } });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    token,
    observedNamespaces,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
