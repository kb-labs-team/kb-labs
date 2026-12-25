/**
 * @module @kb-labs/gateway-app/preview/routes
 *
 * Isolated registrable preview domain tunnel management and request routing (`S-424`).
 *
 * Security invariants:
 * - Preview domain must never equal, overlap, or share the registrable domain of Studio.
 * - Preview tokens are returned once on creation and persisted solely as SHA-256 hashes.
 * - All Studio cookies (`kb_access`, `kb_refresh`, `kb_csrf`, `__Host-*`) are stripped
 *   before upstream dispatch and from upstream `Set-Cookie` headers.
 * - Expired tunnels fail with `410` (`KB_ACTIVITY_EXPIRED`), unknown subdomains with `404`,
 *   missing/invalid credentials with `401`, and wrong-project/namespace callers with `403`.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
} from '@kb-labs/core-contracts';
import {
  ErrorEnvelopeError,
  createErrorEnvelope,
  type ICache,
} from '@kb-labs/core-platform';
import {
  CreatePreviewTunnelRequestSchema,
  type PreviewTunnelRecord,
} from '@kb-labs/gateway-contracts';
import type { IPolicyDecisionPoint, JwtConfig, UnifiedPolicyDecisionPoint } from '@kb-labs/gateway-auth';
import { sendAuthError } from '../auth/error-response.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import { extractBearerToken, gatewayRequestUrl, resolveToken } from '../auth/tokens.js';
import type { HostRegistry } from '../hosts/registry.js';

const STUDIO_COOKIE_NAMES: ReadonlySet<string> = new Set([
  'kb_access',
  'kb_refresh',
  'kb_csrf',
]);

const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PREVIEW_PLUGIN_ID = '@kb-labs/preview';
const PREVIEW_TOKEN_PREFIX = 'kbp_';

export const MIN_PREVIEW_TTL_MS = 5 * 60_000;
export const MAX_PREVIEW_TTL_MS = 24 * 60 * 60_000;

export function stripPreviewTokenFromUrl(rawUrl: string): string {
  const qIndex = rawUrl.indexOf('?');
  if (qIndex === -1) {
    return rawUrl;
  }
  const hashIndex = rawUrl.indexOf('#', qIndex);
  const path = rawUrl.slice(0, qIndex);
  const query = hashIndex === -1 ? rawUrl.slice(qIndex + 1) : rawUrl.slice(qIndex + 1, hashIndex);
  const hash = hashIndex === -1 ? '' : rawUrl.slice(hashIndex);
  const params = new URLSearchParams(query);
  if (!params.has('kb_preview_token')) {
    return rawUrl;
  }
  params.delete('kb_preview_token');
  const nextQuery = params.toString();
  return nextQuery ? `${path}?${nextQuery}${hash}` : `${path}${hash}`;
}

function buildSanitizedPreviewHeaders(
  headers: FastifyRequest['headers'],
  sanitizedCookieHeader: string | undefined,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'x-kb-preview-token' || lower === 'cookie') {
      continue;
    }
    out[lower] = value;
  }
  if (sanitizedCookieHeader !== undefined) {
    out.cookie = sanitizedCookieHeader;
  }
  return out;
}

/** Multi-label public suffixes for conservative registrable-domain comparison. */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.nz',
  'co.jp',
  'com.br',
  'com.cn',
  'co.in',
  'co.kr',
  'com.sg',
  'github.io',
  'gitlab.io',
  'vercel.app',
  'pages.dev',
  'netlify.app',
  'trycloudflare.com',
  'ngrok-free.app',
  'ngrok.io',
  'fly.dev',
  'onrender.com',
  'railway.app',
  'azurewebsites.net',
  'cloudfront.net',
  'herokuapp.com',
  'web.app',
  'firebaseapp.com',
  'workers.dev',
  'localhost.localdomain',
]);

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string): string {
  return sha256Buffer(value).toString('hex');
}

