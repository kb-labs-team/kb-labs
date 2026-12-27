import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createErrorEnvelope } from '@kb-labs/sdk';
import {
  PREVIEW_CACHE_PREFIX,
  PREVIEW_DEFAULT_DOMAIN,
  PreviewValidationError,
  buildPreviewUrl,
  validateStartPreviewInput,
  type PreviewTunnel,
  type StartPreviewInput,
} from '../contracts/index.js';

export interface PreviewCacheAdapter {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

const fileWriteQueues = new Map<string, Promise<void>>();

/**
 * Resolve the durable JSON file path used to persist project preview tunnels.
 */
export function getPreviewStoreFilePath(projectRoot: string): string {
  return join(resolve(projectRoot), '.kb', 'preview', 'tunnels.json');
}

function withFileLock<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const previous = fileWriteQueues.get(filePath) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  fileWriteQueues.set(filePath, settled);
  void settled.finally(() => {
    if (fileWriteQueues.get(filePath) === settled) {
      fileWriteQueues.delete(filePath);
    }
  });
  return next;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

async function readPreviewStoreFile(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch (error) {
    if (isEnoent(error)) {
      return {};
    }
    if (error instanceof SyntaxError) {
      return {};
    }
    throw error;
  }
}

async function writePreviewStoreFile(
  filePath: string,
  data: Record<string, unknown>,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Create a durable, file-backed PreviewCacheAdapter stored at
 * `<projectRoot>/.kb/preview/tunnels.json` using atomic writes and `0o600` permissions.
 * Only non-secret tunnel metadata is persisted.
 */
export function createFilePreviewCache(projectRoot: string): PreviewCacheAdapter {
  const filePath = getPreviewStoreFilePath(projectRoot);

  return {
    async get<T>(key: string): Promise<T | null> {
      const store = await readPreviewStoreFile(filePath);
      if (!Object.prototype.hasOwnProperty.call(store, key)) {
        return null;
      }
      return (store[key] as T | undefined) ?? null;
    },

    async set<T>(key: string, value: T): Promise<void> {
      await withFileLock(filePath, async () => {
        const store = await readPreviewStoreFile(filePath);
        store[key] = value;
        await writePreviewStoreFile(filePath, store);
      });
    },

    async delete(key: string): Promise<void> {
      await withFileLock(filePath, async () => {
        const store = await readPreviewStoreFile(filePath);
        if (!Object.prototype.hasOwnProperty.call(store, key)) {
          return;
        }
        delete store[key];
        await writePreviewStoreFile(filePath, store);
      });
    },
  };
}

export interface ProjectPreviewStoreContext {
  readonly cwd?: string;
  readonly projectId?: string;
  readonly runtimeMode?: 'local' | 'secured';
  readonly executionHostType?: 'local' | 'cloud';
  readonly hostContext?: {
    readonly host?: string;
    readonly securedMode?: boolean;
  };
  readonly platform: {
    readonly cache: PreviewCacheAdapter;
  };
}

/**
 * Create a PreviewStore shared across CLI, MCP subprocesses, and REST invocations
 * for the same project directory via `<ctx.cwd>/.kb/preview/tunnels.json`, falling
 * back to `ctx.platform.cache` when `ctx.cwd` is not provided.
 */
export function createProjectPreviewStore(
  ctx: ProjectPreviewStoreContext,
  options: PreviewStoreOptions = {},
): PreviewStore {
  const trimmedCwd = ctx.cwd?.trim();
  const cache =
    trimmedCwd && trimmedCwd.length > 0
      ? createFilePreviewCache(trimmedCwd)
      : ctx.platform.cache;
  const requireGatewayPublication =
    options.requireGatewayPublication ??
    (ctx.runtimeMode === 'secured' ||
      ctx.executionHostType === 'cloud' ||
      (ctx.hostContext?.host === 'rest' && ctx.hostContext.securedMode === true) ||
      (ctx.hostContext?.host === 'ws' && ctx.hostContext.securedMode === true) ||
      process.env.KB_SECURED_MODE === 'true' ||
      process.env.KB_DISTRIBUTED_EXECUTION === 'true');
  const gatewayUrl =
    process.env.KB_PREVIEW_GATEWAY_URL?.trim() ||
    (process.env.KB_GATEWAY_URL?.trim() && process.env.KB_PREVIEW_DOMAIN?.trim()
      ? process.env.KB_GATEWAY_URL.trim()
      : undefined);
  const gatewayBridge =
    options.gatewayBridge ??
    (gatewayUrl
      ? createHttpPreviewGatewayBridge({
          baseUrl: gatewayUrl,
          ...(process.env.KB_HOST_ID?.trim() ? { hostId: process.env.KB_HOST_ID.trim() } : {}),
          getHeaders: (): Record<string, string> => {
            const token = process.env.KB_PREVIEW_GATEWAY_TOKEN?.trim();
            return token ? { authorization: `Bearer ${token}` } : {};
          },
        })
      : undefined);
  return new PreviewStore(cache, {
    ...options,
    defaultPreviewDomain: options.defaultPreviewDomain ?? process.env.KB_PREVIEW_DOMAIN,
    studioDomain: options.studioDomain ?? process.env.KB_STUDIO_DOMAIN,
    requireGatewayPublication,
    ...(gatewayBridge ? { gatewayBridge } : {}),
  });
}

export interface PreviewGatewayCreateRequest {
  readonly projectId: string;
  readonly tunnel: PreviewTunnel;
}

export interface PreviewGatewayCreateResult {
  readonly id?: string;
  readonly subdomain?: string;
  readonly url?: string;
  readonly expiresAt?: string;
  readonly status?: PreviewTunnel['status'];
}

export interface PreviewGatewayStopRequest {
  readonly projectId: string;
  readonly tunnelId: string;
  readonly tunnel: PreviewTunnel;
}

export interface PreviewGatewayBridge {
  createTunnel(request: PreviewGatewayCreateRequest): Promise<PreviewGatewayCreateResult | void>;
  stopTunnel(request: PreviewGatewayStopRequest): Promise<void>;
}

export interface HttpPreviewGatewayBridgeOptions {
  readonly baseUrl: string;
  readonly hostId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
}

interface GatewayTunnelResponseShape {
  readonly id?: unknown;
  readonly tunnelId?: unknown;
  readonly subdomain?: unknown;
  readonly url?: unknown;
  readonly publicUrl?: unknown;
  readonly expiresAt?: unknown;
  readonly status?: unknown;
}

/**
 * Create a PreviewGatewayBridge that forwards tunnel mutations to Gateway `/api/v1/previews`.
 */
export function createHttpPreviewGatewayBridge(
  options: HttpPreviewGatewayBridgeOptions,
): PreviewGatewayBridge {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return {
    async createTunnel({ projectId, tunnel }) {
      validateStartPreviewInput({ port: tunnel.targetPort, host: tunnel.targetHost });
      const extraHeaders = (await options.getHeaders?.()) ?? {};
      const response = await fetchImpl(`${baseUrl}/api/v1/previews`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify({
          projectId,
          targetPort: tunnel.targetPort,
          subdomain: tunnel.subdomain,
          ttlMs: tunnel.ttlMinutes * 60_000,
          ...(options.hostId ? { hostId: options.hostId } : {}),
        }),
      });
      if (!response.ok) {
        throw new Error(`Gateway preview creation failed: HTTP ${response.status}`);
      }
      if (response.status === 204) {
        return undefined;
      }
      const raw = (await response.json()) as Record<string, unknown> | undefined;
      if (!raw || typeof raw !== 'object') {
        return undefined;
      }
      const nestedData =
        raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : undefined;
      const data = (
        nestedData?.tunnel && typeof nestedData.tunnel === 'object'
          ? nestedData.tunnel
          : nestedData ?? raw
      ) as GatewayTunnelResponseShape;

      const id =
        typeof data.tunnelId === 'string'
          ? data.tunnelId
          : typeof data.id === 'string'
            ? data.id
            : undefined;
      const url =
        typeof data.publicUrl === 'string'
          ? data.publicUrl
          : typeof data.url === 'string'
            ? data.url
            : undefined;
      const expiresAt =
        typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt)
          ? new Date(data.expiresAt).toISOString()
          : typeof data.expiresAt === 'string'
            ? data.expiresAt
            : undefined;
      return {
        ...(id ? { id } : {}),
        ...(typeof data.subdomain === 'string' ? { subdomain: data.subdomain } : {}),
        ...(url ? { url } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(data.status === 'active' || data.status === 'expired' || data.status === 'stopped'
          ? { status: data.status }
          : {}),
      };
    },

    async stopTunnel({ tunnelId }) {
      const extraHeaders = (await options.getHeaders?.()) ?? {};
      const response = await fetchImpl(
        `${baseUrl}/api/v1/previews/${encodeURIComponent(tunnelId)}`,
        {
          method: 'DELETE',
          headers: extraHeaders,
        },
      );
      if (!response.ok && response.status !== 404) {
        throw new Error(`Gateway preview stop failed: HTTP ${response.status}`);
      }
    },
  };
}

export interface PreviewStoreOptions {
  readonly now?: () => Date;
  readonly idGenerator?: () => string;
  readonly defaultPreviewDomain?: string;
  readonly studioDomain?: string;
  readonly gatewayBridge?: PreviewGatewayBridge;
  readonly requireGatewayPublication?: boolean;
}

export class PreviewNotFoundError extends Error {
  readonly code = 'KB_RUNTIME_RESOURCE_NOT_FOUND' as const;
  readonly tunnelId: string;
  readonly envelope: ReturnType<typeof createErrorEnvelope>;

