import { init, loadRemote, registerRemotes } from '@module-federation/runtime';
import type { StudioPluginEntryV2 } from './types.js';
import type { ComponentType } from 'react';
import { devToolsStore, GenericChannel } from '@kb-labs/studio-devtools';
import type { MFEvent } from '@kb-labs/studio-devtools';
const REMOTE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const EXPOSED_MODULE_RE = /^\.\/[A-Za-z0-9_/-]+$/;

function validateRemoteEntry(remoteName: string, exposedModule: string): void {
  if (!REMOTE_NAME_RE.test(remoteName) || !EXPOSED_MODULE_RE.test(exposedModule) || exposedModule.includes('..')) {
    throw new PageLoadError('Invalid plugin module entry', remoteName, exposedModule);
  }
}

function parseAbsoluteHttpOrigin(value: string | undefined): string | undefined {
  if (!value) { return undefined; }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function getWindowOrigin(): string | undefined {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return undefined;
}

function getAllowedRemoteOrigins(cfg?: Record<string, string>): Set<string> {
  const allowed = new Set<string>();
  const windowOrigin = getWindowOrigin();
  if (windowOrigin) {
    allowed.add(windowOrigin);
  }
  const apiOrigin = parseAbsoluteHttpOrigin(cfg?.KB_API_BASE_URL);
  if (apiOrigin) {
    allowed.add(apiOrigin);
  }
  const extraOrigins = cfg?.KB_ALLOWED_REMOTE_ORIGINS ?? '';
  for (const raw of extraOrigins.split(',')) {
    const origin = parseAbsoluteHttpOrigin(raw.trim());
    if (origin) {
      allowed.add(origin);
    }
  }
  return allowed;
}

function resolveRootRelativeEntryUrl(url: string, cfg?: Record<string, string>): string {
  const apiOrigin = parseAbsoluteHttpOrigin(cfg?.KB_API_BASE_URL);
  const baseOrigin = apiOrigin ?? getWindowOrigin() ?? 'http://localhost';
  let resolved: URL;
  try {
    resolved = new URL(url, baseOrigin);
  } catch {
    throw new Error(`Invalid remoteEntryUrl: ${url}`);
  }
  if (resolved.origin !== baseOrigin || resolved.pathname.startsWith('//')) {
    throw new Error(`Untrusted remoteEntryUrl: resolved origin mismatch (${url})`);
  }
  const normalizedPath = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  return apiOrigin ? `${apiOrigin}${normalizedPath}` : normalizedPath;
}

/**
 * Resolve and validate a remoteEntryUrl against trusted origins.
 * Needed when the SPA is served from a different origin than the API (e.g.
 * Studio on :3000, API gateway on :4000 / api.example.com).
 *
 * Reads the API origin from the runtime config injected by server.js into
 * index.html as window.__KB_STUDIO_CONFIG__.KB_API_BASE_URL.
 *
 * - Protocol-relative URLs (//...) → rejected
 * - Root-relative paths (/plugins/...) → prefixed with the API origin when configured
 * - Absolute http(s) URLs → allowed only for same-origin, API origin, or KB_ALLOWED_REMOTE_ORIGINS
 * - All other schemes / relative paths → rejected
 */
export function resolveEntryUrl(url: string): string {
  if (/[\u0000-\u0020\u007f\\]/.test(url)) {
    throw new Error(`Invalid remoteEntryUrl: control characters, whitespace, or backslashes are not allowed (${url})`);
  }
  if (url.startsWith('//')) {
    throw new Error(`Untrusted remoteEntryUrl: protocol-relative URL is not allowed (${url})`);
  }

  const cfg = typeof window !== 'undefined'
    ? (window as Window & { __KB_STUDIO_CONFIG__?: Record<string, string> }).__KB_STUDIO_CONFIG__
    : undefined;

  if (url.startsWith('/')) {
    return resolveRootRelativeEntryUrl(url, cfg);
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid remoteEntryUrl: ${url}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported remoteEntryUrl scheme: ${parsed.protocol}`);
  }

  const allowedOrigins = getAllowedRemoteOrigins(cfg);
  if (!allowedOrigins.has(parsed.origin)) {
    throw new Error(`Untrusted remoteEntryUrl origin: ${parsed.origin}`);
  }

  return url;
}

/** MF events channel — registered lazily on first use */
function getMFChannel(): ReturnType<typeof devToolsStore.getChannel<MFEvent>> {
  let ch = devToolsStore.getChannel<MFEvent>('mf-events');
  if (!ch) {
    ch = new GenericChannel<MFEvent>('mf-events', 'MF Events', 'ApiOutlined');
    devToolsStore.registerChannel(ch);
  }
  return ch;
}

/**
 * Last known remoteEntryUrl per remoteName.
 * Updated on init and on each loadPageComponent call (lazy, navigation-triggered).
 */
const knownRemotes = new Map<string, string>();
let mfInitialized = false;

/**
 * Initialize Module Federation runtime. Called once after registry is first loaded.
 */
export function initFederation(plugins: StudioPluginEntryV2[]): void {
  if (mfInitialized) { return; }

  init({
    name: 'studioHost',
    remotes: plugins.map((plugin) => {
      if (!REMOTE_NAME_RE.test(plugin.remoteName)) {
        throw new Error(`Invalid remoteName: ${plugin.remoteName}`);
      }
      return {
        name: plugin.remoteName,
        entry: resolveEntryUrl(plugin.remoteEntryUrl),
      };
    }),
  });

  mfInitialized = true;
  for (const p of plugins) {
    knownRemotes.set(p.remoteName, p.remoteEntryUrl);
  }
}

/**
 * Notify federation about the current remoteEntryUrl for a remote.
 * If the URL changed since last load (i.e. plugin was rebuilt), re-registers
 * the remote so the next loadRemote() fetches the fresh bundle.
 *
 * Called lazily at navigation time — never in background — so the running
 * page is never disrupted mid-session.
 */
export function syncRemoteEntry(remoteName: string, currentEntryUrl: string): void {
  if (knownRemotes.get(remoteName) === currentEntryUrl) { return; }

  registerRemotes([{ name: remoteName, entry: resolveEntryUrl(currentEntryUrl) }], { force: true });
  knownRemotes.set(remoteName, currentEntryUrl);
}

/**
 * Reset federation state. For testing only.
 */
export function resetFederation(): void {
  knownRemotes.clear();
  mfInitialized = false;
}

/**
 * Error thrown when a remote widget fails to load.
 */
export class PageLoadError extends Error {
  readonly remoteName: string;
  readonly exposedModule: string;

  constructor(
    message: string,
    remoteName: string,
    exposedModule: string,
    cause?: Error,
  ) {
    super(message, { cause });
    this.name = 'PageLoadError';
    this.remoteName = remoteName;
    this.exposedModule = exposedModule;
  }
}

interface MFEventContext {
  id: string;
  remoteName: string;
  exposedModule: string;
  startedAt: number;
}

function pushMFEvent(
  ctx: MFEventContext,
  fields: Omit<MFEvent, 'id' | 'remoteName' | 'exposedModule' | 'startedAt'>,
): void {
  getMFChannel()?.push({ ...ctx, ...fields } as MFEvent);
}

function buildErrorPayload(err: unknown): { message: string; cause?: string } {
  return {
    message: err instanceof Error ? err.message : String(err),
    cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
  };
}

/**
 * Load a page component from a Module Federation remote.
 * Retries on failure with backoff.
 *
 * @param remoteEntryUrl - Current remoteEntryUrl from registry. If it changed since
 *   the last load (plugin was rebuilt), the remote is re-registered before loading
 *   so the browser fetches the fresh bundle. This check happens at navigation time
 *   only — never in the background — so the active page is never disrupted.
 */
export async function loadPageComponent(
  remoteName: string,
  exposedModule: string,
  remoteEntryUrl?: string,
  retries = 2,
  retryDelay = 1000,
): Promise<{ default: ComponentType<unknown> }> {
  validateRemoteEntry(remoteName, exposedModule);
  if (remoteEntryUrl) {
    syncRemoteEntry(remoteName, remoteEntryUrl);
  }

  const modulePath = `${remoteName}/${exposedModule.replace('./', '')}`;
  const ctx: MFEventContext = {
    id: `mf-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    remoteName,
    exposedModule,
    startedAt: Date.now(),
  };

  pushMFEvent(ctx, { status: 'loading', attempt: 1 });

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const module = await loadRemote<{ default: ComponentType<unknown> }>(modulePath);
      if (!module) { throw new Error('Module resolved to null'); }

      if (module.default === undefined) {
        // Module loaded but has no default export — e.g. `export function X()` instead of `export default`
        pushMFEvent(ctx, { status: 'warning', durationMs: Date.now() - ctx.startedAt, attempt: attempt + 1, isDefaultUndefined: true });
        return module;
      }

      pushMFEvent(ctx, { status: 'success', durationMs: Date.now() - ctx.startedAt, attempt: attempt + 1 });
      return module;
    } catch (err) {
      if (attempt === retries) {
        pushMFEvent(ctx, { status: 'error', durationMs: Date.now() - ctx.startedAt, attempt: attempt + 1, error: buildErrorPayload(err) });
        throw new PageLoadError(
          `Failed to load page after ${retries + 1} attempts: ${modulePath}`,
          remoteName,
          exposedModule,
          err instanceof Error ? err : undefined,
        );
      }
      pushMFEvent(ctx, { status: 'loading', attempt: attempt + 2 });
      await new Promise<void>((resolve) => { setTimeout(resolve, retryDelay * (attempt + 1)); });
    }
  }

  // Unreachable
  throw new PageLoadError('Unreachable', remoteName, exposedModule);
}

/** Load a declared plugin module, including modules with named exports. */
export async function loadPluginModule<T>(
  remoteName: string,
  exposedModule: string,
  remoteEntryUrl: string,
): Promise<T> {
  validateRemoteEntry(remoteName, exposedModule);
  syncRemoteEntry(remoteName, remoteEntryUrl);
  const module = await loadRemote<T>(`${remoteName}/${exposedModule.slice(2)}`);
  if (!module) { throw new PageLoadError('Plugin module resolved to null', remoteName, exposedModule); }
  return module;
}
