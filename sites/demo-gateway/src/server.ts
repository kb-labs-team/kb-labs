/**
 * Pure `node:http` simulated Gateway server for S-412 interactive demos.
 *
 * - Per-session cookie isolation (`kb_demo_sid`)
 * - Real Server-Sent Events (SSE) for registry and workflow run updates
 * - Strict 16 KiB body size limit (returns HTTP 413)
 * - Handles both `/auth/*` and `/api/auth/*`
 */

import { isIP } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createUxError, createUxSuccess, httpStatusForErrorCode } from './envelope.js';
import { renderDemoBarScript } from './demo-bar.js';
import {
  DEMO_DEFAULT_PERMISSIONS,
  DEMO_TENANT_ID,
  DEMO_USER_EMAIL,
  DEMO_USER_ID,
  DemoSessionManager,
  DemoStoreError,
  PLATFORM_ALLOWED_METHODS,
  type DemoScenarioStore,
} from './store.js';

export const DEMO_SESSION_COOKIE = 'kb_demo_sid';
export const MAX_BODY_BYTES = 16_384;

export interface DemoGatewayServerOptions {
  maxSessions?: number;
  sessionTtlMs?: number;
  sseHeartbeatMs?: number;
  sseMaxLifetimeMs?: number;
  maxNewSessionsPerIpPerMinute?: number;
  maxSseStreamsPerIp?: number;
  trustProxy?: string;
  analyticsOrigin?: string;
  installBaseUrl?: string;
  now?: () => number;
}

export interface DemoGatewayServerHandle {
  server: Server;
  sessions: DemoSessionManager;
  close: () => Promise<void>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    this.name = 'PayloadTooLargeError';
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Request body must be valid JSON.');
    this.name = 'InvalidJsonError';
  }
}

function parseCookies(header?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto !== 'string') return false;
  const first = proto.split(',')[0]?.trim().toLowerCase();
  return first === 'https';
}

