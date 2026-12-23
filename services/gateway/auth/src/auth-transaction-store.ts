/**
 * @module @kb-labs/gateway-auth/auth-transaction-store
 *
 * Platform-owned `AuthTransactionStore` and `KvAssertionReplayGuard` backed by
 * `IKVStore` with explicit `expiresAt > now` checks (`CD-9`, ADR-0063 §1.3).
 *
 * Covers:
 * - Browser OIDC/OAuth2 `GET` (`kb_auth_tx`, `SameSite=Lax`) and SAML 2.0
 *   cross-site form `POST` (`kb_auth_tx_post`, `Path=/api/auth/oauth; HttpOnly; Secure; SameSite=None`,
 *   64 KiB cap) callback correlation (`S-398.3`, `S-398.7`–`S-398.9`).
 * - RFC 8252 CLI Loopback SSO (`cli-loopback`): literal loopback redirect URI
 *   validation, PKCE `S256`, independent CLI `state`, explicit browser consent
 *   approval/denial, and one-time short-TTL exchange code (`S-398.4`, `S-398.11`).
 * - RFC 8628 CLI Device Authorization (`cli-device`): separate high-entropy
 *   `device_code` + human `user_code`, brute-force attempt budget, browser
 *   approval/denial, and `authorization_pending` / `slow_down` polling (`S-398.12`).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AssertionReplayGuard } from '@kb-labs/core-contracts';
import type { IKVStore } from '@kb-labs/core-platform/adapters';
import { GatewayAuthError } from './rbac-errors.js';

const TX_PREFIX = 'auth:tx:';
const CLI_CONSENT_PREFIX = 'auth:cli_consent:';
const CLI_EXCHANGE_PREFIX = 'auth:cli_code:';
const DEVICE_CODE_PREFIX = 'auth:device_code:';
const USER_CODE_PREFIX = 'auth:device_user_code:';
const USER_CODE_BUDGET_PREFIX = 'auth:device_budget:';
const REPLAY_PREFIX = 'auth:assertion_replay:';

export const AUTH_TX_COOKIE_GET = 'kb_auth_tx' as const;
export const AUTH_TX_COOKIE_POST = 'kb_auth_tx_post' as const;
export const AUTH_TX_COOKIE_PATH = '/api/auth/oauth' as const;

/** Maximum allowed size for cross-site SAML/OIDC `application/x-www-form-urlencoded` POST bodies (64 KiB, `S-398.9`). */
export const MAX_CROSS_SITE_CALLBACK_POST_BYTES = 64 * 1024;

const DEFAULT_TX_TTL_MS = 10 * 60 * 1000; // 10m
const DEFAULT_CLI_CONSENT_TTL_MS = 5 * 60 * 1000; // 5m
const DEFAULT_CLI_EXCHANGE_TTL_MS = 60 * 1000; // 60s
const DEFAULT_DEVICE_TTL_MS = 10 * 60 * 1000; // 10m
const DEVICE_EXPIRY_GRACE_MS = 5 * 60 * 1000; // 5m retention past expiresAt so expired codes return `expired_token` (`M2`)
const DEFAULT_DEVICE_POLL_INTERVAL_MS = 5_000; // 5s
const DEFAULT_DEVICE_MAX_USER_CODE_ATTEMPTS = 5;
const MAX_DEVICE_POLL_CAS_ATTEMPTS = 5;

const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789';

const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const sha256Base64Url = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('base64url');

function safeHexEquals(expectedHex: string, actualHex: string): boolean {
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(actualHex, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sanitizeReturnToPath(rawReturnTo?: string): string {
  if (!rawReturnTo || typeof rawReturnTo !== 'string') {
    return '/';
  }
  const trimmed = rawReturnTo.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

/**
 * Validate RFC 8252 §7.3 literal loopback redirect URI (`http://127.0.0.1:<port>/...`
 * or `http://[::1]:<port>/...`). Rejects `localhost` DNS names, non-loopback hosts,
 * HTTPS on loopback without literal IP, missing ports, and URL fragments (`S-398.4`, `S-398.11`).
 */
export function validateLoopbackRedirectUri(rawUri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'Invalid CLI loopback redirectUri.',
      { details: { field: 'redirectUri' } },
    );
  }

  if (parsed.protocol !== 'http:') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'CLI loopback redirectUri must use http:// on literal loopback IP.',
      { details: { field: 'redirectUri' } },
    );
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `CLI loopback redirectUri must bind literal 127.0.0.1 or [::1], got "${parsed.hostname}".`,
      { details: { field: 'redirectUri' } },
    );
  }
  const port = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'CLI loopback redirectUri must specify an explicit ephemeral port.',
      { details: { field: 'redirectUri' } },
    );
  }
  if (parsed.hash || parsed.username || parsed.password) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'CLI loopback redirectUri must not contain credentials or URL fragments.',
      { details: { field: 'redirectUri' } },
    );
  }
  return parsed.toString();
}

