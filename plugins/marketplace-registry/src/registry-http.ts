import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createErrorEnvelope, useEnv } from '@kb-labs/sdk';
import {
  CredentialsManager,
  GatewayApiError,
  gatewayApiFetch,
  loadToken,
  normalizeGatewayOrigin,
  SessionManager,
} from '@kb-labs/sdk/gateway';
import {
  classifyRegistryHttpError,
  hubAuthRequiredError,
  registryTransportError,
} from './diagnostics.js';

const REGISTRY_GATEWAY_PREFIX = '/api/v1/registry';
const FETCH_TIMEOUT_MS = 60_000;

export interface RegistryRequestOptions {
  registryUrl?: string;
  handle?: string;
  cwd?: string;
  token?: string;
}

export interface ResolvedRegistryTarget {
  baseUrl: string;
  origin: string;
}

function normalizeRegistryTarget(raw: string): ResolvedRegistryTarget {
  const parsed = new URL(raw.trim());
  const origin = normalizeGatewayOrigin(parsed.toString());
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = trimmedPath.length > 0 ? `${origin}${trimmedPath}` : `${origin}${REGISTRY_GATEWAY_PREFIX}`;
  return { baseUrl, origin };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readConfiguredRegistrySourceUrl(cwd: string): Promise<string | undefined> {
  let current = path.resolve(cwd);
  while (true) {
    for (const relative of [path.join('.kb', 'kb.config.json'), 'kb.config.json']) {
      const candidate = path.join(current, relative);
      let raw: string;
      try {
        raw = await fs.readFile(candidate, 'utf-8');
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        continue;
      }
      const marketplace = isRecord(parsed) && isRecord(parsed.marketplace) ? parsed.marketplace : undefined;
      const sources = Array.isArray(marketplace?.sources) ? marketplace.sources : [];
      for (const source of sources) {
        if (isRecord(source) && source.kind === 'registry' && typeof source.url === 'string') {
          const url = source.url.trim();
          if (url.length > 0 && !url.includes('${')) {
            return url;
          }
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) { break; }
    current = parent;
  }
  return undefined;
}

/**
 * Resolve Registry base URL strictly from:
 *   1. --registry flag
 *   2. KB_REGISTRY_URL env var
 *   3. configured `kind: 'registry'` entry in `marketplace.sources`
 * Never silently falls back to Platform A's KB_GATEWAY_URL.
 */
export async function resolveRegistryTarget(
  options: Pick<RegistryRequestOptions, 'registryUrl' | 'cwd'> = {},
): Promise<ResolvedRegistryTarget> {
  const explicit = options.registryUrl?.trim();
  if (explicit) {
    return normalizeRegistryTarget(explicit);
  }
  const envUrl = useEnv('KB_REGISTRY_URL')?.trim();
  if (envUrl) {
    return normalizeRegistryTarget(envUrl);
  }
  const configured = await readConfiguredRegistrySourceUrl(options.cwd ?? process.cwd());
  if (configured) {
    return normalizeRegistryTarget(configured);
  }
  throw new GatewayApiError(createErrorEnvelope('KB_CONFIG_INVALID', {
    message: 'No KB Labs Registry URL is configured.',
    hint: 'Pass --registry <url>, set KB_REGISTRY_URL, or configure a kind: "registry" entry in marketplace.sources.',
    details: { path: 'KB_REGISTRY_URL' },
  }));
}

export async function resolveRegistryHandle(
  options: Pick<RegistryRequestOptions, 'handle' | 'registryUrl' | 'cwd'> = {},
): Promise<string> {
  const explicit = options.handle?.trim();
  if (explicit) { return explicit; }
  const configured = useEnv('KB_REGISTRY_AUTHOR_HANDLE')?.trim();
  if (configured) { return configured; }
  try {
    const target = await resolveRegistryTarget(options);
    const saved = await loadToken(target.origin);
    if (saved?.handle?.trim()) {
      return saved.handle.trim();
    }
  } catch {
    // Fall through to the explicit handle error below.
  }
  throw new Error('Registry publishing needs an author handle. Pass --handle <handle>, save a handle with `kb hub auth login --registry <url> --handle <handle>`, or set `KB_REGISTRY_AUTHOR_HANDLE`.');
}

async function resolveAuthHeaderForOrigin(
  origin: string,
  explicitToken?: string,
): Promise<{ authHeader?: string; expired?: boolean; handle?: string }> {
  const directToken = explicitToken?.trim() || useEnv('KB_REGISTRY_TOKEN')?.trim();
  if (directToken) {
    return { authHeader: `Bearer ${directToken}` };
  }
  const savedToken = await loadToken(origin);
  if (savedToken) {
    if (savedToken.expiresAt === undefined || Date.now() < savedToken.expiresAt) {
      return { authHeader: `Bearer ${savedToken.token}`, handle: savedToken.handle };
    }
    return { expired: true, handle: savedToken.handle };
  }
  return {};
}

async function ensureOriginCredentialOrToken(
  origin: string,
  explicitToken?: string,
  handleHint?: string,
): Promise<{ authHeader?: string }> {
  const resolved = await resolveAuthHeaderForOrigin(origin, explicitToken);
  if (resolved.authHeader) {
    return { authHeader: resolved.authHeader };
  }
  const [session, machine] = await Promise.all([
    new SessionManager().load(origin),
    new CredentialsManager().load(origin),
  ]);
  if (!session && !machine) {
    throw hubAuthRequiredError(origin, {
      expired: resolved.expired,
      handle: handleHint ?? resolved.handle,
    });
  }
  return {};
}

async function parseJsonSafely(response: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await response.text();
  if (!text) {
    return { ok: true, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = error.message.toLowerCase();
  return error.name === 'TypeError' || msg.includes('fetch failed') || msg.includes('econnrefused') || msg.includes('enotfound');
}

function networkDetail(error: unknown): string | undefined {
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code) {
      return cause.code;
    }
    return error.message;
  }
  return undefined;
}

async function request<T>(
  pathName: string,
  init: RequestInit,
  options: RegistryRequestOptions = {},
): Promise<T> {
  const target = await resolveRegistryTarget(options);
  const { authHeader } = await ensureOriginCredentialOrToken(target.origin, options.token, options.handle);

  const headers = new Headers(init.headers);
  if (authHeader) {
    headers.set('Authorization', authHeader);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = authHeader
      ? await fetch(`${target.baseUrl}${pathName}`, { ...init, headers, signal: controller.signal })
      : await gatewayApiFetch(
          `${target.baseUrl}${pathName}`,
          { ...init, headers, signal: controller.signal },
          { gatewayUrl: target.origin },
        );
    if (!response.ok) {
      const parsed = await parseJsonSafely(response);
      throw classifyRegistryHttpError(
        response.status,
        target.origin,
        pathName,
        parsed.ok ? parsed.value : undefined,
        { handle: options.handle },
      );
    }
    if (response.status === 204) { return undefined as T; }
    const parsed = await parseJsonSafely(response);
    if (!parsed.ok) {
      throw registryTransportError(target.origin, 'malformed');
    }
    return parsed.value as T;
  } catch (error) {
    if (error instanceof GatewayApiError) {
      throw error;
    }
    if (isAbortError(error)) {
      throw registryTransportError(target.origin, 'timeout');
    }
    if (isNetworkError(error)) {
      throw registryTransportError(target.origin, 'unreachable', networkDetail(error));
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unauthenticated origin-scoped POST strictly for public Hub author auth
 * endpoints (`/auth/signup`, `/auth/recover/code`, `/auth/hub/login`).
 * Never attaches Platform A's session, machine credentials, or tokens.
 */
export async function registryPublicAuthPost<T = unknown>(
  origin: string,
  pathName: string,
  body: Record<string, unknown>,
  options: { handle?: string; timeoutMs?: number } = {},
): Promise<T> {
  const canonicalOrigin = normalizeGatewayOrigin(origin);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${canonicalOrigin}${pathName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const parsed = await parseJsonSafely(response);
    if (!response.ok) {
      throw classifyRegistryHttpError(
        response.status,
        canonicalOrigin,
        pathName,
        parsed.ok ? parsed.value : undefined,
        { handle: options.handle },
      );
    }
    if (!parsed.ok || parsed.value === undefined) {
      throw registryTransportError(canonicalOrigin, 'malformed');
    }
    const payload = parsed.value;
    if (isRecord(payload) && payload.ok === true && isRecord(payload.data)) {
      return payload.data as T;
    }
    return payload as T;
  } catch (error) {
    if (error instanceof GatewayApiError) {
      throw error;
    }
    if (isAbortError(error)) {
      throw registryTransportError(canonicalOrigin, 'timeout');
    }
    if (isNetworkError(error)) {
      throw registryTransportError(canonicalOrigin, 'unreachable', networkDetail(error));
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function registryPost<T = unknown>(
  pathName: string,
  body: Record<string, unknown>,
  options: RegistryRequestOptions = {},
): Promise<T> {
  return request(pathName, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, options);
}

export async function registryPostMultipart<T = unknown>(
  pathName: string,
  tarball: Buffer,
  fields: Record<string, string>,
  authorHandle?: string,
  options: RegistryRequestOptions = {},
): Promise<T> {
  const form = new FormData();
  form.append('tarball', new Blob([tarball], { type: 'application/octet-stream' }), 'package.tgz');
  for (const [key, value] of Object.entries(fields)) { form.append(key, value); }

  let handle = authorHandle?.trim() || options.handle?.trim() || useEnv('KB_REGISTRY_AUTHOR_HANDLE')?.trim();
  if (!handle) {
    const target = await resolveRegistryTarget(options);
    const saved = await loadToken(target.origin);
    handle = saved?.handle?.trim();
  }

  return request(pathName, {
    method: 'POST',
    headers: handle ? { 'X-Author-Handle': handle } : {},
    body: form,
  }, { ...options, handle });
}

export function registryPatch<T = unknown>(
  pathName: string,
  body: Record<string, unknown>,
  options: RegistryRequestOptions = {},
): Promise<T> {
  return request(pathName, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, options);
}
