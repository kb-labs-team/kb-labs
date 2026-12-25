import { init, loadRemote, registerRemotes } from '@module-federation/runtime';
import type { StudioPluginEntryV2 } from './types.js';
import type { ComponentType } from 'react';
import { devToolsStore, GenericChannel } from '@kb-labs/studio-devtools';
import type { MFEvent } from '@kb-labs/studio-devtools';
const REMOTE_NAME_RE = /^[A-Za-z0-9_-]+$/;
const EXPOSED_MODULE_RE = /^\.\/[A-Za-z0-9_/-]+$/;
const CHUNK_GLOBAL_RE = /^(?:rspack|webpack)Chunk/;
const PLUGIN_URL_PKG_RE = /\/plugins\/((?:@[^/?#]+\/)?[^/?#]+)\//;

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
const remoteChunkGlobals = new Map<string, Set<string>>();
let mfInitialized = false;

function isChunkGlobalValue(value: unknown): boolean {
  return (
    Array.isArray(value) ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as { push?: unknown }).push === 'function')
  );
}

function snapshotChunkGlobals(): Set<string> {
  const result = new Set<string>();
  const g = globalThis as Record<string, unknown>;
  for (const key of Object.keys(g)) {
    if (CHUNK_GLOBAL_RE.test(key) && isChunkGlobalValue(g[key])) {
      result.add(key);
    }
  }
  return result;
}

function recordNewChunkGlobals(remoteName: string, before: Set<string>): void {
  const g = globalThis as Record<string, unknown>;
  let tracked = remoteChunkGlobals.get(remoteName);
  for (const key of Object.keys(g)) {
    if (!before.has(key) && CHUNK_GLOBAL_RE.test(key) && isChunkGlobalValue(g[key])) {
      if (!tracked) {
        tracked = new Set<string>();
        remoteChunkGlobals.set(remoteName, tracked);
      }
      tracked.add(key);
    }
  }
}

function deriveChunkGlobalCandidates(
  remoteName: string,
  urls: readonly (string | undefined)[],
): Set<string> {
  const candidates = new Set<string>();
  const tracked = remoteChunkGlobals.get(remoteName);
  if (tracked) {
    for (const key of tracked) {
      candidates.add(key);
    }
  }

  for (const rawUrl of urls) {
    if (!rawUrl) { continue; }
    const match = PLUGIN_URL_PKG_RE.exec(rawUrl);
    if (!match?.[1]) { continue; }
    let pkg = match[1];
    try {
      pkg = decodeURIComponent(pkg);
    } catch {
      // Keep raw segment if URL decoding fails.
    }
    const id = pkg.replace(/[^A-Za-z0-9_]+/g, '_');
    const trimmed = id.replace(/^_+/, '');
    for (const prefix of ['rspackChunk', 'webpackChunk']) {
      candidates.add(`${prefix}${id}`);
      if (trimmed) {
        candidates.add(`${prefix}_${trimmed}`);
        candidates.add(`${prefix}${trimmed}`);
      }
    }
  }

  for (const prefix of ['rspackChunk', 'webpackChunk']) {
    candidates.add(`${prefix}${remoteName}`);
    candidates.add(`${prefix}_${remoteName}`);
  }

  return candidates;
}

function clearRemoteChunkGlobals(
  remoteName: string,
  urls: readonly (string | undefined)[],
): void {
  const g = globalThis as Record<string, unknown>;
  const candidates = deriveChunkGlobalCandidates(remoteName, urls);
  for (const key of candidates) {
    if (!(key in g)) { continue; }
    if (!isChunkGlobalValue(g[key])) { continue; }
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    if (desc?.configurable) {
      delete g[key];
    } else {
      g[key] = undefined;
    }
  }
  remoteChunkGlobals.delete(remoteName);
}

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
 * Incrementally register newly added plugin remotes without disrupting
 * already-initialized remotes. URL updates for known remotes continue to flow
 * through lazy navigation-time `syncRemoteEntry`.
 */
export function registerFederationRemotes(plugins: StudioPluginEntryV2[]): void {
  if (!mfInitialized) {
    if (plugins.length === 0) { return; }
    initFederation(plugins);
    return;
  }

  const pendingPlugins = plugins.filter((plugin) => !knownRemotes.has(plugin.remoteName));
  if (pendingPlugins.length === 0) { return; }

  const remotes = pendingPlugins.map((plugin) => {
    if (!REMOTE_NAME_RE.test(plugin.remoteName)) {
      throw new Error(`Invalid remoteName: ${plugin.remoteName}`);
    }
    return {
      name: plugin.remoteName,
      entry: resolveEntryUrl(plugin.remoteEntryUrl),
    };
  });

  registerRemotes(remotes, { force: false });
  for (const plugin of pendingPlugins) {
    knownRemotes.set(plugin.remoteName, plugin.remoteEntryUrl);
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
  const prevUrl = knownRemotes.get(remoteName);
  if (prevUrl === currentEntryUrl) { return; }

  const resolvedUrl = resolveEntryUrl(currentEntryUrl);
  if (prevUrl !== undefined) {
    clearRemoteChunkGlobals(remoteName, [prevUrl, currentEntryUrl]);
  }
  registerRemotes([{ name: remoteName, entry: resolvedUrl }], { force: true });
  knownRemotes.set(remoteName, currentEntryUrl);
}

/**
 * Reset federation state. For testing only.
 */
export function resetFederation(): void {
  knownRemotes.clear();
  remoteChunkGlobals.clear();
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
    const chunkGlobalsBefore = snapshotChunkGlobals();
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
    } finally {
      recordNewChunkGlobals(remoteName, chunkGlobalsBefore);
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
  const chunkGlobalsBefore = snapshotChunkGlobals();
  try {
    const module = await loadRemote<T>(`${remoteName}/${exposedModule.slice(2)}`);
    if (!module) { throw new PageLoadError('Plugin module resolved to null', remoteName, exposedModule); }
    return module;
  } finally {
    recordNewChunkGlobals(remoteName, chunkGlobalsBefore);
  }
}
