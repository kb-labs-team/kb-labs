/**
 * Two-tier privacy-first website analytics backed by KB Labs Gateway.
 *
 * Tier 1 — Anonymous cookieless (default, before consent):
 *   • Zero cookies, zero localStorage, zero sessionStorage writes.
 *   • Ephemeral visitId + landing attribution + converted flag live in JS RAM only.
 *   • Sent via first-party POST /api/events proxy (strips IP & User-Agent).
 *   • Allowed attribution: landing_path, referrer_host, utm_source, utm_medium, utm_campaign.
 *
 * Tier 2 — Consented (after localStorage['cookie-consent'] === 'accepted'):
 *   • Persistent anonymous deviceId + credentials in localStorage['kb_analytics'].
 *   • Tab-scoped sessionId, landing attribution (incl. utm_content/utm_term), and
 *     converted state in sessionStorage.
 *   • Sent via KBPlatform SDK directly to KB Labs Gateway.
 *
 * All tracking is fire-and-forget. Errors are silently dropped so analytics
 * never affects page rendering.
 */

import { KBPlatform, type TelemetryEvent } from '@kb-labs/sdk/platform';
import { API_URL } from '@/lib/site-config';

const GATEWAY = API_URL;
const CREDS_KEY = 'kb_analytics';
const SESSION_KEY = 'kb_analytics_session';
const ATTR_KEY = 'kb_analytics_attr';
const CONVERTED_KEY = 'kb_analytics_converted';

const ANON_ENDPOINT = '/api/events';
const ANON_BATCH_SIZE = 10;
const ANON_FLUSH_INTERVAL_MS = 4_000;

const ALL_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const;
const TIER1_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'] as const;

/** Dispatched by CookieBanner when the user accepts or declines. */
export const CONSENT_EVENT = 'kb:consent';

export type Tags = Record<string, string | undefined>;

/** Events considered a meaningful conversion for drop-off analysis. */
export const CONVERSION_EVENTS = new Set([
  'cta_install',
  'cta_codespaces',
  'cta_github',
  'install_cta_copy',
  'install_cta_click',
]);

// ── types ─────────────────────────────────────────────────────────────────

interface StoredCredentials {
  deviceId: string;
  clientId: string;
  clientSecret: string;
}

interface QueuedAnonEvent {
  type: string;
  tags: Record<string, string>;
}

export interface PageExitSummary {
  path: string;
  locale: string;
  maxScrollPct: number;
  lastSection: string;
  activeSeconds: number;
  converted: boolean;
}

// ── module state (RAM only for Tier 1) ────────────────────────────────────

let _initPromise: Promise<KBPlatform | null> | null = null;
let _visitId: string | undefined;
let _memoryAttr: Tags | null = null;
let _memoryConverted = false;
let _anonQueue: QueuedAnonEvent[] = [];
let _anonFlushTimer: ReturnType<typeof setTimeout> | null = null;
let _analyticsEnabled = true;
let _anonymousAnalyticsEnabled = true;

/** Apply runtime kill-switches loaded from /api/config. */
export function setAnalyticsRuntimeFlags(flags: { enabled?: boolean; anonymousEnabled?: boolean }): void {
  if (typeof flags.enabled === 'boolean') _analyticsEnabled = flags.enabled;
  if (typeof flags.anonymousEnabled === 'boolean') _anonymousAnalyticsEnabled = flags.anonymousEnabled;
}

// ── consent ───────────────────────────────────────────────────────────────

export function isConsentGiven(): boolean {
  try {
    return localStorage.getItem('cookie-consent') === 'accepted';
  } catch {
    return false;
  }
}

// ── credentials (Tier 2 only) ─────────────────────────────────────────────

function loadCredentials(): StoredCredentials | null {
  try {
    return JSON.parse(localStorage.getItem(CREDS_KEY) ?? 'null') as StoredCredentials | null;
  } catch {
    return null;
  }
}