  constructor(tunnelId: string) {
    super(`Preview tunnel "${tunnelId}" was not found.`);
    this.name = 'PreviewNotFoundError';
    this.tunnelId = tunnelId;
    this.envelope = createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
      message: `Preview tunnel "${tunnelId}" was not found.`,
      details: { tunnelId },
    });
  }
}

function projectIndexKey(projectId: string): string {
  return `${PREVIEW_CACHE_PREFIX}project:${projectId}:tunnels`;
}

function tunnelRecordKey(projectId: string, tunnelId: string): string {
  return `${PREVIEW_CACHE_PREFIX}project:${projectId}:tunnel:${tunnelId}`;
}

function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug.length > 0 ? slug : 'preview';
}

function defaultIdGenerator(): string {
  return `prev_${randomBytes(6).toString('hex')}`;
}

function defaultProjectId(projectId: string | undefined): string {
  const trimmed = projectId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'default';
}

export class PreviewStore {
  private readonly now: () => Date;
  private readonly idGenerator: () => string;
  private readonly defaultPreviewDomain: string;
  private readonly studioDomain?: string;
  private readonly gatewayBridge?: PreviewGatewayBridge;
  private readonly requireGatewayPublication: boolean;

  constructor(
    private readonly cache: PreviewCacheAdapter,
    options: PreviewStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? defaultIdGenerator;
    this.defaultPreviewDomain = options.defaultPreviewDomain ?? PREVIEW_DEFAULT_DOMAIN;
    this.studioDomain = options.studioDomain;
    this.gatewayBridge = options.gatewayBridge;
    this.requireGatewayPublication = options.requireGatewayPublication ?? false;
  }