function isStudioCookieName(rawName: string): boolean {
  const lower = rawName.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  return STUDIO_COOKIE_NAMES.has(lower) || lower.startsWith('__host-');
}

/**
 * Strip all Studio authentication and CSRF cookies from a `Cookie` header.
 * Returns `undefined` if no non-Studio cookies remain.
 */
export function stripStudioCookies(cookieHeader?: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const kept: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    const name = eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex);
    if (!isStudioCookieName(name)) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

/**
 * Strip any upstream `Set-Cookie` entries attempting to write Studio cookie names.
 */
export function stripStudioSetCookies(
  headerValue: string | string[] | number | undefined,
): string | string[] | undefined {
  if (headerValue === undefined || typeof headerValue === 'number') {
    return undefined;
  }
  const list = Array.isArray(headerValue) ? headerValue : [headerValue];
  const filtered = list.filter((entry) => {
    const firstPart = entry.split(';', 1)[0] ?? '';
    const eqIndex = firstPart.indexOf('=');
    const name = eqIndex === -1 ? firstPart : firstPart.slice(0, eqIndex);
    return !isStudioCookieName(name);
  });
  if (filtered.length === 0) {
    return undefined;
  }
  return Array.isArray(headerValue) ? filtered : filtered[0];
}

function normalizeHostname(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('*.')) {
    value = value.slice(2);
  }
  // Strip optional port (avoid mangling bare IPv6 without brackets)
  const colonIdx = value.indexOf(':');
  if (colonIdx !== -1 && value.indexOf(':', colonIdx + 1) === -1) {
    value = value.slice(0, colonIdx);
  }
  value = value.replace(/^\.+|\.+$/g, '');
  return value;
}

function registrableDomainOf(hostname: string): string {
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length <= 2) {
    return labels.join('.');
  }
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Validate that the preview domain is isolated from the Studio domain.
 * Throws `ErrorEnvelopeError` with `KB_HOST_EXPOSURE_REFUSED` on collision.
 */
export function validatePreviewDomainIsolation(
  previewDomain: string,
  studioDomain?: string,
  options?: { readonly authEnabled?: boolean },
): string {
  const normalizedPreview = normalizeHostname(previewDomain);
  if (!normalizedPreview || normalizedPreview.includes('/') || normalizedPreview.includes(' ')) {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_HOST_EXPOSURE_REFUSED', {
        details: { bindHost: previewDomain },
        message: `Invalid preview domain "${previewDomain}".`,
        hint: 'Configure a dedicated registrable domain for preview tunnels (for example kbpreview.dev).',
      }),
    );
  }

  if (!studioDomain || studioDomain.trim() === '') {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_HOST_EXPOSURE_REFUSED', {
        details: { bindHost: previewDomain },
        message: 'Studio domain must be configured alongside preview domain.',
        hint: 'Set studioDomain to a separate registrable domain from previewDomain so isolation can be enforced.',
      }),
    );
  }

  const normalizedStudio = normalizeHostname(studioDomain);
  const equal = normalizedPreview === normalizedStudio;
  const subdomainOverlap =
    normalizedPreview.endsWith(`.${normalizedStudio}`) ||
    normalizedStudio.endsWith(`.${normalizedPreview}`);
  const sameRegistrable =
    Boolean(normalizedStudio) &&
    registrableDomainOf(normalizedPreview) === registrableDomainOf(normalizedStudio);

  if (equal || subdomainOverlap || sameRegistrable) {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_HOST_EXPOSURE_REFUSED', {
        details: { bindHost: previewDomain },
        message: `Preview domain "${normalizedPreview}" must be isolated from Studio domain "${normalizedStudio}".`,
        hint: 'Use a separate registrable domain for preview tunnels so Studio cookies cannot leak.',
      }),
    );
  }

  return normalizedPreview;
}

