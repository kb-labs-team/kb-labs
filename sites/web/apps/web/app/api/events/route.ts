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

export async function POST(req: Request): Promise<NextResponse> {
  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return new NextResponse(null, { status: 400 });
  }

  if (!rawText || Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
    return new NextResponse(null, { status: 400 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return new NextResponse(null, { status: 400 });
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
    return new NextResponse(null, { status: 204 });
  }

  try {
    await forwardEvents(sanitized);
  } catch {
    // Fire-and-forget: never expose upstream failures or credentials to the client.
  }

  return new NextResponse(null, { status: 204 });
}