function setSessionCookie(req: IncomingMessage, res: ServerResponse, sessionId: string): void {
  const parts = [
    `${DEMO_SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-KB-Demo-Simulated': 'true',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJs(res: ServerResponse, script: string): void {
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': Buffer.byteLength(script, 'utf8'),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-KB-Demo-Simulated': 'true',
  });
  res.end(script);
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    result = ((result << 8) | n) >>> 0;
  }
  return result;
}

function expandIpv6ToBigInt(rawIp: string): bigint | null {
  const ip = rawIp.toLowerCase();
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  if (isIP(clean) !== 6) return null;

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4ToUint32(token);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? '');
  if (!left) return null;
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (!right) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function normalizeIp(rawIp: string): { family: 4; value: number } | { family: 6; value: bigint } | null {
  const trimmed = rawIp.trim().toLowerCase();
  if (!trimmed) return null;
  const v4 = parseIpv4ToUint32(trimmed);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = expandIpv6ToBigInt(trimmed);
  if (v6 === null) return null;
  // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d) to IPv4
  if ((v6 >> 32n) === 0xffffn) {
    return { family: 4, value: Number(v6 & 0xffffffffn) };
  }
  return { family: 6, value: v6 };
}

type IpMatcher = (ip: { family: 4; value: number } | { family: 6; value: bigint }) => boolean;

function createCidrMatcher(cidr: string): IpMatcher | null {
  const slash = cidr.indexOf('/');
  const ipPart = slash === -1 ? cidr : cidr.slice(0, slash);
  const parsed = normalizeIp(ipPart);
  if (!parsed) return null;

  if (parsed.family === 4) {
    const prefixLen = slash === -1 ? 32 : Number(cidr.slice(slash + 1));
    if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return null;
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    const network = (parsed.value & mask) >>> 0;
    return (candidate) => candidate.family === 4 && ((candidate.value & mask) >>> 0) === network;
  }

  const prefixLen = slash === -1 ? 128 : Number(cidr.slice(slash + 1));
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 128) return null;
  const allOnes = (1n << 128n) - 1n;
  const mask = prefixLen === 0 ? 0n : (allOnes << BigInt(128 - prefixLen)) & allOnes;
  const network = parsed.value & mask;
  return (candidate) => candidate.family === 6 && (candidate.value & mask) === network;
}

const TRUST_PROXY_PRESETS: Readonly<Record<string, readonly string[]>> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

function compileTrustProxyMatchers(spec = 'loopback'): IpMatcher[] {
  const matchers: IpMatcher[] = [];
  for (const rawEntry of spec.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    const preset = Object.hasOwn(TRUST_PROXY_PRESETS, entry) ? TRUST_PROXY_PRESETS[entry] : undefined;
    if (preset) {
      for (const cidr of preset) {
        const matcher = createCidrMatcher(cidr);
        if (matcher) matchers.push(matcher);
      }
      continue;
    }
    const matcher = createCidrMatcher(entry);
    if (matcher) matchers.push(matcher);
  }
  return matchers;
}

/**
 * Resolves the effective client IP, trusting `x-real-ip` / first `x-forwarded-for`
 * ONLY when `remoteAddress` matches `trustProxy` (default: `'loopback'`).
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  headers: IncomingMessage['headers'],
  trustProxy = 'loopback',
): string {
  const matchers = compileTrustProxyMatchers(trustProxy);
  return resolveClientIpWithMatchers(remoteAddress, headers, matchers);
}

function resolveClientIpWithMatchers(
  remoteAddress: string | undefined,
  headers: IncomingMessage['headers'],
  matchers: readonly IpMatcher[],
): string {
  const peer = remoteAddress?.trim() || 'unknown';
  const normalizedPeer = normalizeIp(peer);
  if (normalizedPeer && matchers.some((match) => match(normalizedPeer))) {
    const realIp = headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.split(',')[0]!.trim().slice(0, 64);
    }
    const forwardedFor = headers['x-forwarded-for'];
    if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
      return forwardedFor.split(',')[0]!.trim().slice(0, 64);
    }
  }
  return peer;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
      req.pause();
      req.on('error', () => undefined);
      throw new PayloadTooLargeError();
    }
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (totalBytes === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new InvalidJsonError());
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown, id?: string | number): void {
  if (res.writableEnded || res.destroyed) return;
  let frame = '';
  if (id !== undefined) {
    frame += `id: ${String(id)}\n`;
  }
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  res.write(frame);
}

const MAX_GLOBAL_SSE_STREAMS = 500;
const MAX_SESSION_SSE_STREAMS = 8;
const DEFAULT_MAX_SSE_STREAMS_PER_IP = 8;
const DEFAULT_SSE_MAX_LIFETIME_MS = 15 * 60_000;
const DEFAULT_MAX_NEW_SESSIONS_PER_IP_PER_MINUTE = 30;
const SESSION_RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 4096;

interface IpRateEntry {
  windowStart: number;
  count: number;
}

function resolveAnalyticsEndpoint(raw?: string): string {
  const value = (raw ?? '').trim();
  if (!value) return '/api/events';
  if (value.startsWith('/')) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '/api/events';
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/api/events';
    }
    return parsed.toString();
  } catch {
    return '/api/events';
  }
}

function openSseStream(
  req: IncomingMessage,
  res: ServerResponse,
  store: DemoScenarioStore,
  activeStreams: Set<() => void>,
  sseCountsByIp: Map<string, number>,
  clientIp: string,
  maxSseStreamsPerIp: number,
  heartbeatMs: number,
  maxLifetimeMs: number,
  onCleanup: () => void,
): (() => void) | null {
  const ipCount = sseCountsByIp.get(clientIp) ?? 0;
  if (
    activeStreams.size >= MAX_GLOBAL_SSE_STREAMS ||
    store.activeStreamCount >= MAX_SESSION_SSE_STREAMS ||
    ipCount >= maxSseStreamsPerIp
  ) {
    sendJson(
      res,
      429,
      createUxError('KB_RUNTIME_INPUT_INVALID', {
        message: 'Too many concurrent simulated event streams.',
        hint: 'Close an existing demo tab or retry shortly.',
      }),
    );
    return null;
  }

  let closed = false;
  let unregisterDisposer = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    if (lifetimeTimer !== undefined) clearTimeout(lifetimeTimer);
    unregisterDisposer();
    activeStreams.delete(cleanup);
    const nextCount = (sseCountsByIp.get(clientIp) ?? 1) - 1;
    if (nextCount <= 0) {
      sseCountsByIp.delete(clientIp);
    } else {
      sseCountsByIp.set(clientIp, nextCount);
    }
    onCleanup();
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  };

  sseCountsByIp.set(clientIp, ipCount + 1);
  activeStreams.add(cleanup);

  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-KB-Demo-Simulated': 'true',
    });
    res.flushHeaders?.();
    res.write(': connected\n\n');
  } catch {
    cleanup();
    return null;
  }

  heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write(': ping\n\n');
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  lifetimeTimer = setTimeout(cleanup, maxLifetimeMs);
  lifetimeTimer.unref?.();

  unregisterDisposer = store.registerStreamDisposer(cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);
  return cleanup;
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || undefined;
}

function normalizeAuthPath(pathname: string): string {
  return pathname.startsWith('/api/auth/') ? pathname.slice('/api'.length) : pathname;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createDemoGatewayServer(
  options: DemoGatewayServerOptions = {},
): DemoGatewayServerHandle {
  const now = options.now ?? (() => Date.now());
  const sessions = new DemoSessionManager({
    maxSessions: options.maxSessions,
    ttlMs: options.sessionTtlMs,
    now,
  });
  const heartbeatMs = options.sseHeartbeatMs ?? 15_000;
  const sseMaxLifetimeMs = options.sseMaxLifetimeMs ?? DEFAULT_SSE_MAX_LIFETIME_MS;
  const maxNewSessionsPerIpPerMinute =
    options.maxNewSessionsPerIpPerMinute ?? DEFAULT_MAX_NEW_SESSIONS_PER_IP_PER_MINUTE;
  const maxSseStreamsPerIp = options.maxSseStreamsPerIp ?? DEFAULT_MAX_SSE_STREAMS_PER_IP;
  const trustProxyMatchers = compileTrustProxyMatchers(options.trustProxy ?? 'loopback');
  const barScript = renderDemoBarScript({
    analyticsEndpoint: resolveAnalyticsEndpoint(options.analyticsOrigin),
    installBaseUrl: options.installBaseUrl ?? 'https://kblabs.ru',
  });
  const activeStreams = new Set<() => void>();
  const sseCountsByIp = new Map<string, number>();
  const sessionCreationRates = new Map<string, IpRateEntry>();

  const allowNewSessionForIp = (clientIp: string): boolean => {
    const nowMs = now();
    for (const [ip, entry] of sessionCreationRates) {
      if (nowMs - entry.windowStart >= SESSION_RATE_WINDOW_MS) {
        sessionCreationRates.delete(ip);
      }
    }
    const existing = sessionCreationRates.get(clientIp);
    if (!existing) {
      while (sessionCreationRates.size >= MAX_TRACKED_IPS) {
        const oldestIp = sessionCreationRates.keys().next().value;
        if (!oldestIp) break;
        sessionCreationRates.delete(oldestIp);
      }
      sessionCreationRates.set(clientIp, { windowStart: nowMs, count: 1 });
      return true;
    }
    if (existing.count >= maxNewSessionsPerIpPerMinute) {
      return false;
    }
    existing.count += 1;
    sessionCreationRates.delete(clientIp);
    sessionCreationRates.set(clientIp, existing);
    return true;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const requestId = randomUUID();
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://demo.local');
    } catch {
      sendJson(
        res,
        400,
        createUxError('KB_RUNTIME_INPUT_INVALID', {
          message: 'Malformed request URL.',
          correlationId: requestId,
        }),
      );
      return;
    }
    const rawPath = url.pathname;
    const authPath = normalizeAuthPath(rawPath);

    // Health check does not allocate a session cookie
    if (method === 'GET' && rawPath === '/health') {
      sendJson(res, 200, createUxSuccess({
        status: 'ok',
        simulated: true,
        sessions: sessions.size,
        maxSessions: sessions.maxSessions,
      }));
      return;
    }

    // Demo overlay JS does not require session allocation
    if (method === 'GET' && rawPath === '/demo/bar.js') {
      sendJs(res, barScript);
      return;
    }

    const clientIp = resolveClientIpWithMatchers(req.socket?.remoteAddress, req.headers, trustProxyMatchers);
    const cookies = parseCookies(req.headers.cookie);
    const existingSid = cookies[DEMO_SESSION_COOKIE];
    let session: { sessionId: string; store: DemoScenarioStore; isNew: boolean } | null =
      sessions.getExisting(existingSid);
    if (!session) {
      if (!allowNewSessionForIp(clientIp)) {
        sendJson(
          res,
          429,
          createUxError('KB_RUNTIME_INPUT_INVALID', {
            message: 'Too many demo sessions created from this IP address.',
            hint: 'Reuse your existing session or retry in a minute.',
            correlationId: requestId,
          }),
        );
        return;
      }
      session = sessions.createNew();
    }

    const { sessionId, store, isNew } = session;
    if (isNew) {
      setSessionCookie(req, res, sessionId);
    }

    try {
      await routeRequest({
        req,
        res,
        method,
        rawPath,
        authPath,
        requestId,
        clientIp,
        store,
        activeStreams,
        sseCountsByIp,
        maxSseStreamsPerIp,
        heartbeatMs,
        sseMaxLifetimeMs,
      });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.once('close', () => {
          if (!req.destroyed) req.destroy();
        });
        sendJson(
          res,
          413,
          createUxError('KB_RUNTIME_INPUT_INVALID', {
            message: err.message,
            hint: `Send JSON payloads smaller than ${MAX_BODY_BYTES} bytes.`,
            correlationId: requestId,
          }),
          { Connection: 'close' },
        );
        return;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(
          res,
          400,
          createUxError('KB_RUNTIME_INPUT_INVALID', {
            message: err.message,
            correlationId: requestId,
          }),
        );
        return;
      }
      if (err instanceof DemoStoreError) {
        sendJson(
          res,
          httpStatusForErrorCode(err.code),
          createUxError(err.code, {
            message: err.message,
            cause: err.options.cause,
            hint: err.options.hint,
            details: err.options.details,
            correlationId: requestId,
          }),
        );
        return;
      }
      sendJson(
        res,
        500,
        createUxError('KB_RUNTIME_INPUT_INVALID', {
          message: 'Unexpected simulated gateway error.',
          correlationId: requestId,
        }),
      );
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  const close = async (): Promise<void> => {
    for (const cleanup of [...activeStreams]) {
      cleanup();
    }
    sseCountsByIp.clear();
    sessionCreationRates.clear();
    sessions.close();
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  return { server, sessions, close };
}

interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  rawPath: string;
  authPath: string;
  requestId: string;
  clientIp: string;
  store: DemoScenarioStore;
  activeStreams: Set<() => void>;
  sseCountsByIp: Map<string, number>;
  maxSseStreamsPerIp: number;
  heartbeatMs: number;
  sseMaxLifetimeMs: number;
}

async function routeRequest(ctx: RouteContext): Promise<void> {
  const {
    req,
    res,
    method,
    rawPath,
    authPath,
    requestId,
    clientIp,
    store,
    activeStreams,
    sseCountsByIp,
    maxSseStreamsPerIp,
    heartbeatMs,
    sseMaxLifetimeMs,
  } = ctx;

  // ── Auth routes (`/auth/*` and `/api/auth/*`) ──────────────────────────────
  if (method === 'GET' && authPath === '/auth/me') {
    sendJson(res, 200, {
      userId: DEMO_USER_ID,
      email: DEMO_USER_EMAIL,
      username: 'demo',
      displayName: 'Demo Developer',
      tenantId: DEMO_TENANT_ID,
      namespaceId: DEMO_TENANT_ID,
    });
    return;
  }

  if (method === 'GET' && authPath === '/auth/permissions') {
    sendJson(res, 200, {
      permissions: [...DEMO_DEFAULT_PERMISSIONS],
      policyRevision: 1,
    });
    return;
  }

  if (method === 'POST' && authPath === '/auth/refresh') {
    sendJson(res, 200, createUxSuccess({ refreshed: true, simulated: true }));
    return;
  }

  if (method === 'POST' && authPath === '/auth/logout') {
    sendJson(res, 200, createUxSuccess({ loggedOut: true, simulated: true }));
    return;
  }

  if (method === 'GET' && authPath === '/auth/tokens') {
    sendJson(res, 200, { tokens: store.listTokens() });
    return;
  }

  if (method === 'POST' && authPath === '/auth/tokens') {
    const body = await readJsonBody(req);
    const created = store.createToken({
      name: typeof body.name === 'string' ? body.name : undefined,
      expiresInDays: typeof body.expiresInDays === 'number' ? body.expiresInDays : undefined,
      allowedProjectIds: body.allowedProjectIds as string[] | null | undefined,
      allowedPermissions: body.allowedPermissions as string[] | null | undefined,
    });
    sendJson(res, 201, created);
    return;
  }

  const revokeTokenMatch = /^\/auth\/tokens\/([^/]+)\/revoke$/.exec(authPath);
  if (method === 'POST' && revokeTokenMatch) {
    const tokenId = decodeSegment(revokeTokenMatch[1]!);
    const ok = store.revokeToken(tokenId);
    if (!ok) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: 'API token not found.',
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ revoked: true, id: tokenId }));
    return;
  }

  if (method === 'GET' && authPath === '/auth/apps') {
    sendJson(res, 200, createUxSuccess({ apps: store.listApps() }));
    return;
  }

  if (method === 'POST' && authPath === '/auth/apps') {
    const body = await readJsonBody(req);
    const created = store.createApp({
      name: typeof body.name === 'string' ? body.name : undefined,
      projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
      permissions: body.permissions,
    });
    sendJson(res, 201, createUxSuccess(created));
    return;
  }

  const revokeAppMatch = /^\/auth\/apps\/([^/]+)\/revoke$/.exec(authPath);
  if (method === 'POST' && revokeAppMatch) {
    const appId = decodeSegment(revokeAppMatch[1]!);
    const ok = store.revokeApp(appId);
    if (!ok) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: 'Platform app not found.',
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ revoked: true, appId }));
    return;
  }

  // ── Projects & Studio Registry ─────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/api/v1/projects') {
    sendJson(res, 200, createUxSuccess([store.getProject()]));
    return;
  }

  const registryMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/studio\/registry$/.exec(rawPath);
  if (method === 'GET' && registryMatch) {
    sendJson(res, 200, createUxSuccess(store.getRegistry()));
    return;
  }

  if (method === 'GET' && rawPath === '/api/v1/events/registry') {
    let unsubscribe = () => {};
    const cleanup = openSseStream(
      req,
      res,
      store,
      activeStreams,
      sseCountsByIp,
      clientIp,
      maxSseStreamsPerIp,
      heartbeatMs,
      sseMaxLifetimeMs,
      () => unsubscribe(),
    );
    if (!cleanup) return;
    const initial = store.getRegistry();
    writeSseEvent(res, 'registry', {
      type: 'registry.snapshot',
      rev: initial.rev,
      projectId: store.getProject().id,
      ts: initial.generatedAt,
      registry: initial,
    }, initial.rev);
    unsubscribe = store.subscribeRegistry((event) => {
      writeSseEvent(res, 'registry', event, event.rev);
    });
    return;
  }

  const pluginsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/plugins$/.exec(rawPath);
  if (method === 'GET' && pluginsMatch) {
    sendJson(res, 200, createUxSuccess({ plugins: store.getRegistry().plugins }));
    return;
  }

  const logsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/logs$/.exec(rawPath);
  if (method === 'GET' && logsMatch) {
    sendJson(res, 200, createUxSuccess({ logs: store.getLogs(), auditLog: store.getAuditLog() }));
    return;
  }

  const statsMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/analytics\/stats$/.exec(rawPath);
  if (method === 'GET' && statsMatch) {
    sendJson(res, 200, createUxSuccess(store.getAnalyticsStats()));
    return;
  }

  const llmUsageMatch = /^\/api\/v1\/projects\/([^/]+)\/rest\/adapters\/llm\/usage$/.exec(rawPath);
  if (method === 'GET' && llmUsageMatch) {
    sendJson(res, 200, createUxSuccess(store.getLlmUsage()));
    return;
  }

  const activityMatch =
    /^\/api\/v1\/projects\/([^/]+)\/rest\/activity\/([^/]+)$/.exec(rawPath) ??
    /^\/api\/v1\/activity\/([^/]+)$/.exec(rawPath);
  if (method === 'POST' && activityMatch) {
    const op = decodeSegment(activityMatch[activityMatch.length - 1]!);
    const body = await readJsonBody(req);
    if (op === 'interaction.answer' && typeof body.runId === 'string' && typeof body.action === 'string') {
      const resolved = store.resolveApproval({
        runId: body.runId,
        action: body.action,
        comment: typeof body.comment === 'string' ? body.comment : undefined,
      });
      sendJson(res, 200, createUxSuccess(resolved));
      return;
    }
    sendJson(res, 200, createUxSuccess({ op, interactions: store.listActivities() }));
    return;
  }

  // ── Platform API & Config Swap ─────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/platform/v1/adapters') {
    const adapters = Object.fromEntries(
      Object.entries(PLATFORM_ALLOWED_METHODS).map(([adapter, methods]) => [adapter, [...methods]]),
    );
    sendJson(res, 200, createUxSuccess({ adapters }));
    return;
  }

  const platformCallMatch = /^\/platform\/v1\/([^/]+)\/([^/]+)$/.exec(rawPath);
  if (method === 'POST' && platformCallMatch) {
    const adapter = decodeSegment(platformCallMatch[1]!);
    const adapterMethod = decodeSegment(platformCallMatch[2]!);
    const body = await readJsonBody(req);
    const args = Array.isArray(body.args) ? body.args : [];
    const result = store.invokePlatformAdapter(adapter, adapterMethod, args);
    sendJson(res, 200, createUxSuccess(result));
    return;
  }

  if (method === 'POST' && rawPath === '/api/v1/llm/chat/completions') {
    const body = await readJsonBody(req);
    const model = typeof body.model === 'string' ? body.model : undefined;
    sendJson(res, 200, createUxSuccess(store.simulateChatCompletion(model)));
    return;
  }

  if (method === 'GET' && rawPath === '/api/v1/admin/platform/config') {
    sendJson(res, 200, createUxSuccess(store.getPlatformConfig()));
    return;
  }

  if (method === 'POST' && rawPath === '/api/v1/admin/platform/config') {
    const body = await readJsonBody(req);
    const slot = typeof body.slot === 'string' ? body.slot : '';
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const snapshot = store.swapAdapter({ slot, provider });
    sendJson(res, 200, createUxSuccess(snapshot));
    return;
  }

  // ── Workflow Runs & SSE ────────────────────────────────────────────────────
  const workflowRunsMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs$/.exec(rawPath);
  if (workflowRunsMatch) {
    if (method === 'GET') {
      sendJson(res, 200, createUxSuccess({ runs: store.listWorkflowRuns() }));
      return;
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const started = store.startReleaseRun({
        targetBranch: typeof body.targetBranch === 'string' ? body.targetBranch : undefined,
        version: typeof body.version === 'string' ? body.version : undefined,
      });
      sendJson(res, 201, createUxSuccess(started));
      return;
    }
  }

  const workflowRunEventsMatch =
    /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)\/events$/.exec(rawPath) ??
    /^\/api\/v1\/projects\/([^/]+)\/rest\/workflows\/runs\/([^/]+)\/events$/.exec(rawPath);
  if (method === 'GET' && workflowRunEventsMatch) {
    const runId = decodeSegment(workflowRunEventsMatch[2]!);
    const run = store.getWorkflowRun(runId);
    if (!run) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: `Workflow run "${runId}" not found.`,
        correlationId: requestId,
      }));
      return;
    }
    let unsubscribe = () => {};
    const cleanup = openSseStream(
      req,
      res,
      store,
      activeStreams,
      sseCountsByIp,
      clientIp,
      maxSseStreamsPerIp,
      heartbeatMs,
      sseMaxLifetimeMs,
      () => unsubscribe(),
    );
    if (!cleanup) return;
    const history = store.getWorkflowEvents(runId);
    let sawDone = false;
    for (const ev of history) {
      writeSseEvent(res, 'workflow.event', ev, ev.sequence);
      if (ev.type === 'workflow.done') {
        sawDone = true;
      }
    }
    if (sawDone) {
      cleanup();
      return;
    }
    unsubscribe = store.subscribeWorkflow(runId, (ev) => {
      writeSseEvent(res, 'workflow.event', ev, ev.sequence);
      if (ev.type === 'workflow.done') {
        cleanup();
      }
    });
    return;
  }

  const workflowResolveMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)\/approvals\/resolve$/.exec(rawPath);
  if (method === 'POST' && workflowResolveMatch) {
    const runId = decodeSegment(workflowResolveMatch[2]!);
    const body = await readJsonBody(req);
    const action = typeof body.action === 'string' ? body.action : '';
    const resolved = store.resolveApproval({
      runId,
      action,
      comment: typeof body.comment === 'string' ? body.comment : undefined,
    });
    sendJson(res, 200, createUxSuccess(resolved));
    return;
  }

  const workflowRunDetailMatch = /^\/api\/v1\/projects\/([^/]+)\/workflow\/runs\/([^/]+)$/.exec(rawPath);
  if (method === 'GET' && workflowRunDetailMatch) {
    const runId = decodeSegment(workflowRunDetailMatch[2]!);
    const run = store.getWorkflowRun(runId);
    if (!run) {
      sendJson(res, 404, createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
        message: `Workflow run "${runId}" not found.`,
        correlationId: requestId,
      }));
      return;
    }
    sendJson(res, 200, createUxSuccess({ run }));
    return;
  }

  // ── Demo Control Endpoints ─────────────────────────────────────────────────
  if (method === 'GET' && rawPath === '/demo/state') {
    sendJson(res, 200, createUxSuccess(store.getSnapshot()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/reset') {
    sendJson(res, 200, createUxSuccess(store.reset()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/plugin-builder/draft') {
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt : undefined;
    sendJson(res, 200, createUxSuccess(store.draftPlugin(prompt)));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/plugin-builder/approve') {
    sendJson(res, 200, createUxSuccess(store.approvePlugin()));
    return;
  }

  if (method === 'POST' && rawPath === '/demo/cases/scoped-pat/invoke') {
    const body = await readJsonBody(req);
    const bearer = extractBearerToken(req);
    const outcome = store.invokeScopedCall({
      tokenId: typeof body.tokenId === 'string' ? body.tokenId : undefined,
      rawToken: bearer,
      permission: typeof body.permission === 'string' ? body.permission : '',
      action: typeof body.action === 'string' ? body.action : undefined,
      projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
    });
    if (outcome.allowed) {
      sendJson(res, 200, createUxSuccess({
        allowed: true,
        result: outcome.result,
        auditEntry: outcome.auditEntry,
      }));
      return;
    }
    sendJson(
      res,
      403,
      createUxError('KB_AUTH_FORBIDDEN', {
        details: { permission: outcome.permission },
        cause: outcome.reason,
        correlationId: requestId,
      }),
    );
    return;
  }

  sendJson(
    res,
    404,
    createUxError('KB_RUNTIME_RESOURCE_NOT_FOUND', {
      message: `Route ${method} ${rawPath} not found on simulated demo gateway.`,
      correlationId: requestId,
    }),
  );
}