export function assertCrossSitePostBodyWithinLimit(bodyOrByteLength: string | Buffer | number): void {
  const bytes =
    typeof bodyOrByteLength === 'number'
      ? bodyOrByteLength
      : typeof bodyOrByteLength === 'string'
        ? Buffer.byteLength(bodyOrByteLength, 'utf8')
        : bodyOrByteLength.byteLength;
  if (bytes > MAX_CROSS_SITE_CALLBACK_POST_BYTES) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Auth callback POST payload exceeds ${MAX_CROSS_SITE_CALLBACK_POST_BYTES} bytes limit.`,
      { httpStatus: 413, details: { maxBytes: MAX_CROSS_SITE_CALLBACK_POST_BYTES } },
    );
  }
}

export interface AuthTransactionCookieDescriptor {
  readonly name: typeof AUTH_TX_COOKIE_GET | typeof AUTH_TX_COOKIE_POST;
  readonly value: string;
  readonly path: typeof AUTH_TX_COOKIE_PATH;
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: 'Lax' | 'None';
  readonly maxAgeSec: number;
  readonly headerValue: string;
}

export function buildAuthTransactionCookie(
  expectedCallbackMethod: 'GET' | 'POST',
  browserBindingToken: string,
  options: { readonly secure?: boolean; readonly maxAgeSec?: number } = {},
): AuthTransactionCookieDescriptor {
  const maxAgeSec = options.maxAgeSec ?? Math.floor(DEFAULT_TX_TTL_MS / 1000);
  if (expectedCallbackMethod === 'POST') {
    const parts = [
      `${AUTH_TX_COOKIE_POST}=${browserBindingToken}`,
      `Path=${AUTH_TX_COOKIE_PATH}`,
      `Max-Age=${maxAgeSec}`,
      'HttpOnly',
      'Secure',
      'SameSite=None',
    ];
    return {
      name: AUTH_TX_COOKIE_POST,
      value: browserBindingToken,
      path: AUTH_TX_COOKIE_PATH,
      httpOnly: true,
      secure: true,
      sameSite: 'None',
      maxAgeSec,
      headerValue: parts.join('; '),
    };
  }
  const secure = options.secure ?? true;
  const parts = [
    `${AUTH_TX_COOKIE_GET}=${browserBindingToken}`,
    `Path=${AUTH_TX_COOKIE_PATH}`,
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    'SameSite=Lax',
  ];
  return {
    name: AUTH_TX_COOKIE_GET,
    value: browserBindingToken,
    path: AUTH_TX_COOKIE_PATH,
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    maxAgeSec,
    headerValue: parts.join('; '),
  };
}

// ── KvAssertionReplayGuard (`CD-9`, `S-398.9`) ─────────────────────────────

interface ReplayEntry {
  readonly expiresAtMs: number;
  readonly consumedAt: number;
}

export class KvAssertionReplayGuard implements AssertionReplayGuard {
  constructor(
    private readonly kv: IKVStore,
    private readonly now: () => number = Date.now,
  ) {}

  async consumeOnce(
    namespace: string,
    assertionId: string,
    expiresAtMs: number,
  ): Promise<boolean> {
    const ts = this.now();
    if (
      !namespace ||
      namespace.trim() === '' ||
      !assertionId ||
      assertionId.trim() === '' ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= ts
    ) {
      return false;
    }

    const ttlMs = Math.max(1, Math.ceil(expiresAtMs - ts));
    const key = `${REPLAY_PREFIX}${sha256Hex(`${namespace}:${assertionId}`)}`;
    const nextEntry: ReplayEntry = { expiresAtMs, consumedAt: ts };

    const inserted = await this.kv.setIfNotExists<ReplayEntry>(key, nextEntry, { ttlMs });
    if (inserted) {
      return true;
    }

    // Explicit CD-9 fallback if a previously expired entry has not been swept yet.
    const existing = await this.kv.get<ReplayEntry>(key);
    if (existing && existing.expiresAtMs <= ts) {
      return this.kv.cas<ReplayEntry>(key, existing, nextEntry, { ttlMs });
    }
    return false;
  }
}

// ── AuthTransactionStore (`browser`, `cli-loopback`, `cli-device`) ─────────

export type AuthTransactionFlowType = 'browser' | 'cli-loopback' | 'cli-device';

export interface AuthTransactionRecord {
  readonly txId: string;
  readonly browserBindingHash: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId: string;
  readonly flowType: AuthTransactionFlowType;
  readonly expectedCallbackMethod: 'GET' | 'POST';
  readonly redirectUri: string;
  readonly returnTo: string;
  readonly loopbackRedirectUri?: string;
  readonly pkceChallenge?: string;
  readonly cliState?: string;
  readonly cliSessionLabel?: string;
  readonly adapterSession?: Record<string, unknown>;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface CreateAuthTransactionInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId: string;
  readonly flowType?: AuthTransactionFlowType;
  readonly expectedCallbackMethod?: 'GET' | 'POST';
  readonly redirectUri: string;
  readonly returnTo?: string;
  readonly loopbackRedirectUri?: string;
  readonly pkceChallenge?: string;
  readonly cliState?: string;
  readonly cliSessionLabel?: string;
  readonly adapterSession?: Record<string, unknown>;
  readonly ttlMs?: number;
  readonly secureCookie?: boolean;
}

export interface CreatedAuthTransaction {
  readonly txId: string;
  readonly browserBindingToken: string;
  readonly cookie: AuthTransactionCookieDescriptor;
  readonly record: AuthTransactionRecord;
}

export interface ConsumeAuthCallbackInput {
  readonly txId: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId?: string;
  readonly method: 'GET' | 'POST';
  readonly browserBindingToken?: string;
}

export type ConsumeAuthCallbackResult =
  | { readonly ok: true; readonly transaction: AuthTransactionRecord }
  | {
      readonly ok: false;
      readonly reason:
        | 'not_found'
        | 'expired'
        | 'missing_binding_cookie'
        | 'binding_mismatch'
        | 'provider_mismatch'
        | 'tenant_mismatch'
        | 'method_mismatch'
        | 'replayed';
    };

export interface PendingCliLoopbackConsentRecord {
  readonly consentId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly userDisplayLabel: string;
  readonly providerNamespaceId: string;
  readonly loopbackRedirectUri: string;
  readonly pkceChallenge: string;
  readonly cliState: string;
  readonly cliSessionLabel: string;
  readonly browserBindingHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface CliExchangeCodeRecord {
  readonly codeHash: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly providerNamespaceId: string;
  readonly loopbackRedirectUri: string;
  readonly pkceChallenge: string;
  readonly cliState: string;
  readonly expiresAt: number;
}

export interface DeviceAuthorizationRecord {
  readonly deviceCodeHash: string;
  readonly userCodeNormalized: string;
  readonly userCodeDisplay: string;
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId: string;
  readonly state: 'pending' | 'approved' | 'denied';
  readonly approvedUserId?: string;
  readonly pollIntervalMs: number;
  readonly lastPolledAt?: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export type DevicePollOutcome =
  | { readonly status: 'authorization_pending'; readonly intervalMs: number }
  | { readonly status: 'slow_down'; readonly intervalMs: number }
  | { readonly status: 'access_denied' }
  | { readonly status: 'expired_token' }
  | { readonly status: 'invalid_grant' }
  | {
      readonly status: 'approved';
      readonly userId: string;
      readonly tenantId: string;
      readonly providerId: string;
      readonly providerNamespaceId: string;
    };

export interface AuthTransactionStoreOptions {
  readonly now?: () => number;
  readonly defaultTxTtlMs?: number;
  readonly cliConsentTtlMs?: number;
  readonly cliExchangeTtlMs?: number;
  readonly deviceTtlMs?: number;
  readonly devicePollIntervalMs?: number;
  readonly maxUserCodeAttempts?: number;
}

function normalizeUserCode(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

function generateHumanUserCode(): { display: string; normalized: string } {
  const bytes = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length]!;
  }
  return {
    display: `${chars.slice(0, 4)}-${chars.slice(4, 8)}`,
    normalized: chars,
  };
}

function validatePkceChallenge(challenge: string | undefined): string {
  if (
    !challenge ||
    typeof challenge !== 'string' ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)
  ) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'CLI loopback flow requires a valid RFC 7636 S256 PKCE code_challenge.',
      { details: { field: 'pkceChallenge' } },
    );
  }
  return challenge;
}

export class AuthTransactionStore {
  private readonly now: () => number;
  private readonly defaultTxTtlMs: number;
  private readonly cliConsentTtlMs: number;
  private readonly cliExchangeTtlMs: number;
  private readonly deviceTtlMs: number;
  private readonly devicePollIntervalMs: number;
  private readonly maxUserCodeAttempts: number;

  constructor(
    private readonly kv: IKVStore,
    options: AuthTransactionStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.defaultTxTtlMs = options.defaultTxTtlMs ?? DEFAULT_TX_TTL_MS;
    this.cliConsentTtlMs = options.cliConsentTtlMs ?? DEFAULT_CLI_CONSENT_TTL_MS;
    this.cliExchangeTtlMs = options.cliExchangeTtlMs ?? DEFAULT_CLI_EXCHANGE_TTL_MS;
    this.deviceTtlMs = options.deviceTtlMs ?? DEFAULT_DEVICE_TTL_MS;
    this.devicePollIntervalMs = options.devicePollIntervalMs ?? DEFAULT_DEVICE_POLL_INTERVAL_MS;
    this.maxUserCodeAttempts =
      options.maxUserCodeAttempts ?? DEFAULT_DEVICE_MAX_USER_CODE_ATTEMPTS;
  }

  async createTransaction(input: CreateAuthTransactionInput): Promise<CreatedAuthTransaction> {
    const flowType = input.flowType ?? 'browser';
    const expectedCallbackMethod = input.expectedCallbackMethod ?? 'GET';
    const ts = this.now();
    const ttlMs = input.ttlMs ?? this.defaultTxTtlMs;

    let loopbackRedirectUri: string | undefined;
    let pkceChallenge: string | undefined;
    let cliState: string | undefined;

    if (flowType === 'cli-loopback') {
      if (!input.loopbackRedirectUri) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'CLI loopback flow requires loopbackRedirectUri.',
          { details: { field: 'loopbackRedirectUri' } },
        );
      }
      loopbackRedirectUri = validateLoopbackRedirectUri(input.loopbackRedirectUri);
      pkceChallenge = validatePkceChallenge(input.pkceChallenge);
      if (!input.cliState || input.cliState.trim().length < 16) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'CLI loopback flow requires an independent high-entropy cliState (>=16 chars).',
          { details: { field: 'cliState' } },
        );
      }
      cliState = input.cliState.trim();
    }

    const txId = randomBytes(32).toString('base64url');
    const browserBindingToken = randomBytes(32).toString('base64url');
    const browserBindingHash = sha256Hex(browserBindingToken);

    const record: AuthTransactionRecord = {
      txId,
      browserBindingHash,
      tenantId: input.tenantId,
      providerId: input.providerId,
      providerNamespaceId: input.providerNamespaceId,
      flowType,
      expectedCallbackMethod,
      redirectUri: input.redirectUri,
      returnTo: sanitizeReturnToPath(input.returnTo),
      ...(loopbackRedirectUri !== undefined ? { loopbackRedirectUri } : {}),
      ...(pkceChallenge !== undefined ? { pkceChallenge } : {}),
      ...(cliState !== undefined ? { cliState } : {}),
      ...(input.cliSessionLabel !== undefined ? { cliSessionLabel: input.cliSessionLabel } : {}),
      ...(input.adapterSession !== undefined ? { adapterSession: input.adapterSession } : {}),
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };

    await this.kv.set(`${TX_PREFIX}${txId}`, record, { ttlMs });
    const cookie = buildAuthTransactionCookie(expectedCallbackMethod, browserBindingToken, {
      secure: input.secureCookie,
      maxAgeSec: Math.max(1, Math.floor(ttlMs / 1000)),
    });

    return { txId, browserBindingToken, cookie, record };
  }

  async attachAdapterSession(
    txId: string,
    adapterSession: Record<string, unknown>,
    expectedCallbackMethod?: 'GET' | 'POST',
  ): Promise<AuthTransactionRecord | null> {
    const key = `${TX_PREFIX}${txId}`;
    const current = await this.kv.get<AuthTransactionRecord>(key);
    const ts = this.now();
    if (!current || current.expiresAt <= ts) {
      return null;
    }
    const updated: AuthTransactionRecord = {
      ...current,
      adapterSession,
      ...(expectedCallbackMethod !== undefined ? { expectedCallbackMethod } : {}),
    };
    const remainingTtl = Math.max(1, current.expiresAt - ts);
    const ok = await this.kv.cas(key, current, updated, { ttlMs: remainingTtl });
    return ok ? updated : null;
  }

  /**
   * Validate browser binding cookie, provider, tenant, HTTP method, and `CD-9`
   * expiry BEFORE atomically consuming `txId` once (`S-398.7`, `S-398.8`).
   *
   * Forged requests lacking the binding cookie or targeting the wrong provider/tenant/method
   * fail closed WITHOUT burning a legitimate in-flight transaction (`S-398.8`).
   */
  async consumeCallbackTransaction(
    input: ConsumeAuthCallbackInput,
  ): Promise<ConsumeAuthCallbackResult> {
    if (!input.txId || typeof input.txId !== 'string') {
      return { ok: false, reason: 'not_found' };
    }
    const key = `${TX_PREFIX}${input.txId}`;
    const record = await this.kv.get<AuthTransactionRecord>(key);
    if (!record) {
      return { ok: false, reason: 'not_found' };
    }

    const ts = this.now();
    if (record.expiresAt <= ts) {
      await this.kv.delete(key);
      return { ok: false, reason: 'expired' };
    }

    if (!input.browserBindingToken || input.browserBindingToken.trim() === '') {
      return { ok: false, reason: 'missing_binding_cookie' };
    }
    if (!safeHexEquals(record.browserBindingHash, sha256Hex(input.browserBindingToken))) {
      return { ok: false, reason: 'binding_mismatch' };
    }
    if (
      record.providerId !== input.providerId ||
      (input.providerNamespaceId !== undefined &&
        record.providerNamespaceId !== input.providerNamespaceId)
    ) {
      return { ok: false, reason: 'provider_mismatch' };
    }
    if (record.tenantId !== input.tenantId) {
      return { ok: false, reason: 'tenant_mismatch' };
    }
    if (record.expectedCallbackMethod !== input.method) {
      return { ok: false, reason: 'method_mismatch' };
    }

    const deleted = await this.kv.delete(key);
    if (!deleted) {
      return { ok: false, reason: 'replayed' };
    }
    return { ok: true, transaction: record };
  }

  // ── RFC 8252 CLI Loopback Explicit Consent & One-Time Exchange (`S-398.4`, `S-398.11`) ──

  async stageCliLoopbackConsent(input: {
    readonly transaction: AuthTransactionRecord;
    readonly userId: string;
    readonly userDisplayLabel: string;
  }): Promise<{ consentId: string; consentToken: string; record: PendingCliLoopbackConsentRecord }> {
    const tx = input.transaction;
    if (
      tx.flowType !== 'cli-loopback' ||
      !tx.loopbackRedirectUri ||
      !tx.pkceChallenge ||
      !tx.cliState
    ) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Transaction is not an RFC 8252 cli-loopback transaction.',
      );
    }

    const ts = this.now();
    const consentId = randomBytes(24).toString('base64url');
    const consentToken = randomBytes(32).toString('base64url');
    const record: PendingCliLoopbackConsentRecord = {
      consentId,
      tenantId: tx.tenantId,
      userId: input.userId,
      userDisplayLabel: input.userDisplayLabel,
      providerNamespaceId: tx.providerNamespaceId,
      loopbackRedirectUri: tx.loopbackRedirectUri,
      pkceChallenge: tx.pkceChallenge,
      cliState: tx.cliState,
      cliSessionLabel: tx.cliSessionLabel ?? 'KB Labs CLI',
      browserBindingHash: sha256Hex(consentToken),
      createdAt: ts,
      expiresAt: ts + this.cliConsentTtlMs,
    };
    await this.kv.set(`${CLI_CONSENT_PREFIX}${consentId}`, record, {
      ttlMs: this.cliConsentTtlMs,
    });
    return { consentId, consentToken, record };
  }

  async getPendingCliLoopbackConsent(
    consentId: string,
    consentToken: string,
  ): Promise<PendingCliLoopbackConsentRecord | null> {
    const record = await this.kv.get<PendingCliLoopbackConsentRecord>(
      `${CLI_CONSENT_PREFIX}${consentId}`,
    );
    if (!record || record.expiresAt <= this.now()) {
      return null;
    }
    if (!consentToken || !safeHexEquals(record.browserBindingHash, sha256Hex(consentToken))) {
      return null;
    }
    return record;
  }

  async approveCliLoopbackConsent(input: {
    readonly consentId: string;
    readonly consentToken: string;
    readonly authenticatedUserId: string;
  }): Promise<{ exchangeCode: string; redirectTo: string } | null> {
    const key = `${CLI_CONSENT_PREFIX}${input.consentId}`;
    const record = await this.getPendingCliLoopbackConsent(input.consentId, input.consentToken);
    if (!record || record.userId !== input.authenticatedUserId) {
      return null;
    }
    const deleted = await this.kv.delete(key);
    if (!deleted) {
      return null;
    }

    const ts = this.now();
    const exchangeCode = randomBytes(32).toString('base64url');
    const codeHash = sha256Hex(exchangeCode);
    const exchangeRecord: CliExchangeCodeRecord = {
      codeHash,
      tenantId: record.tenantId,
      userId: record.userId,
      providerNamespaceId: record.providerNamespaceId,
      loopbackRedirectUri: record.loopbackRedirectUri,
      pkceChallenge: record.pkceChallenge,
      cliState: record.cliState,
      expiresAt: ts + this.cliExchangeTtlMs,
    };

    await this.kv.set(`${CLI_EXCHANGE_PREFIX}${codeHash}`, exchangeRecord, {
      ttlMs: this.cliExchangeTtlMs,
    });

    const target = new URL(record.loopbackRedirectUri);
    target.searchParams.set('code', exchangeCode);
    target.searchParams.set('state', record.cliState);
    return { exchangeCode, redirectTo: target.toString() };
  }

  async denyCliLoopbackConsent(input: {
    readonly consentId: string;
    readonly consentToken: string;
  }): Promise<{ redirectTo: string } | null> {
    const key = `${CLI_CONSENT_PREFIX}${input.consentId}`;
    const record = await this.getPendingCliLoopbackConsent(input.consentId, input.consentToken);
    if (!record) {
      return null;
    }
    await this.kv.delete(key);
    const target = new URL(record.loopbackRedirectUri);
    target.searchParams.set('error', 'access_denied');
    target.searchParams.set('state', record.cliState);
    return { redirectTo: target.toString() };
  }

  async exchangeCliLoopbackCode(input: {
    readonly exchangeCode: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
    readonly cliState: string;
    readonly tenantId?: string;
  }): Promise<
    | {
        readonly ok: true;
        readonly userId: string;
        readonly tenantId: string;
        readonly providerNamespaceId: string;
      }
    | {
        readonly ok: false;
        readonly reason:
          | 'invalid_code'
          | 'expired'
          | 'redirect_uri_mismatch'
          | 'state_mismatch'
          | 'pkce_mismatch'
          | 'tenant_mismatch';
      }
  > {
    if (!input.exchangeCode || !input.codeVerifier || !input.redirectUri || !input.cliState) {
      return { ok: false, reason: 'invalid_code' };
    }
    let normalizedRedirectUri: string;
    try {
      normalizedRedirectUri = validateLoopbackRedirectUri(input.redirectUri);
    } catch {
      return { ok: false, reason: 'redirect_uri_mismatch' };
    }

    const codeHash = sha256Hex(input.exchangeCode);
    const key = `${CLI_EXCHANGE_PREFIX}${codeHash}`;
    const record = await this.kv.get<CliExchangeCodeRecord>(key);
    if (!record) {
      return { ok: false, reason: 'invalid_code' };
    }

    // One-shot consumption FIRST so any failed PKCE/redirect/state exchange burns the code (`RFC 8252`).
    const deleted = await this.kv.delete(key);
    if (!deleted) {
      return { ok: false, reason: 'invalid_code' };
    }

    if (record.expiresAt <= this.now()) {
      return { ok: false, reason: 'expired' };
    }
    if (input.tenantId !== undefined && record.tenantId !== input.tenantId) {
      return { ok: false, reason: 'tenant_mismatch' };
    }
    if (normalizedRedirectUri !== record.loopbackRedirectUri) {
      return { ok: false, reason: 'redirect_uri_mismatch' };
    }
    if (input.cliState !== record.cliState) {
      return { ok: false, reason: 'state_mismatch' };
    }

    const computedChallenge = sha256Base64Url(input.codeVerifier);
    if (!safeHexEquals(sha256Hex(record.pkceChallenge), sha256Hex(computedChallenge))) {
      return { ok: false, reason: 'pkce_mismatch' };
    }

    return {
      ok: true,
      userId: record.userId,
      tenantId: record.tenantId,
      providerNamespaceId: record.providerNamespaceId,
    };
  }

  // ── RFC 8628 Headless CLI Device Flow (`S-398.12`) ────────────────────────

  async startDeviceAuthorization(input: {
    readonly tenantId: string;
    readonly providerId: string;
    readonly providerNamespaceId: string;
    readonly ttlMs?: number;
    readonly pollIntervalMs?: number;
  }): Promise<{
    readonly deviceCode: string;
    readonly userCode: string;
    readonly expiresAt: number;
    readonly pollIntervalMs: number;
  }> {
    const ts = this.now();
    const ttlMs = input.ttlMs ?? this.deviceTtlMs;
    const pollIntervalMs = input.pollIntervalMs ?? this.devicePollIntervalMs;

    const deviceCode = randomBytes(32).toString('base64url');
    const deviceCodeHash = sha256Hex(deviceCode);
    const { display, normalized } = generateHumanUserCode();

    const record: DeviceAuthorizationRecord = {
      deviceCodeHash,
      userCodeNormalized: normalized,
      userCodeDisplay: display,
      tenantId: input.tenantId,
      providerId: input.providerId,
      providerNamespaceId: input.providerNamespaceId,
      state: 'pending',
      pollIntervalMs,
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };

    await this.kv.setMany<DeviceAuthorizationRecord | string>([
      {
        key: `${DEVICE_CODE_PREFIX}${deviceCodeHash}`,
        value: record,
        ttlMs: ttlMs + DEVICE_EXPIRY_GRACE_MS,
      },
      { key: `${USER_CODE_PREFIX}${input.tenantId}:${normalized}`, value: deviceCodeHash, ttlMs },
    ]);

    return {
      deviceCode,
      userCode: display,
      expiresAt: record.expiresAt,
      pollIntervalMs,
    };
  }

  /**
   * Look up a pending device request by human `user_code`, enforcing a strict
   * brute-force attempt budget per actor/IP (`S-398.12`).
   */
  async verifyDeviceUserCode(input: {
    readonly tenantId: string;
    readonly userCode: string;
    readonly attemptActorKey: string;
  }): Promise<
    | { readonly ok: true; readonly record: DeviceAuthorizationRecord }
    | { readonly ok: false; readonly reason: 'rate_limited' | 'invalid_or_expired' }
  > {
    const budgetKey = `${USER_CODE_BUDGET_PREFIX}${input.tenantId}:${input.attemptActorKey}`;
    const currentAttempts = (await this.kv.get<number>(budgetKey)) ?? 0;
    if (currentAttempts >= this.maxUserCodeAttempts) {
      return { ok: false, reason: 'rate_limited' };
    }

    const normalized = normalizeUserCode(input.userCode);
    const deviceCodeHash = await this.kv.get<string>(
      `${USER_CODE_PREFIX}${input.tenantId}:${normalized}`,
    );
    if (!deviceCodeHash) {
      const nextCount = await this.kv.incr(budgetKey, 1, { ttlMs: this.deviceTtlMs });
      if (nextCount > this.maxUserCodeAttempts) {
        return { ok: false, reason: 'rate_limited' };
      }
      return { ok: false, reason: 'invalid_or_expired' };
    }

    const record = await this.kv.get<DeviceAuthorizationRecord>(
      `${DEVICE_CODE_PREFIX}${deviceCodeHash}`,
    );
    if (!record || record.expiresAt <= this.now() || record.state !== 'pending') {
      await this.kv.incr(budgetKey, 1, { ttlMs: this.deviceTtlMs });
      return { ok: false, reason: 'invalid_or_expired' };
    }

    return { ok: true, record };
  }

  async approveDeviceAuthorization(input: {
    readonly tenantId: string;
    readonly userCode: string;
    readonly authenticatedUserId: string;
    readonly attemptActorKey: string;
  }): Promise<boolean> {
    const verified = await this.verifyDeviceUserCode({
      tenantId: input.tenantId,
      userCode: input.userCode,
      attemptActorKey: input.attemptActorKey,
    });
    if (!verified.ok) {
      return false;
    }

    const record = verified.record;
    const ts = this.now();
    const remainingStorageTtl = Math.max(1, record.expiresAt - ts + DEVICE_EXPIRY_GRACE_MS);
    const next: DeviceAuthorizationRecord = {
      ...record,
      state: 'approved',
      approvedUserId: input.authenticatedUserId,
    };

    const swapped = await this.kv.cas(
      `${DEVICE_CODE_PREFIX}${record.deviceCodeHash}`,
      record,
      next,
      { ttlMs: remainingStorageTtl },
    );
    if (swapped) {
      await this.kv.delete(`${USER_CODE_PREFIX}${input.tenantId}:${record.userCodeNormalized}`);
    }
    return swapped;
  }

  async denyDeviceAuthorization(input: {
    readonly tenantId: string;
    readonly userCode: string;
    readonly attemptActorKey: string;
  }): Promise<boolean> {
    const verified = await this.verifyDeviceUserCode({
      tenantId: input.tenantId,
      userCode: input.userCode,
      attemptActorKey: input.attemptActorKey,
    });
    if (!verified.ok) {
      return false;
    }

    const record = verified.record;
    const ts = this.now();
    const remainingStorageTtl = Math.max(1, record.expiresAt - ts + DEVICE_EXPIRY_GRACE_MS);
    const next: DeviceAuthorizationRecord = {
      ...record,
      state: 'denied',
    };

    const swapped = await this.kv.cas(
      `${DEVICE_CODE_PREFIX}${record.deviceCodeHash}`,
      record,
      next,
      { ttlMs: remainingStorageTtl },
    );
    if (swapped) {
      await this.kv.delete(`${USER_CODE_PREFIX}${input.tenantId}:${record.userCodeNormalized}`);
    }
    return swapped;
  }

  async pollDeviceToken(deviceCode: string): Promise<DevicePollOutcome> {
    if (!deviceCode || typeof deviceCode !== 'string') {
      return { status: 'invalid_grant' };
    }
    const deviceCodeHash = sha256Hex(deviceCode);
    const key = `${DEVICE_CODE_PREFIX}${deviceCodeHash}`;

    for (let attempt = 0; attempt < MAX_DEVICE_POLL_CAS_ATTEMPTS; attempt += 1) {
      const record = await this.kv.get<DeviceAuthorizationRecord>(key);
      if (!record) {
        return { status: 'invalid_grant' };
      }

      const ts = this.now();
      if (record.expiresAt <= ts) {
        await this.kv.delete(key);
        await this.kv.delete(`${USER_CODE_PREFIX}${record.tenantId}:${record.userCodeNormalized}`);
        return { status: 'expired_token' };
      }

      // Check terminal states (`approved`, `denied`) BEFORE `slow_down` interval penalty (`M3`),
      // so a previously penalized code still exchanges cleanly once approved.
      if (record.state === 'denied') {
        const deleted = await this.kv.delete(key);
        if (!deleted) {
          return { status: 'invalid_grant' };
        }
        return { status: 'access_denied' };
      }

      if (record.state === 'approved') {
        // Approved: one-time atomic exchange (`S-398.12`).
        const deleted = await this.kv.delete(key);
        if (!deleted || !record.approvedUserId) {
          return { status: 'invalid_grant' };
        }
        return {
          status: 'approved',
          userId: record.approvedUserId,
          tenantId: record.tenantId,
          providerId: record.providerId,
          providerNamespaceId: record.providerNamespaceId,
        };
      }

      const storageTtlMs = Math.max(1, record.expiresAt - ts + DEVICE_EXPIRY_GRACE_MS);

      if (record.lastPolledAt !== undefined && ts - record.lastPolledAt < record.pollIntervalMs) {
        // RFC 8628 §3.5: polling too fast increases the required interval by 5 seconds.
        const penalizedInterval = record.pollIntervalMs + DEFAULT_DEVICE_POLL_INTERVAL_MS;
        const penalized: DeviceAuthorizationRecord = {
          ...record,
          pollIntervalMs: penalizedInterval,
          lastPolledAt: ts,
        };
        const swapped = await this.kv.cas(key, record, penalized, { ttlMs: storageTtlMs });
        if (swapped) {
          return { status: 'slow_down', intervalMs: penalizedInterval };
        }
        continue;
      }

      const touched: DeviceAuthorizationRecord = { ...record, lastPolledAt: ts };
      const swapped = await this.kv.cas(key, record, touched, { ttlMs: storageTtlMs });
      if (swapped) {
        return { status: 'authorization_pending', intervalMs: record.pollIntervalMs };
      }
    }

    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      'Device authorization poll conflicted repeatedly; retry shortly.',
      { details: { deviceStatus: 'slow_down' } },
    );
  }
}