  async start(projectId: string | undefined, input: StartPreviewInput): Promise<PreviewTunnel> {
    const scope = defaultProjectId(projectId);
    const effectiveStudioDomain = input.studioDomain ?? this.studioDomain;
    const requireStudioDomain = input.requireStudioDomain ?? this.requireGatewayPublication;

    if (
      this.requireGatewayPublication &&
      (!this.gatewayBridge || !effectiveStudioDomain || effectiveStudioDomain.trim().length === 0)
    ) {
      throw new PreviewValidationError(
        'KB_HOST_EXPOSURE_REFUSED',
        'Preview publication requires a configured Gateway bridge and isolated Studio domain in secured/distributed mode.',
        [
          ...(!this.gatewayBridge
            ? [{ field: 'previewDomain' as const, message: 'Gateway preview bridge is not configured.' }]
            : []),
          ...(!effectiveStudioDomain || effectiveStudioDomain.trim().length === 0
            ? [{ field: 'studioDomain' as const, message: 'Isolated Studio domain is not configured.' }]
            : []),
        ],
      );
    }

    const validated = validateStartPreviewInput({
      ...input,
      previewDomain: input.previewDomain ?? this.defaultPreviewDomain,
      studioDomain: effectiveStudioDomain,
      requireStudioDomain,
    });

    const id = this.idGenerator();
    const shortSuffix = id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-8);
    const subdomain = `${slugifyName(validated.name)}-${shortSuffix}`;
    const createdDate = this.now();
    const expiresDate = new Date(createdDate.getTime() + validated.ttlMinutes * 60_000);

