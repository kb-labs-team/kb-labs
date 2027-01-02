import { NextResponse } from 'next/server';
import { API_URL } from '@/lib/site-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 16_384;
const MAX_EVENTS_PER_BATCH = 25;
const UPSTREAM_TIMEOUT_MS = 4_000;
const TOKEN_TTL_MS = 10 * 60 * 1_000;
const EVENT_TYPE_RE = /^[a-z0-9_]{1,48}$/;

const ALLOWED_TAG_KEYS = new Set([
  'visitId',
  'path',
  'locale',
  'viewport',
  'referrer_host',
  'landing_path',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'section',
  'elapsed_ms',
  'depth',
  'action',
  'location',
  'meta',
  'max_scroll_pct',
  'last_section',
  'active_seconds',
  'converted',
  'command',
  'href',
  'label',
]);

interface GatewayCredentials {
  clientId: string;
  clientSecret: string;
}

interface CachedToken {
  accessToken: string;
  fetchedAt: number;
}

interface SanitizedEvent {
  source: 'kb-site';
  type: string;
  timestamp: string;
  tags: Record<string, string>;
}

let cachedCreds: GatewayCredentials | null = null;
let cachedToken: CachedToken | null = null;
let registerPromise: Promise<GatewayCredentials | null> | null = null;
let tokenPromise: Promise<string | null> | null = null;

function getGatewayUrl(): string {
  return (process.env.KB_ANALYTICS_API_URL || API_URL).replace(/\/+$/, '');
}

function stripQueryAndHash(raw: string): string {
  const qIndex = raw.indexOf('?');
  const hIndex = raw.indexOf('#');
  let end = raw.length;
  if (qIndex !== -1 && qIndex < end) end = qIndex;
  if (hIndex !== -1 && hIndex < end) end = hIndex;
  return raw.slice(0, end);
}

function sanitizeHref(raw: string): string {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 200);
  } catch {
    return stripQueryAndHash(trimmed).slice(0, 200);
  }
}

function sanitizeEvent(raw: unknown): SanitizedEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  if (typeof record.type !== 'string' || !EVENT_TYPE_RE.test(record.type)) {
    return null;
  }

  const tags: Record<string, string> = { tier: 'anonymous' };

  if (record.tags && typeof record.tags === 'object' && !Array.isArray(record.tags)) {
    for (const [key, value] of Object.entries(record.tags as Record<string, unknown>)) {
      if (!ALLOWED_TAG_KEYS.has(key) || typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (!trimmed) continue;

      if (key === 'path' || key === 'landing_path') {
        tags[key] = stripQueryAndHash(trimmed).slice(0, 200);
      } else if (key === 'href') {
        tags[key] = sanitizeHref(trimmed);
      } else {
        tags[key] = trimmed.slice(0, 160);
      }
    }
  }

  return {
    source: 'kb-site',
    type: record.type,
    timestamp: new Date().toISOString(),
    tags,
  };
}

async function getCredentials(): Promise<GatewayCredentials | null> {
  const envId = process.env.KB_ANALYTICS_CLIENT_ID;
  const envSecret = process.env.KB_ANALYTICS_CLIENT_SECRET;
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret };
  }

  if (cachedCreds) return cachedCreds;
  if (registerPromise) return registerPromise;

  const gateway = getGatewayUrl();
  registerPromise = (async () => {
    try {
      const res = await fetch(`${gateway}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'kb-site-web-proxy',
          namespaceId: 'analytics',
          capabilities: [],
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as Partial<GatewayCredentials>;
      if (typeof data.clientId !== 'string' || typeof data.clientSecret !== 'string') {
        return null;
      }
      cachedCreds = { clientId: data.clientId, clientSecret: data.clientSecret };
      return cachedCreds;
    } catch {
      return null;
    } finally {
      registerPromise = null;
    }
  })();

  return registerPromise;
}

async function getAccessToken(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedToken && Date.now() - cachedToken.fetchedAt < TOKEN_TTL_MS) {
    return cachedToken.accessToken;
  }
  if (forceRefresh) {
    cachedToken = null;
  }
  if (tokenPromise) return tokenPromise;

  const gateway = getGatewayUrl();
  tokenPromise = (async () => {
    try {
      const creds = await getCredentials();
      if (!creds) return null;

      const res = await fetch(`${gateway}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: creds.clientId,
          clientSecret: creds.clientSecret,
        }),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { accessToken?: unknown };
      if (typeof data.accessToken !== 'string' || !data.accessToken) return null;
      cachedToken = { accessToken: data.accessToken, fetchedAt: Date.now() };
      return data.accessToken;
    } catch {
      return null;
    } finally {
      tokenPromise = null;
    }
  })();

  return tokenPromise;
}