function isUnifiedPdp(pdp?: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(
    pdp &&
      'enumerateScopedPermissions' in pdp &&
      typeof pdp.enumerateScopedPermissions === 'function',
  );
}

interface StoredPreviewTunnel {
  readonly record: PreviewTunnelRecord;
  readonly tokenHashHex: string;
}

export interface PreviewProxyContext {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly tunnel: PreviewTunnelRecord;
  readonly sanitizedCookieHeader: string | undefined;
  readonly sanitizedHeaders: Record<string, string | string[] | undefined>;
  readonly targetUrl: string;
}

export type PreviewProxyHandler = (
  ctx: PreviewProxyContext,
) => Promise<FastifyReply | unknown> | FastifyReply | unknown;

export interface PreviewTunnelOptions {
  readonly previewDomain: string;
  readonly studioDomain?: string;
  readonly authEnabled?: boolean;
  readonly pdp?: IPolicyDecisionPoint;
  readonly cache: ICache;
  readonly jwtConfig: JwtConfig;
  readonly hostRegistry?: Pick<HostRegistry, 'get'> & Partial<Pick<HostRegistry, 'resolveToken'>>;
  readonly previewProxy?: PreviewProxyHandler;
  readonly now?: () => number;
  readonly resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
}

export class PreviewTunnelManager {
  readonly previewDomain: string;
  private readonly now: () => number;
  private readonly byId = new Map<string, StoredPreviewTunnel>();
  private readonly idBySubdomain = new Map<string, string>();

  constructor(
    previewDomain: string,
    studioDomain?: string,
    now: () => number = Date.now,
    options?: { readonly authEnabled?: boolean },
  ) {
    this.previewDomain = validatePreviewDomainIsolation(previewDomain, studioDomain, options);
    this.now = now;
  }