function saveCredentials(creds: StoredCredentials): void {
  try {
    localStorage.setItem(CREDS_KEY, JSON.stringify(creds));
  } catch {}
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

// ── ephemeral & session state ─────────────────────────────────────────────

function getVisitId(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  if (!_visitId) {
    _visitId = generateId().slice(0, 16);
  }
  return _visitId;
}

function getSessionId(): string | undefined {
  if (typeof window === 'undefined' || !isConsentGiven()) return undefined;
  try {
    let id = sessionStorage.getItem(SESSION_KEY);
    if (!id) {
      id = generateId().slice(0, 16);
      sessionStorage.setItem(SESSION_KEY, id);
    }
    return id;
  } catch {
    return undefined;
  }
}

function getViewportBucket(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window.innerWidth;
  if (w < 640) return 'mobile';
  if (w < 1024) return 'tablet';
  return 'desktop';
}

function getReferrerHost(): string | undefined {
  if (typeof document === 'undefined' || !document.referrer) return undefined;
  try {
    return new URL(document.referrer).hostname || undefined;
  } catch {
    return undefined;
  }
}

function cleanTags(input: Tags): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

export function utmTags(): Tags {
  if (typeof window === 'undefined') return {};
  const p = new URLSearchParams(window.location.search);
  const utm: Tags = {};
  for (const key of ALL_UTM_KEYS) {
    const val = p.get(key);
    if (val) utm[key] = val;
  }
  return utm;
}

function readStoredAttribution(): Tags | null {
  if (typeof window === 'undefined' || !isConsentGiven()) return null;
  try {
    const existing = sessionStorage.getItem(ATTR_KEY);
    return existing ? (JSON.parse(existing) as Tags) : null;
  } catch {
    return null;
  }
}

function writeStoredAttribution(attr: Tags): void {
  if (typeof window === 'undefined' || !isConsentGiven()) return;
  try {
    sessionStorage.setItem(ATTR_KEY, JSON.stringify(cleanTags(attr)));
  } catch {}
}

/**
 * Capture initial landing attribution in RAM without touching browser storage.
 * If the current URL contains new UTM parameters, refresh the stored UTM fields
 * so returning in the same tab from a new campaign updates attribution.
 */
export function captureLandingAttribution(): void {
  if (typeof window === 'undefined') return;
  const currentUtms = utmTags();
  const hasNewUtms = Object.keys(currentUtms).length > 0;

  if (!_memoryAttr) {
    const persisted = readStoredAttribution();
    if (persisted) {
      _memoryAttr = { ...persisted };
    } else {
      _memoryAttr = cleanTags({
        landing_path: window.location.pathname,
        referrer_host: getReferrerHost(),
      });
    }
  }

  if (hasNewUtms) {
    const updated: Tags = { ..._memoryAttr };
    for (const key of ALL_UTM_KEYS) {
      delete updated[key];
    }
    Object.assign(updated, currentUtms);
    if (!updated.landing_path) {
      updated.landing_path = window.location.pathname;
    }
    _memoryAttr = cleanTags(updated);
  }

  if (isConsentGiven() && (hasNewUtms || !readStoredAttribution())) {
    writeStoredAttribution(_memoryAttr);
  }
}

function getTier1Attribution(): Tags {
  if (!_memoryAttr) captureLandingAttribution();
  const source = _memoryAttr ?? {};
  const attr: Tags = {
    landing_path: source.landing_path,
    referrer_host: source.referrer_host,
  };
  for (const key of TIER1_UTM_KEYS) {
    if (source[key]) attr[key] = source[key];
  }
  return attr;
}

function getTier2Attribution(): Tags {
  if (!_memoryAttr) captureLandingAttribution();
  return _memoryAttr ?? readStoredAttribution() ?? {};
}

export function markSessionConverted(): void {
  if (typeof window === 'undefined') return;
  _memoryConverted = true;
  if (!isConsentGiven()) return;
  try {
    sessionStorage.setItem(CONVERTED_KEY, '1');
  } catch {}
}

export function isSessionConverted(): boolean {
  if (_memoryConverted) return true;
  if (typeof window === 'undefined' || !isConsentGiven()) return false;
  try {
    return sessionStorage.getItem(CONVERTED_KEY) === '1';
  } catch {
    return false;
  }
}

// ── consent transitions ───────────────────────────────────────────────────

/**
 * Upgrade from Tier 1 to Tier 2 immediately when the user clicks Accept.
 * Flushes queued anonymous events, persists RAM attribution & conversion flag
 * into sessionStorage, and emits a consent_accepted event on Tier 2.
 */
export function upgradeToConsentedSession(): void {
  if (typeof window === 'undefined' || !isConsentGiven()) return;
  void flushAnonQueue(false);
  captureLandingAttribution();
  if (_memoryAttr) {
    writeStoredAttribution(_memoryAttr);
  }
  if (_memoryConverted) {
    try {
      sessionStorage.setItem(CONVERTED_KEY, '1');
    } catch {}
  }
  track('consent_accepted', {
    path: window.location.pathname,
  });
}

/**
 * Clear all Tier 2 analytics storage when the user declines or withdraws consent.
 */
export function clearConsentedStorage(): void {
  if (typeof window === 'undefined') return;
  _initPromise = null;
  try {
    localStorage.removeItem(CREDS_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(ATTR_KEY);
    sessionStorage.removeItem(CONVERTED_KEY);
  } catch {}
}

// ── Tier 1 transport (first-party cookieless proxy) ───────────────────────

function scheduleAnonFlush(): void {
  if (_anonFlushTimer !== null) return;
  _anonFlushTimer = setTimeout(() => {
    _anonFlushTimer = null;
    void flushAnonQueue(false);
  }, ANON_FLUSH_INTERVAL_MS);
}

async function flushAnonQueue(useBeacon: boolean): Promise<void> {
  if (_anonFlushTimer !== null) {
    clearTimeout(_anonFlushTimer);
    _anonFlushTimer = null;
  }
  if (typeof window === 'undefined' || _anonQueue.length === 0) return;

  const events = _anonQueue.splice(0, _anonQueue.length);
  const payload = JSON.stringify({ events });

  if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([payload], { type: 'application/json' });
      if (navigator.sendBeacon(ANON_ENDPOINT, blob)) {
        return;
      }
    } catch {}
  }

  try {
    await fetch(ANON_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
    });
  } catch {}
}