async function forwardEvents(events: SanitizedEvent[], isRetry = false): Promise<void> {
  const token = await getAccessToken(isRetry);
  if (!token) return;

  const gateway = getGatewayUrl();
  const res = await fetch(`${gateway}/telemetry/v1/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ events }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

  if (res.status === 401 && !isRetry) {
    cachedToken = null;
    await forwardEvents(events, true);
  }
}

async function readBodyWithinLimit(
  req: Request,
  limitBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' | 'read_error' }> {
  const contentLength = req.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > limitBytes) {
      await req.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'too_large' };
    }
  }

  if (!req.body) {
    return { ok: true, text: '' };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limitBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read_error' };
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return { ok: true, text: merged.toString('utf8') };
}

function getAllowedExtraOrigins(): Set<string> {
  const raw = process.env.EVENTS_ALLOWED_ORIGINS ?? '';
  const allowed = new Set<string>();
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin);
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return allowed;
}

function classifyOrigin(
  req: Request,
  rawOrigin: string,
): { allowed: true; origin: string; crossOrigin: boolean } | { allowed: false } {
  if (rawOrigin === 'null') {
    return { allowed: false };
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return { allowed: false };
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return { allowed: false };
  }

  const sameOrigins = new Set<string>();
  let reqProto = '';
  try {
    const reqUrl = new URL(req.url);
    sameOrigins.add(reqUrl.origin);
    reqProto = reqUrl.protocol;
  } catch {
    // ignore malformed req.url
  }

  // Prefer req.url.origin and Host (do not trust arbitrary X-Forwarded-Host;
  // matches runtime/nginx/sites/kblabs.ru proxy conventions).
  const host = req.headers.get('host')?.trim();
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (host && (forwardedProto === 'http' || forwardedProto === 'https')) {
    try {
      sameOrigins.add(new URL(`${forwardedProto}://${host}`).origin);
    } catch {
      // ignore invalid forwarded origin
    }
  } else if (host && (reqProto === 'http:' || reqProto === 'https:')) {
    try {
      sameOrigins.add(new URL(`${reqProto}//${host}`).origin);
    } catch {
      // ignore invalid host origin
    }
  }

  if (sameOrigins.has(parsedOrigin.origin)) {
    return { allowed: true, origin: parsedOrigin.origin, crossOrigin: false };
  }

  if (getAllowedExtraOrigins().has(parsedOrigin.origin)) {
    return { allowed: true, origin: parsedOrigin.origin, crossOrigin: true };
  }

  return { allowed: false };
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

export async function OPTIONS(req: Request): Promise<NextResponse> {
  const origin = req.headers.get('origin');
  if (!origin) {
    return new NextResponse(null, { status: 403 });
  }
  const decision = classifyOrigin(req, origin);
  if (!decision.allowed) {
    return new NextResponse(null, { status: 403 });
  }
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(decision.origin),
  });
}

export async function POST(req: Request): Promise<NextResponse> {
  const origin = req.headers.get('origin');
  let extraHeaders: Record<string, string> | undefined;
  if (origin !== null && origin !== '') {
    const decision = classifyOrigin(req, origin);
    if (!decision.allowed) {
      return new NextResponse(null, { status: 403 });
    }
    if (decision.crossOrigin) {
      extraHeaders = {
        'Access-Control-Allow-Origin': decision.origin,
        Vary: 'Origin',
      };
    }
  }

  const body = await readBodyWithinLimit(req, MAX_BODY_BYTES);
  if (!body.ok) {
    return new NextResponse(null, {
      status: body.reason === 'too_large' ? 413 : 400,
      headers: extraHeaders,
    });
  }

  const rawText = body.text;
  if (!rawText) {
    return new NextResponse(null, { status: 400, headers: extraHeaders });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new NextResponse(null, { status: 400, headers: extraHeaders });
  }

  let rawEvents: unknown[];
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { events?: unknown }).events)) {
    rawEvents = (parsed as { events: unknown[] }).events.slice(0, MAX_EVENTS_PER_BATCH);
  } else {
    rawEvents = [parsed];
  }

  const sanitized = rawEvents
    .map(sanitizeEvent)
    .filter((evt): evt is SanitizedEvent => evt !== null);

  if (sanitized.length === 0) {
    return new NextResponse(null, { status: 204, headers: extraHeaders });
  }

  try {
    await forwardEvents(sanitized);
  } catch {
    // Fire-and-forget: never expose upstream failures or credentials to the client.
  }

  return new NextResponse(null, { status: 204, headers: extraHeaders });
}