    let tunnel: PreviewTunnel = {
      id,
      projectId: scope,
      name: validated.name,
      subdomain,
      url: buildPreviewUrl(subdomain, validated.previewDomain),
      targetHost: validated.host,
      targetPort: validated.port,
      path: validated.path,
      status: 'active',
      ttlMinutes: validated.ttlMinutes,
      createdAt: createdDate.toISOString(),
      expiresAt: expiresDate.toISOString(),
    };

    if (this.gatewayBridge) {
      const bridged = await this.gatewayBridge.createTunnel({
        projectId: scope,
        tunnel,
      });
      if (bridged) {
        tunnel = {
          ...tunnel,
          ...(bridged.id ? { id: bridged.id } : {}),
          ...(bridged.subdomain ? { subdomain: bridged.subdomain } : {}),
          ...(bridged.url ? { url: bridged.url } : {}),
          ...(bridged.expiresAt ? { expiresAt: bridged.expiresAt } : {}),
          ...(bridged.status ? { status: bridged.status } : {}),
        };
      }
    }

    const indexKey = projectIndexKey(scope);
    const existingIds = (await this.cache.get<string[]>(indexKey)) ?? [];
    const nextIds = [tunnel.id, ...existingIds.filter((entry) => entry !== tunnel.id)];

    await this.cache.set(tunnelRecordKey(scope, tunnel.id), tunnel);
    await this.cache.set(indexKey, nextIds);
    return tunnel;
  }

  async get(projectId: string | undefined, tunnelId: string): Promise<PreviewTunnel | null> {
    const scope = defaultProjectId(projectId);
    const key = tunnelRecordKey(scope, tunnelId);
    const tunnel = await this.cache.get<PreviewTunnel>(key);
    if (!tunnel) {
      return null;
    }
    return this.reconcileExpiration(key, tunnel);
  }

  async list(projectId: string | undefined): Promise<PreviewTunnel[]> {
    const scope = defaultProjectId(projectId);
    const ids = (await this.cache.get<string[]>(projectIndexKey(scope))) ?? [];
    const tunnels: PreviewTunnel[] = [];

    for (const id of ids) {
      const tunnel = await this.get(scope, id);
      if (tunnel) {
        tunnels.push(tunnel);
      }
    }

    return tunnels.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  async stop(projectId: string | undefined, tunnelId: string): Promise<PreviewTunnel> {
    const scope = defaultProjectId(projectId);
    const key = tunnelRecordKey(scope, tunnelId);
    const current = await this.get(scope, tunnelId);
    if (!current) {
      throw new PreviewNotFoundError(tunnelId);
    }

    if (current.status !== 'active') {
      return current;
    }

    const stopped: PreviewTunnel = {
      ...current,
      status: 'stopped',
      stoppedAt: this.now().toISOString(),
    };

    if (this.gatewayBridge) {
      await this.gatewayBridge.stopTunnel({
        projectId: scope,
        tunnelId,
        tunnel: stopped,
      });
    }

    await this.cache.set(key, stopped);
    return stopped;
  }

  private async reconcileExpiration(
    key: string,
    tunnel: PreviewTunnel,
  ): Promise<PreviewTunnel> {
    if (tunnel.status !== 'active') {
      return tunnel;
    }
    if (Date.parse(tunnel.expiresAt) > this.now().getTime()) {
      return tunnel;
    }
    const expired: PreviewTunnel = {
      ...tunnel,
      status: 'expired',
    };
    await this.cache.set(key, expired);
    return expired;
  }
}