  create(input: {
    projectId: string;
    namespaceId: string;
    hostId: string;
    targetPort: number;
    subdomain?: string;
    ttlMs: number;
    createdByUserId: string;
  }): { record: PreviewTunnelRecord; previewToken: string } | { conflict: true; subdomain: string } | { invalidSubdomain: true; subdomain: string } {
    const rawSubdomain = (input.subdomain ?? `pv-${randomBytes(6).toString('hex')}`)
      .trim()
      .toLowerCase();
    if (!SUBDOMAIN_LABEL_RE.test(rawSubdomain)) {
      return { invalidSubdomain: true, subdomain: rawSubdomain };
    }
    const existingId = this.idBySubdomain.get(rawSubdomain);
    if (existingId) {
      const existing = this.byId.get(existingId);
      if (existing && existing.record.expiresAt > this.now()) {
        return { conflict: true, subdomain: rawSubdomain };
      }
      if (existing) {
        this.byId.delete(existingId);
        this.idBySubdomain.delete(rawSubdomain);
      }
    }

    const createdAt = this.now();
    const tunnelId = `prev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const previewToken = `${PREVIEW_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    const record: PreviewTunnelRecord = {
      tunnelId,
      projectId: input.projectId,
      namespaceId: input.namespaceId,
      hostId: input.hostId,
      targetPort: input.targetPort,
      subdomain: rawSubdomain,
      publicUrl: `https://${rawSubdomain}.${this.previewDomain}`,
      createdByUserId: input.createdByUserId,
      createdAt,
      expiresAt: createdAt + input.ttlMs,
      ttlMs: input.ttlMs,
    };

    this.byId.set(tunnelId, {
      record,
      tokenHashHex: sha256Hex(previewToken),
    });
    this.idBySubdomain.set(rawSubdomain, tunnelId);
    return { record, previewToken };
  }

  getById(tunnelId: string): PreviewTunnelRecord | null {
    return this.byId.get(tunnelId)?.record ?? null;
  }

  getBySubdomain(subdomain: string): StoredPreviewTunnel | null {
    const id = this.idBySubdomain.get(subdomain.trim().toLowerCase());
    if (!id) {
      return null;
    }
    return this.byId.get(id) ?? null;
  }

  list(namespaceId: string, projectId?: string): PreviewTunnelRecord[] {
    const out: PreviewTunnelRecord[] = [];
    for (const entry of this.byId.values()) {
      if (entry.record.namespaceId !== namespaceId) {
        continue;
      }
      if (projectId !== undefined && entry.record.projectId !== projectId) {
        continue;
      }
      out.push(entry.record);
    }
    return out;
  }

  delete(tunnelId: string): boolean {
    const entry = this.byId.get(tunnelId);
    if (!entry) {
      return false;
    }
    this.byId.delete(tunnelId);
    if (this.idBySubdomain.get(entry.record.subdomain) === tunnelId) {
      this.idBySubdomain.delete(entry.record.subdomain);
    }
    return true;
  }

  revoke(tunnelId: string): boolean {
    return this.delete(tunnelId);
  }

  verifyToken(entry: StoredPreviewTunnel, candidateToken: string): boolean {
    if (!candidateToken) {
      return false;
    }
    const candidateHash = sha256Buffer(candidateToken);
    const storedHash = Buffer.from(entry.tokenHashHex, 'hex');
    if (candidateHash.length !== storedHash.length) {
      return false;
    }
    return timingSafeEqual(candidateHash, storedHash);
  }

  extractSubdomain(hostHeader?: string): string | null {
    if (!hostHeader) {
      return null;
    }
    const host = normalizeHostname(hostHeader);
    const suffix = `.${this.previewDomain}`;
    if (host === this.previewDomain) {
      return '';
    }
    if (!host.endsWith(suffix)) {
      return null;
    }
    const sub = host.slice(0, -suffix.length);
    return sub || null;
  }

  isExpired(record: PreviewTunnelRecord): boolean {
    return record.expiresAt <= this.now();
  }
}

async function authorizePreviewAdminProject(
  request: FastifyRequest,
  projectId: string,
  options: { readonly authEnabled?: boolean; readonly pdp?: IPolicyDecisionPoint },
): Promise<{ ok: true } | { ok: false; permission: string }> {
  if (options.authEnabled !== true) {
    return { ok: true };
  }
  if (!isUnifiedPdp(options.pdp)) {
    return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
  }
  const auth = request.authContext;
  if (!auth) {
    return { ok: false, permission: PERMISSIONS.PROJECTS_READ };
  }
  const principal = request.principal ?? authContextToPrincipal(auth);
  const scoped = await options.pdp.enumerateScopedPermissions(principal, { projectId });
  const required = [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId(PREVIEW_PLUGIN_ID)];
  for (const perm of required) {
    if (!permissionSetAllows(scoped.permissions, perm)) {
      return { ok: false, permission: perm };
    }
  }
  return { ok: true };
}

/**
 * Install the early `onRequest` hook and `onSend` Set-Cookie sanitizer for
 * requests targeting `*.<previewDomain>`.
 */
export function registerPreviewDomainHook(
  app: FastifyInstance,
  manager: PreviewTunnelManager,
  options: PreviewTunnelOptions,
): void {
  const previewHosts = new WeakSet<FastifyRequest>();

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const subdomain = manager.extractSubdomain(request.headers.host);
    if (subdomain === null) {
      return;
    }
    previewHosts.add(request);
    const correlationId = String(request.id);

    // Always strip Studio cookies before any further processing or upstream dispatch.
    const sanitizedCookieHeader = stripStudioCookies(request.headers.cookie);
    if (sanitizedCookieHeader !== undefined) {
      request.headers.cookie = sanitizedCookieHeader;
    } else {
      delete request.headers.cookie;
    }

    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');

    const stored = subdomain ? manager.getBySubdomain(subdomain) : null;
    if (!stored) {
      return reply.code(404).send({
        ok: false,
        error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
          correlationId,
          message: 'Preview tunnel not found.',
        }),
      });
    }

    if (manager.isExpired(stored.record)) {
      return reply.code(410).send({
        ok: false,
        error: createErrorEnvelope('KB_ACTIVITY_EXPIRED', {
          correlationId,
          message: 'Preview tunnel has expired.',
          hint: 'Create a new preview tunnel.',
        }),
      });
    }

    if (options.resolveProjectResidency) {
      const residency = await options.resolveProjectResidency(
        stored.record.projectId,
        stored.record.namespaceId,
      );
      if (residency === 'local-only') {
        manager.revoke(stored.record.tunnelId);
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
            correlationId,
            details: { path: `projects/${stored.record.projectId}/executionResidency` },
            message: `Project "${stored.record.projectId}" is locked to local-only residency; preview tunnel has been revoked.`,
          }),
        });
      }
    }

    const headerPreviewToken =
      typeof request.headers['x-kb-preview-token'] === 'string'
        ? request.headers['x-kb-preview-token'].trim()
        : undefined;
    const rawQuery = request.raw.url?.includes('?')
      ? new URLSearchParams(request.raw.url.slice(request.raw.url.indexOf('?') + 1))
      : undefined;
    const queryPreviewToken = rawQuery?.get('kb_preview_token')?.trim() || undefined;
    const bearer = extractBearerToken(request.headers.authorization) ?? undefined;
    const bearerPreviewToken = bearer?.startsWith(PREVIEW_TOKEN_PREFIX) ? bearer : undefined;
    const candidatePreviewToken =
      headerPreviewToken ?? queryPreviewToken ?? bearerPreviewToken;

    let authorized = false;
    if (candidatePreviewToken !== undefined) {
      authorized = manager.verifyToken(stored, candidatePreviewToken);
      if (!authorized) {
        return reply.code(401).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_REQUIRED', {
            correlationId,
            details: { gatewayUrl: gatewayRequestUrl(request), reason: 'invalid' },
            message: 'Invalid preview token.',
          }),
        });
      }
    } else if (bearer) {
      const hostTokenResolver = options.hostRegistry?.resolveToken
        ? { resolveToken: (token: string) => options.hostRegistry!.resolveToken!(token) }
        : undefined;
      const verification = await resolveToken(
        bearer,
        options.cache,
        options.jwtConfig,
        hostTokenResolver,
      );
      if (!verification.ok) {
        return reply.code(401).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_REQUIRED', {
            correlationId,
            details: { gatewayUrl: gatewayRequestUrl(request), reason: 'invalid' },
          }),
        });
      }
      const auth = verification.payload;
      if (auth.namespaceId !== stored.record.namespaceId) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId,
            details: { permission: PERMISSIONS.PROJECTS_READ },
            message: 'Caller namespace does not match preview tunnel namespace.',
          }),
        });
      }
      if (isUnifiedPdp(options.pdp)) {
        const principal = authContextToPrincipal(auth);
        const scoped = await options.pdp.enumerateScopedPermissions(principal, {
          projectId: stored.record.projectId,
        });
        for (const perm of [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId(PREVIEW_PLUGIN_ID)]) {
          if (!permissionSetAllows(scoped.permissions, perm)) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                correlationId,
                details: { permission: perm },
                message: `Caller lacks required permission "${perm}" for preview tunnel.`,
              }),
            });
          }
        }
      } else if (options.authEnabled === true) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId,
            details: { permission: PERMISSIONS.PROJECTS_READ },
            message: 'Authoritative policy decision point is required for preview authorization in secured mode.',
          }),
        });
      } else if (auth.projectId && auth.projectId !== stored.record.projectId) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId,
            details: { permission: PERMISSIONS.PROJECTS_READ },
            message: 'Caller token is scoped to a different project.',
          }),
        });
      }
      authorized = true;
    }

    if (!authorized) {
      return reply.code(401).send({
        ok: false,
        error: createErrorEnvelope('KB_AUTH_REQUIRED', {
          correlationId,
          details: { gatewayUrl: gatewayRequestUrl(request), reason: 'missing' },
          message: 'Preview token or project authorization required.',
        }),
      });
    }

    const sanitizedPath = stripPreviewTokenFromUrl(request.raw.url ?? '/');
    const targetUrl = `http://127.0.0.1:${stored.record.targetPort}${sanitizedPath}`;
    const sanitizedHeaders = buildSanitizedPreviewHeaders(request.headers, sanitizedCookieHeader);
    if (options.previewProxy) {
      const result = await options.previewProxy({
        request,
        reply,
        tunnel: stored.record,
        sanitizedCookieHeader,
        sanitizedHeaders,
        targetUrl,
      });
      if (!reply.sent) {
        return reply.send(result);
      }
      return reply;
    }

    return reply.code(200).send({
      ok: true,
      data: {
        tunnelId: stored.record.tunnelId,
        projectId: stored.record.projectId,
        hostId: stored.record.hostId,
        targetPort: stored.record.targetPort,
        subdomain: stored.record.subdomain,
        publicUrl: stored.record.publicUrl,
        expiresAt: stored.record.expiresAt,
      },
    });
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (!previewHosts.has(request)) {
      return payload;
    }
    const existing = reply.getHeader('set-cookie');
    if (existing !== undefined) {
      const sanitized = stripStudioSetCookies(existing);
      reply.removeHeader('set-cookie');
      if (sanitized !== undefined) {
        reply.header('set-cookie', sanitized);
      }
    }
    const rawExisting = reply.raw.getHeader('set-cookie');
    if (rawExisting !== undefined) {
      const sanitized = stripStudioSetCookies(rawExisting);
      reply.raw.removeHeader('set-cookie');
      if (sanitized !== undefined) {
        reply.raw.setHeader('set-cookie', sanitized);
      }
    }
    return payload;
  });
}