function enqueueAnonEvent(type: string, tags: Tags): void {
  _anonQueue.push({ type, tags: cleanTags(tags) });
  if (_anonQueue.length >= ANON_BATCH_SIZE) {
    void flushAnonQueue(false);
  } else {
    scheduleAnonFlush();
  }
}

// ── Tier 2 auth & SDK ─────────────────────────────────────────────────────

async function register(deviceId: string): Promise<{ clientId: string; clientSecret: string }> {
  const res = await fetch(`${GATEWAY}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `kb-site:${deviceId.slice(0, 8)}`,
      namespaceId: 'analytics',
      capabilities: [],
    }),
  });
  if (!res.ok) throw new Error(`register: HTTP ${res.status}`);
  return res.json() as Promise<{ clientId: string; clientSecret: string }>;
}

async function fetchToken(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(`${GATEWAY}/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (!res.ok) throw new Error(`token: HTTP ${res.status}`);
  const data = (await res.json()) as { accessToken: string };
  return data.accessToken;
}

export function getPlatform(): Promise<KBPlatform | null> {
  if (_initPromise) return _initPromise;

  _initPromise = (async (): Promise<KBPlatform | null> => {
    try {
      let creds = loadCredentials();

      if (!creds) {
        const deviceId = generateId();
        const { clientId, clientSecret } = await register(deviceId);
        creds = { deviceId, clientId, clientSecret };
        saveCredentials(creds);
      }

      const token = await fetchToken(creds.clientId, creds.clientSecret);

      return new KBPlatform({
        endpoint: GATEWAY,
        apiKey: token,
        defaultTags: {
          source: 'kb-site',
          deviceId: creds.deviceId,
        },
        onError: (err: Error) => {
          if (err.message.includes('401')) {
            _initPromise = null;
          }
        },
      });
    } catch {
      _initPromise = null;
      return null;
    }
  })();

  return _initPromise;
}

export async function flushAnalytics(useBeacon = false): Promise<void> {
  await flushAnonQueue(useBeacon);
  const platform = await _initPromise?.catch(() => null);
  if (platform) await platform.telemetry.flush().catch(() => {});
}

// ── core track ────────────────────────────────────────────────────────────

export function track(type: string, tags: Tags = {}): void {
  if (typeof window === 'undefined' || !_analyticsEnabled) return;

  if (!isConsentGiven()) {
    if (!_anonymousAnalyticsEnabled) return;
    const anonTags: Tags = {
      tier: 'anonymous',
      visitId: getVisitId(),
      path: window.location.pathname,
      viewport: getViewportBucket(),
      ...getTier1Attribution(),
      ...tags,
    };
    enqueueAnonEvent(type, anonTags);
    return;
  }

  const base: Tags = {
    tier: 'consented',
    visitId: getVisitId(),
    sessionId: getSessionId(),
    path: window.location.pathname,
    viewport: getViewportBucket(),
    ...getTier2Attribution(),
    ...tags,
  };

  void getPlatform().then((platform) => {
    if (!platform) return;

    const event: TelemetryEvent = {
      source: 'kb-site',
      type,
      timestamp: new Date().toISOString(),
      tags: cleanTags(base),
    };

    platform.telemetry.event(type, undefined, event.tags);
  });
}

// ── typed event helpers ───────────────────────────────────────────────────

export function trackPageView(path: string, locale: string): void {
  captureLandingAttribution();
  const cleanPath = path.split('?')[0].split('#')[0];
  track('page_view', {
    path: cleanPath,
    locale,
  });
}

export function trackSectionView(section: string, path: string, locale: string, elapsedMs: number): void {
  track('section_view', {
    section,
    path,
    locale,
    elapsed_ms: String(Math.round(elapsedMs)),
  });
}

export function trackScrollDepth(depth: 25 | 50 | 75 | 100, path: string, locale: string): void {
  track('scroll_depth', {
    depth: String(depth),
    path,
    locale,
  });
}

export function trackInteraction(action: string, tags: Tags = {}): void {
  track('ui_interaction', {
    action,
    ...tags,
  });
}

export function trackPageExit(summary: PageExitSummary): void {
  track('page_exit', {
    path: summary.path,
    locale: summary.locale,
    max_scroll_pct: String(summary.maxScrollPct),
    last_section: summary.lastSection || 'none',
    active_seconds: String(Math.round(summary.activeSeconds)),
    converted: summary.converted ? 'true' : 'false',
  });
}

export function trackInstallCopy(command: string): void {
  markSessionConverted();
  track('install_cta_copy', { command: command.slice(0, 120) });
}

export function trackInstallClick(href: string): void {
  markSessionConverted();
  track('install_cta_click', { href });
}

export function trackOutbound(href: string, label?: string): void {
  track('outbound_click', { href, label });
}