export interface PreviewRouteOptions {
  readonly authEnabled?: boolean;
  readonly pdp?: IPolicyDecisionPoint;
  readonly hostRegistry?: Pick<HostRegistry, 'get'> & Partial<Pick<HostRegistry, 'resolveToken'>>;
  readonly resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
}

/**
 * Register preview tunnel control-plane routes inside the authenticated gateway scope.
 */
export function registerPreviewRoutes(
  app: FastifyInstance,
  manager: PreviewTunnelManager,
  options: PreviewRouteOptions = {},
): void {
  app.post(
    '/api/v1/previews',
    { config: { ux: 'raw' }, schema: { tags: ['Previews'], summary: 'Create an isolated preview tunnel', hide: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const parsed = CreatePreviewTunnelRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            correlationId: String(request.id),
            message: 'Invalid preview tunnel request.',
            details: { field: parsed.error.issues[0]?.path.join('.') || 'body' },
          }),
        });
      }

      const data = parsed.data;
      if (data.ttlMs < MIN_PREVIEW_TTL_MS || data.ttlMs > MAX_PREVIEW_TTL_MS) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            correlationId: String(request.id),
            details: { field: 'ttlMs' },
            message: `ttlMs must be between ${MIN_PREVIEW_TTL_MS} (5m) and ${MAX_PREVIEW_TTL_MS} (24h).`,
          }),
        });
      }
      if (
        options.authEnabled !== false &&
        data.namespaceId !== undefined &&
        data.namespaceId !== auth.namespaceId
      ) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId: String(request.id),
            details: { permission: 'preview namespace' },
            message: `Cannot create preview tunnel in namespace "${data.namespaceId}".`,
          }),
        });
      }

      const authz = await authorizePreviewAdminProject(request, data.projectId, options);
      if (!authz.ok) {
        return sendAuthError(reply, 403, authz.permission);
      }

      const targetNamespaceId = data.namespaceId ?? auth.namespaceId;
      if (options.resolveProjectResidency) {
        const residency = await options.resolveProjectResidency(data.projectId, targetNamespaceId);
        if (residency === 'local-only') {
          return reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
              correlationId: String(request.id),
              details: { path: `projects/${data.projectId}/executionResidency` },
              message: `Project "${data.projectId}" is locked to local-only residency; preview tunnels cannot be created.`,
            }),
          });
        }
      }

      const targetHostId = data.hostId ?? 'local';
      if (options.hostRegistry) {
        const host = await options.hostRegistry.get(targetHostId, auth.namespaceId);
        const assigned = Boolean(
          host &&
            (host.projectId === data.projectId ||
              (Array.isArray(host.projectIds) && host.projectIds.includes(data.projectId))),
        );
        if (!assigned) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              correlationId: String(request.id),
              details: { permission: 'preview host assignment' },
              message: `Host "${targetHostId}" does not exist in namespace or is not assigned to project "${data.projectId}".`,
            }),
          });
        }
      }

      const created = manager.create({
        projectId: data.projectId,
        namespaceId: targetNamespaceId,
        hostId: targetHostId,
        targetPort: data.targetPort,
        subdomain: data.subdomain,
        ttlMs: data.ttlMs,
        createdByUserId: auth.userId,
      });

      if ('invalidSubdomain' in created) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            correlationId: String(request.id),
            details: { field: 'subdomain' },
            message: `Invalid preview subdomain "${created.subdomain}".`,
          }),
        });
      }
      if ('conflict' in created) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
            correlationId: String(request.id),
            details: { path: `previews/${created.subdomain}` },
            message: `Preview subdomain "${created.subdomain}" is already active.`,
            hint: 'Choose a different subdomain or wait for the active tunnel to expire.',
          }),
        });
      }

      return reply.code(201).send({
        ok: true,
        data: {
          ...created.record,
          previewToken: created.previewToken,
        },
      });
    },
  );

  app.get(
    '/api/v1/previews',
    { config: { ux: 'raw' }, schema: { tags: ['Previews'], summary: 'List preview tunnels', hide: true } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const query = request.query as { projectId?: string } | undefined;
      const projectId =
        typeof query?.projectId === 'string' && query.projectId.trim() !== ''
          ? query.projectId.trim()
          : undefined;
      if (projectId) {
        const authz = await authorizePreviewAdminProject(request, projectId, options);
        if (!authz.ok) {
          return sendAuthError(reply, 403, authz.permission);
        }
      }

      const candidates = manager.list(auth.namespaceId, projectId);
      const previews: PreviewTunnelRecord[] = [];
      for (const tunnel of candidates) {
        const authz = await authorizePreviewAdminProject(request, tunnel.projectId, options);
        if (authz.ok) {
          previews.push(tunnel);
        }
      }

      return reply.code(200).send({
        ok: true,
        data: { previews },
      });
    },
  );

  app.delete<{ Params: { tunnelId: string } }>(
    '/api/v1/previews/:tunnelId',
    { config: { ux: 'raw' }, schema: { tags: ['Previews'], summary: 'Revoke a preview tunnel', hide: true } },
    async (request, reply) => {
      const auth = request.authContext;
      if (!auth) {
        return sendAuthError(reply, 401);
      }
      const { tunnelId } = request.params;
      const existing = manager.getById(tunnelId);
      if (!existing) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            correlationId: String(request.id),
            message: 'Preview tunnel not found.',
          }),
        });
      }
      if (existing.namespaceId !== auth.namespaceId) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId: String(request.id),
            details: { permission: 'preview namespace' },
            message: 'Preview tunnel belongs to another namespace.',
          }),
        });
      }
      const authz = await authorizePreviewAdminProject(request, existing.projectId, options);
      if (!authz.ok) {
        return sendAuthError(reply, 403, authz.permission);
      }
      manager.delete(tunnelId);
      return reply.code(204).send();
    },
  );
}
