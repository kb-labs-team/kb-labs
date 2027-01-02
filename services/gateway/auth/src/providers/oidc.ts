/**
 * @module @kb-labs/gateway-auth/providers/oidc
 *
 * Hardened built-in generic OIDC redirect provider (ADR-0020 Step 5, S-507.2–S-507.5).
 *
 * Security guarantees:
 * - Asymmetric alg allowlist (`RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `PS256`);
 *   `none` and `HS*` are hard-blocked.
 * - Strict `iss`, `aud`, `exp`, `nonce`, and `clockToleranceSec` (0..120, default 5).
 * - `email_verified === true` required unless `allowUnverifiedEmail`.
 * - Two-layer SSRF guard + custom Root CA PEM (`oidc-http.ts`), `redirect: 'error'`,
 *   5s timeout, 256 KiB cap.
 * - Split-horizon `internalBackchannelUrl` for discovery/token/jwks/userinfo while
 *   keeping browser-facing `authorization_endpoint` on `https://`.
 * - `client_secret_basic`, `client_secret_post`, and public PKCE `none` token auth.
 * - Prototype-pollution-safe dot-path claim mapping (`claims.{email,emailVerified,
 *   groups,username,displayName}`), `fetchUserInfo` (`auto|always|never` with
 *   `userinfo.sub === idToken.sub`), and `groupsComplete` overage detection.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import { z } from 'zod';
import type {
  IdentityProviderDeps,
  IdentityProviderOperationalState,
  RedirectStartResult,
} from '@kb-labs/core-contracts';
import type {
  GatewayIdentityResult,
  GatewayRedirectIdentityProvider,
  RedirectStartContext,
} from '../provider-registry.js';
import { GatewayAuthError } from '../rbac-errors.js';
import { canonicalizeEmail } from '../users-store.js';
import {
  assertSafeOutboundUrl,
  createHardenedOidcFetch,
  readBoundedJson,
  validateCaCertPem,
} from './oidc-http.js';

// ── Config schema ───────────────────────────────────────────────────────────

export const ALLOWED_OIDC_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'PS256',
] as const;

export type OidcSigningAlgorithm = (typeof ALLOWED_OIDC_ALGORITHMS)[number];
export type OidcTokenAuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none';
export type OidcFetchUserInfoMode = 'auto' | 'always' | 'never';
export type OidcPreset = 'generic' | 'keycloak' | 'google';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeClaimPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) {
    return false;
  }
  const segments = trimmed.split('.');
  return segments.every((seg) => seg.length > 0 && !FORBIDDEN_PATH_SEGMENTS.has(seg));
}

const ClaimPathSchema = z
  .string()
  .min(1)
  .refine(isSafeClaimPath, { message: 'claim path contains invalid or forbidden segment' });

const OidcClaimsSchema = z
  .object({
    email: ClaimPathSchema.optional(),
    emailVerified: ClaimPathSchema.optional(),
    groups: ClaimPathSchema.optional(),
    username: ClaimPathSchema.optional(),
    displayName: ClaimPathSchema.optional(),
  })
  .strict();

export const OidcConfigSchema = z
  .object({
    type: z.literal('oidc'),
    id: z.string().min(1),
    label: z.string().min(1).optional(),
    preset: z.enum(['generic', 'keycloak', 'google']).optional(),
    issuer: z
      .string()
      .url()
      .refine((u) => u.startsWith('https://'), { message: 'issuer must be https' }),
    clientId: z.string().min(1),
    /** Direct secret (discouraged — prefer clientSecretEnv or encrypted DB secret). */
    clientSecret: z.string().min(1).optional(),
    /** Name of the env var holding the secret. */
    clientSecretEnv: z.string().min(1).optional(),
    tokenAuthMethod: z.enum(['client_secret_basic', 'client_secret_post', 'none']).optional(),
    /** OAuth scopes; `openid` is always included. Default `['openid','email','profile']`. */
    scopes: z.array(z.string()).optional(),
    /** Enable PKCE (S256). Default `true`. */
    pkce: z.boolean().optional(),
    /** Allowed asymmetric ID token signing algorithms. Default all 6. */
    algorithms: z.array(z.enum(ALLOWED_OIDC_ALGORITHMS)).min(1).optional(),
    /** Allowed clock skew in seconds (0..120). Default `5`. */
    clockToleranceSec: z.number().int().min(0).max(120).optional(),
    /** Inline X.509 Root CA PEM bundle (<= 64 KiB) for internal corporate IdPs. */
    caCertPem: z.string().min(1).optional(),
    /** Config-only CA PEM file path (rejected from UI). */
    caCertFile: z.string().min(1).optional(),
    /** Config-only CA PEM env var name (rejected from UI). */
    caCertEnv: z.string().min(1).optional(),
    /** Split-horizon backchannel base URL for discovery/token/jwks/userinfo. */
    internalBackchannelUrl: z.string().url().optional(),
    /** Allow plaintext HTTP on `internalBackchannelUrl` only. Default `false`. */
    allowInsecureInternalHttp: z.boolean().optional(),
    /** Canonical dot-path claim mappings (prototype-pollution safe). */
    claims: OidcClaimsSchema.optional(),
    /** Fetch `userinfo_endpoint` (`auto` | `always` | `never`). Default `'auto'`. */
    fetchUserInfo: z.enum(['auto', 'always', 'never']).optional(),
    /** Accept tokens whose email_verified is false (default false). */
    allowUnverifiedEmail: z.boolean().optional(),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    const authMethod = val.tokenAuthMethod ?? 'client_secret_post';
    const pkceEnabled = val.pkce ?? true;
    if (authMethod === 'none' && !pkceEnabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pkce'],
        message: 'PKCE (S256) is required when tokenAuthMethod is "none".',
      });
    }
    if (val.internalBackchannelUrl) {
      const allowHttp = val.allowInsecureInternalHttp === true;
      const protoOk =
        val.internalBackchannelUrl.startsWith('https://') ||
        (allowHttp && val.internalBackchannelUrl.startsWith('http://'));
      if (!protoOk) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['internalBackchannelUrl'],
          message: allowHttp
            ? 'internalBackchannelUrl must use https:// or http://'
            : 'internalBackchannelUrl must use https:// unless allowInsecureInternalHttp is true',
        });
      }
    }
  });

export type OidcProviderConfig = z.infer<typeof OidcConfigSchema>;

// ── Discovery / JWKS ──────────────────────────────────────────────────────────

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

const DiscoverySchema = z
  .object({
    issuer: z.string().url(),
    authorization_endpoint: z.string().url(),
    token_endpoint: z.string().url(),
    jwks_uri: z.string().url(),
    userinfo_endpoint: z.string().url().optional(),
    id_token_signing_alg_values_supported: z.array(z.string()).optional(),
    token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  })
  .passthrough();

const OPERATIONAL_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_CLOCK_TOLERANCE_SEC = 5;

// ── Helpers ───────────────────────────────────────────────────────────────────

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function resolveCaCertPem(config: OidcProviderConfig): string | undefined {
  if (config.caCertPem) {
    return validateCaCertPem(config.caCertPem);
  }
  if (config.caCertEnv) {
    const fromEnv = process.env[config.caCertEnv];
    if (!fromEnv) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `oidc provider "${config.id}": caCertEnv "${config.caCertEnv}" is not set`,
        { details: { field: 'caCertEnv' } },
      );
    }
    return validateCaCertPem(fromEnv);
  }
  if (config.caCertFile) {
    const raw = readFileSync(config.caCertFile, 'utf8');
    return validateCaCertPem(raw);
  }
  return undefined;
}

function resolveSecret(config: OidcProviderConfig): string | undefined {
  const authMethod = config.tokenAuthMethod ?? 'client_secret_post';
  if (authMethod === 'none') {
    return undefined;
  }
  if (config.clientSecretEnv) {
    const fromEnv = process.env[config.clientSecretEnv];
    if (!fromEnv) {
      throw new Error(
        `oidc provider "${config.id}": clientSecretEnv "${config.clientSecretEnv}" is not set`,
      );
    }
    return fromEnv;
  }
  if (config.clientSecret) {
    return config.clientSecret;
  }
  throw new Error(
    `oidc provider "${config.id}": no client secret — set clientSecretEnv (preferred) or clientSecret`,
  );
}

/**
 * Safely read a dot-path claim from a plain JSON object while blocking
 * prototype-pollution segments (`__proto__`, `constructor`, `prototype`) and
 * inherited properties.
 */
export function extractClaimPath(
  source: Record<string, unknown> | undefined,
  path: string,
): unknown {
  if (!source || !isSafeClaimPath(path)) {
    return undefined;
  }
  const segments = path.trim().split('.');
  let current: unknown = source;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return out;
}

function rewriteBackchannelEndpoint(
  endpointUrl: string,
  issuer: string,
  internalBackchannelUrl: string | undefined,
  allowHttp: boolean,
  field: string,
): string {
  if (!internalBackchannelUrl) {
    return assertSafeOutboundUrl(endpointUrl, { allowHttp: false, field }).toString();
  }
  const issuerUrl = new URL(issuer);
  const target = new URL(endpointUrl);
  const backchannelBase = new URL(internalBackchannelUrl);
  if (target.origin === issuerUrl.origin) {
    const rewritten = new URL(
      `${target.pathname}${target.search}${target.hash}`,
      backchannelBase.origin,
    );
    return assertSafeOutboundUrl(rewritten.toString(), { allowHttp, field }).toString();
  }
  // Never allow plaintext HTTP to a different third-party origin discovered in metadata (`L3`).
  return assertSafeOutboundUrl(endpointUrl, {
    allowHttp: target.origin === backchannelBase.origin ? allowHttp : false,
    field,
  }).toString();
}

function hasGroupsOverage(
  source: Record<string, unknown> | undefined,
  groupsPath: string,
): boolean {
  if (!source) {
    return false;
  }
  if (source.hasgroups === true) {
    return true;
  }
  const claimNames = source._claim_names;
  if (claimNames && typeof claimNames === 'object' && !Array.isArray(claimNames)) {
    const rootKey = groupsPath.split('.')[0] ?? 'groups';
    if (
      Object.prototype.hasOwnProperty.call(claimNames, 'groups') ||
      Object.prototype.hasOwnProperty.call(claimNames, rootKey)
    ) {
      return true;
    }
  }
  return false;
}

function mergeClaimSources(
  idTokenClaims: Record<string, unknown>,
  userInfoClaims: Record<string, unknown> | undefined,
  path: string,
): unknown {
  const fromIdToken = extractClaimPath(idTokenClaims, path);
  if (fromIdToken !== undefined) {
    return fromIdToken;
  }
  return userInfoClaims ? extractClaimPath(userInfoClaims, path) : undefined;
}

interface CallbackBundle {
  code?: string;
  error?: string;
  session?: {
    nonce?: string;
    codeVerifier?: string;
    purpose?: string;
    forceReauth?: boolean;
    maxAuthAgeSec?: number;
    startedAt?: number;
  };
  redirectUri?: string;
}

function asBundle(input: unknown): CallbackBundle {
  return (input && typeof input === 'object' ? input : {}) as CallbackBundle;
}

function canonicalIssuerEq(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

// ── Connection Test ───────────────────────────────────────────────────────────

export interface OidcConnectionCheck {
  readonly id: 'tls_ca' | 'discovery' | 'issuer_match' | 'jwks' | 'userinfo_endpoint';
  readonly label: string;
  readonly ok: boolean;
  readonly message: string;
}

export interface OidcConnectionTestResult {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly checks: OidcConnectionCheck[];
  readonly discovered?: {
    readonly issuer: string;
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly jwksUri: string;
    readonly userinfoEndpoint?: string;
    readonly algorithmsSupported?: string[];
    readonly tokenAuthMethodsSupported?: string[];
  };
}

/**
 * Probe an OIDC provider configuration without saving it or mutating active state.
 * Never returns secrets or raw upstream response bodies (`S-507.5`).
 */
export async function testOidcProviderConnection(
  rawConfig: unknown,
  deps: { readonly fetch?: typeof globalThis.fetch } = {},
): Promise<OidcConnectionTestResult> {
  const checkedAt = Date.now();
  const checks: OidcConnectionCheck[] = [];

  const parsedConfig = OidcConfigSchema.safeParse(rawConfig);
  if (!parsedConfig.success) {
    const firstIssue = parsedConfig.error.issues[0];
    return {
      ok: false,
      checkedAt,
      checks: [
        {
          id: 'discovery',
          label: 'Configuration',
          ok: false,
          message: firstIssue
            ? `${firstIssue.path.join('.') || 'config'}: ${firstIssue.message}`
            : 'Invalid OIDC configuration.',
        },
      ],
    };
  }
  const config = parsedConfig.data;
  const allowBackchannelHttp =
    Boolean(config.internalBackchannelUrl) && config.allowInsecureInternalHttp === true;

  let caCertPem: string | undefined;
  try {
    caCertPem = resolveCaCertPem(config);
    checks.push({
      id: 'tls_ca',
      label: 'TLS & CA',
      ok: true,
      message: caCertPem ? 'Custom CA certificate bundle validated.' : 'Using system trust store.',
    });
  } catch (err) {
    checks.push({
      id: 'tls_ca',
      label: 'TLS & CA',
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid CA certificate.',
    });
    return { ok: false, checkedAt, checks };
  }

  let transport;
  try {
    transport = createHardenedOidcFetch({
      caCertPem,
      allowInsecureInternalHttp: allowBackchannelHttp,
      baseFetch: deps.fetch,
    });
  } catch (err) {
    checks.push({
      id: 'tls_ca',
      label: 'TLS & CA',
      ok: false,
      message: err instanceof Error ? err.message : 'Failed to initialize TLS transport.',
    });
    return { ok: false, checkedAt, checks };
  }

  try {
    const discoveryBase = (config.internalBackchannelUrl ?? config.issuer).replace(/\/+$/, '');
    const discoveryUrl = `${discoveryBase}/.well-known/openid-configuration`;

    try {
      assertSafeOutboundUrl(discoveryUrl, {
        allowHttp: allowBackchannelHttp,
        field: 'discoveryUrl',
      });
    } catch (err) {
      checks.push({
        id: 'discovery',
        label: 'Discovery',
        ok: false,
        message: err instanceof Error ? err.message : 'Discovery URL rejected by SSRF guard.',
      });
      return { ok: false, checkedAt, checks };
    }

    let response: Response;
    try {
      response = await transport.fetch(discoveryUrl);
    } catch (err) {
      const cause =
        err && typeof err === 'object' && 'cause' in err
          ? (err as { cause?: { code?: string; message?: string } }).cause
          : undefined;
      const causeCode = typeof cause?.code === 'string' ? cause.code : '';
      const causeMsg = typeof cause?.message === 'string' ? cause.message : '';
      const rawMsg = err instanceof Error ? err.message : 'Discovery endpoint unreachable.';
      const detail = causeMsg && rawMsg === 'fetch failed' ? `${causeMsg}${causeCode ? ` (${causeCode})` : ''}` : rawMsg;
      const isTlsCertError =
        /CERT|SSL|TLS|UNABLE_TO_VERIFY/i.test(causeCode) ||
        /certificate|self[- ]signed|unable to verify/i.test(`${rawMsg} ${causeMsg}`);
      const tlsHint =
        isTlsCertError && !caCertPem
          ? ' Paste your provider Root CA under Internal network & claims → Custom Root CA (PEM).'
          : '';
      checks.push({
        id: 'discovery',
        label: 'Discovery',
        ok: false,
        message: `Discovery request failed: ${detail}.${tlsHint}`.replace(/\.\./g, '.'),
      });
      return { ok: false, checkedAt, checks };
    }

    if (!response.ok) {
      checks.push({
        id: 'discovery',
        label: 'Discovery',
        ok: false,
        message: `Discovery endpoint returned HTTP ${response.status}.`,
      });
      return { ok: false, checkedAt, checks };
    }

    let json: unknown;
    try {
      json = await readBoundedJson(response);
    } catch {
      checks.push({
        id: 'discovery',
        label: 'Discovery',
        ok: false,
        message: 'Discovery response was not valid JSON or exceeded size limit.',
      });
      return { ok: false, checkedAt, checks };
    }

    const parsedDiscovery = DiscoverySchema.safeParse(json);
    if (!parsedDiscovery.success) {
      checks.push({
        id: 'discovery',
        label: 'Discovery',
        ok: false,
        message: 'Discovery document is missing required OpenID Connect endpoints.',
      });
      return { ok: false, checkedAt, checks };
    }
    const discovery = parsedDiscovery.data;
    checks.push({
      id: 'discovery',
      label: 'Discovery',
      ok: true,
      message: 'OpenID Connect discovery document loaded.',
    });

    if (!canonicalIssuerEq(discovery.issuer, config.issuer)) {
      checks.push({
        id: 'issuer_match',
        label: 'Issuer match',
        ok: false,
        message: `Discovered issuer "${discovery.issuer}" does not match configured issuer "${config.issuer}".`,
      });
      return { ok: false, checkedAt, checks };
    }

    try {
      assertSafeOutboundUrl(discovery.authorization_endpoint, {
        allowHttp: false,
        field: 'authorization_endpoint',
      });
    } catch (err) {
      checks.push({
        id: 'issuer_match',
        label: 'Issuer match',
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : 'authorization_endpoint must be a safe https:// URL.',
      });
      return { ok: false, checkedAt, checks };
    }

    checks.push({
      id: 'issuer_match',
      label: 'Issuer match',
      ok: true,
      message: 'Issuer matches discovery document exactly.',
    });

    let jwksUri: string;
    let tokenEndpoint: string;
    let userinfoEndpoint: string | undefined;
    try {
      tokenEndpoint = rewriteBackchannelEndpoint(
        discovery.token_endpoint,
        config.issuer,
        config.internalBackchannelUrl,
        allowBackchannelHttp,
        'token_endpoint',
      );
      jwksUri = rewriteBackchannelEndpoint(
        discovery.jwks_uri,
        config.issuer,
        config.internalBackchannelUrl,
        allowBackchannelHttp,
        'jwks_uri',
      );
      if (discovery.userinfo_endpoint) {
        userinfoEndpoint = rewriteBackchannelEndpoint(
          discovery.userinfo_endpoint,
          config.issuer,
          config.internalBackchannelUrl,
          allowBackchannelHttp,
          'userinfo_endpoint',
        );
      }
    } catch (err) {
      checks.push({
        id: 'jwks',
        label: 'JWKS keys',
        ok: false,
        message: err instanceof Error ? err.message : 'Endpoint URL rejected by SSRF guard.',
      });
      return { ok: false, checkedAt, checks };
    }

    try {
      const jwksRes = await transport.fetch(jwksUri);
      if (!jwksRes.ok) {
        checks.push({
          id: 'jwks',
          label: 'JWKS keys',
          ok: false,
          message: `JWKS endpoint returned HTTP ${jwksRes.status}.`,
        });
        return { ok: false, checkedAt, checks };
      }
      const jwksJson = (await readBoundedJson(jwksRes)) as { keys?: unknown };
      const keyCount = Array.isArray(jwksJson?.keys) ? jwksJson.keys.length : 0;
      if (keyCount === 0) {
        checks.push({
          id: 'jwks',
          label: 'JWKS keys',
          ok: false,
          message: 'JWKS document contains no signing keys.',
        });
        return { ok: false, checkedAt, checks };
      }
      checks.push({
        id: 'jwks',
        label: 'JWKS keys',
        ok: true,
        message: `Loaded ${keyCount} signing key${keyCount === 1 ? '' : 's'}.`,
      });
    } catch (err) {
      checks.push({
        id: 'jwks',
        label: 'JWKS keys',
        ok: false,
        message: err instanceof Error ? `JWKS fetch failed: ${err.message}` : 'JWKS unreachable.',
      });
      return { ok: false, checkedAt, checks };
    }

    checks.push({
      id: 'userinfo_endpoint',
      label: 'UserInfo',
      ok: true,
      message: userinfoEndpoint
        ? 'userinfo_endpoint discovered and passed URL safety checks.'
        : 'No userinfo_endpoint advertised; claims will come from ID token.',
    });

    return {
      ok: true,
      checkedAt,
      checks,
      discovered: {
        issuer: discovery.issuer,
        authorizationEndpoint: discovery.authorization_endpoint,
        tokenEndpoint,
        jwksUri,
        ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
        ...(discovery.id_token_signing_alg_values_supported
          ? { algorithmsSupported: discovery.id_token_signing_alg_values_supported }
          : {}),
        ...(discovery.token_endpoint_auth_methods_supported
          ? { tokenAuthMethodsSupported: discovery.token_endpoint_auth_methods_supported }
          : {}),
      },
    };
  } finally {
    await transport.close();
  }
}

// ── Factory ─────────────────────────────────────────────────────────────────

export function createOidcProvider(
  rawConfig: unknown,
  deps: IdentityProviderDeps,
): GatewayRedirectIdentityProvider & { readonly label?: string; readonly preset?: OidcPreset } {
  const config = OidcConfigSchema.parse(rawConfig);
  const authMethod: OidcTokenAuthMethod = config.tokenAuthMethod ?? 'client_secret_post';
  const pkceEnabled = config.pkce ?? true;
  const secret = resolveSecret(config);
  const caCertPem = resolveCaCertPem(config);
  const allowBackchannelHttp =
    Boolean(config.internalBackchannelUrl) && config.allowInsecureInternalHttp === true;
  const scopes =
    config.scopes && config.scopes.length > 0
      ? config.scopes
      : ['openid', 'email', 'profile'];
  // `openid` is mandatory for OIDC.
  const scopeParam = [...new Set(['openid', ...scopes])].join(' ');
  const algorithms: string[] = config.algorithms ? [...config.algorithms] : [...ALLOWED_OIDC_ALGORITHMS];
  const clockToleranceSec = config.clockToleranceSec ?? DEFAULT_CLOCK_TOLERANCE_SEC;
  const fetchUserInfoMode: OidcFetchUserInfoMode = config.fetchUserInfo ?? 'auto';
  const claimPaths = {
    email: config.claims?.email ?? 'email',
    emailVerified: config.claims?.emailVerified ?? 'email_verified',
    groups: config.claims?.groups ?? 'groups',
    username: config.claims?.username ?? 'preferred_username',
    displayName: config.claims?.displayName ?? 'name',
  };

  // Validate issuer URL immediately against SSRF policy
  assertSafeOutboundUrl(config.issuer, { allowHttp: false, field: 'issuer' });
  if (config.internalBackchannelUrl) {
    assertSafeOutboundUrl(config.internalBackchannelUrl, {
      allowHttp: allowBackchannelHttp,
      field: 'internalBackchannelUrl',
    });
  }

  const transport = createHardenedOidcFetch({
    caCertPem,
    allowInsecureInternalHttp: allowBackchannelHttp,
    baseFetch: deps.fetch,
  });
  const doFetch = transport.fetch;

  let discoveryCache: Discovery | null = null;
  let operationalCache: IdentityProviderOperationalState | null = null;
  let discoveryRefresh: { startedAt: number; promise: Promise<IdentityProviderOperationalState> } | null = null;
  let jwksCache: ReturnType<typeof createLocalJWKSet> | null = null;

  async function refreshDiscovery(): Promise<IdentityProviderOperationalState> {
    const checkedAt = Date.now();
    const discoveryBase = (config.internalBackchannelUrl ?? config.issuer).replace(/\/+$/, '');
    const url = `${discoveryBase}/.well-known/openid-configuration`;
    let response: Response;
    try {
      response = await doFetch(url);
    } catch {
      discoveryCache = null;
      operationalCache = { state: 'unavailable', checkedAt, failure: 'unreachable' };
      return operationalCache;
    }
    if (!response.ok) {
      discoveryCache = null;
      operationalCache = { state: 'unavailable', checkedAt, failure: 'unreachable' };
      return operationalCache;
    }
    let json: unknown;
    try {
      json = await readBoundedJson(response);
    } catch {
      discoveryCache = null;
      operationalCache = { state: 'unavailable', checkedAt, failure: 'invalid-discovery' };
      return operationalCache;
    }
    const parsed = DiscoverySchema.safeParse(json);
    if (!parsed.success || !canonicalIssuerEq(parsed.data.issuer, config.issuer)) {
      discoveryCache = null;
      operationalCache = { state: 'unavailable', checkedAt, failure: 'invalid-discovery' };
      return operationalCache;
    }

    try {
      // Browser authorization_endpoint MUST stay https://
      assertSafeOutboundUrl(parsed.data.authorization_endpoint, {
        allowHttp: false,
        field: 'authorization_endpoint',
      });
      const tokenEndpoint = rewriteBackchannelEndpoint(
        parsed.data.token_endpoint,
        config.issuer,
        config.internalBackchannelUrl,
        allowBackchannelHttp,
        'token_endpoint',
      );
      const jwksUri = rewriteBackchannelEndpoint(
        parsed.data.jwks_uri,
        config.issuer,
        config.internalBackchannelUrl,
        allowBackchannelHttp,
        'jwks_uri',
      );
      const userinfoEndpoint = parsed.data.userinfo_endpoint
        ? rewriteBackchannelEndpoint(
            parsed.data.userinfo_endpoint,
            config.issuer,
            config.internalBackchannelUrl,
            allowBackchannelHttp,
            'userinfo_endpoint',
          )
        : undefined;

      discoveryCache = {
        ...parsed.data,
        token_endpoint: tokenEndpoint,
        jwks_uri: jwksUri,
        ...(userinfoEndpoint ? { userinfo_endpoint: userinfoEndpoint } : {}),
      };
      operationalCache = { state: 'operational', checkedAt };
      return operationalCache;
    } catch {
      discoveryCache = null;
      operationalCache = { state: 'unavailable', checkedAt, failure: 'invalid-discovery' };
      return operationalCache;
    }
  }

  async function getOperationalState(
    options?: { readonly forceRefresh?: boolean },
  ): Promise<IdentityProviderOperationalState> {
    const forceRefresh = options?.forceRefresh === true;
    const callStartedAt = Date.now();
    if (
      !forceRefresh &&
      operationalCache &&
      callStartedAt - operationalCache.checkedAt < OPERATIONAL_REFRESH_INTERVAL_MS
    ) {
      return operationalCache;
    }
    if (!discoveryRefresh || (forceRefresh && discoveryRefresh.startedAt < callStartedAt)) {
      discoveryRefresh = {
        startedAt: callStartedAt,
        promise: refreshDiscovery(),
      };
    }
    const pending = discoveryRefresh;
    try {
      return await pending.promise;
    } finally {
      if (discoveryRefresh === pending) {
        discoveryRefresh = null;
      }
    }
  }

  async function discover(): Promise<Discovery> {
    const operational = await getOperationalState();
    if (operational.state !== 'operational' || !discoveryCache) {
      throw new Error(
        `oidc "${config.id}": discovery ${operational.state === 'unavailable' ? operational.failure : 'unavailable'}`,
      );
    }
    return discoveryCache;
  }

  async function getJwks(force = false): Promise<ReturnType<typeof createLocalJWKSet>> {
    if (jwksCache && !force) {
      return jwksCache;
    }
    const { jwks_uri } = await discover();
    const res = await doFetch(jwks_uri);
    if (!res.ok) {
      throw new Error(`oidc "${config.id}": JWKS fetch failed (${res.status})`);
    }
    const jwks = (await readBoundedJson(res)) as JSONWebKeySet;
    jwksCache = createLocalJWKSet(jwks);
    return jwksCache;
  }

  async function verifyIdToken(idToken: string): Promise<JWTPayload> {
    const opts = {
      algorithms,
      issuer: config.issuer,
      audience: config.clientId,
      clockTolerance: clockToleranceSec,
    };
    try {
      const { payload } = await jwtVerify(idToken, await getJwks(), opts);
      return payload;
    } catch (err) {
      // A key-rotation miss is the one recoverable case: refetch JWKS once and
      // retry. Any other failure (bad sig, alg, iss, aud, exp) propagates.
      const code = (err as { code?: string }).code;
      if (code === 'ERR_JWKS_NO_MATCHING_KEY') {
        const { payload } = await jwtVerify(idToken, await getJwks(true), opts);
        return payload;
      }
      throw err;
    }
  }

  const provider: GatewayRedirectIdentityProvider & {
    readonly label?: string;
    readonly preset?: OidcPreset;
  } = {
    id: config.id,
    kind: 'redirect',
    supportsFreshReauth: true,
    ...(config.label !== undefined ? { label: config.label } : {}),
    ...(config.preset !== undefined ? { preset: config.preset } : {}),

    getOperationalState,

    async startAuthorization(ctx: RedirectStartContext): Promise<RedirectStartResult> {
      const { authorization_endpoint } = await discover();
      const nonce = base64url(randomBytes(16));
      const url = new URL(authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', ctx.redirectUri);
      url.searchParams.set('scope', scopeParam);
      url.searchParams.set('state', ctx.state);
      url.searchParams.set('nonce', nonce);

      const session: Record<string, unknown> = { nonce };
      if (ctx.purpose !== undefined) {
        session.purpose = ctx.purpose;
      }
      if (ctx.forceReauth === true) {
        url.searchParams.set('prompt', 'login');
        session.forceReauth = true;
        session.startedAt = Date.now();
      }
      if (
        ctx.maxAuthAgeSec !== undefined &&
        Number.isFinite(ctx.maxAuthAgeSec) &&
        ctx.maxAuthAgeSec >= 0
      ) {
        const maxAuthAgeSec = Math.floor(ctx.maxAuthAgeSec);
        url.searchParams.set('max_age', String(maxAuthAgeSec));
        session.maxAuthAgeSec = maxAuthAgeSec;
      }

      if (pkceEnabled) {
        const codeVerifier = base64url(randomBytes(32));
        const challenge = base64url(createHash('sha256').update(codeVerifier).digest());
        url.searchParams.set('code_challenge', challenge);
        url.searchParams.set('code_challenge_method', 'S256');
        session.codeVerifier = codeVerifier;
      }

      return { redirectUrl: url.toString(), session };
    },

    async authenticate(input: unknown): Promise<GatewayIdentityResult> {
      const bundle = asBundle(input);

      if (bundle.error) {
        return { ok: false, reason: 'invalid' };
      }
      if (!bundle.code || !bundle.redirectUri) {
        return { ok: false, reason: 'invalid' };
      }

      const { token_endpoint, userinfo_endpoint } = await discover();

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: bundle.code,
        redirect_uri: bundle.redirectUri,
      });
      const headers: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      };

      if (authMethod === 'client_secret_basic') {
        const encoded = Buffer.from(
          `${encodeURIComponent(config.clientId)}:${encodeURIComponent(secret ?? '')}`,
          'utf8',
        ).toString('base64');
        headers.authorization = `Basic ${encoded}`;
      } else if (authMethod === 'client_secret_post') {
        body.set('client_id', config.clientId);
        body.set('client_secret', secret ?? '');
      } else {
        body.set('client_id', config.clientId);
      }

      if (pkceEnabled && bundle.session?.codeVerifier) {
        body.set('code_verifier', bundle.session.codeVerifier);
      }

      const tokenRes = await doFetch(token_endpoint, {
        method: 'POST',
        headers,
        body: body.toString(),
      });
      if (!tokenRes.ok) {
        throw new Error(`oidc "${config.id}": token endpoint error (${tokenRes.status})`);
      }

      const tokenJson = (await readBoundedJson(tokenRes)) as {
        id_token?: string;
        access_token?: string;
      };
      const idToken = tokenJson.id_token;
      if (!idToken) {
        return { ok: false, reason: 'invalid' };
      }

      let payload: JWTPayload;
      try {
        payload = await verifyIdToken(idToken);
      } catch {
        return { ok: false, reason: 'invalid' };
      }

      const expectedNonce = bundle.session?.nonce;
      if (!expectedNonce || payload.nonce !== expectedNonce) {
        return { ok: false, reason: 'invalid' };
      }

      const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (!sub) {
        return { ok: false, reason: 'invalid' };
      }

      const idTokenClaims = payload as Record<string, unknown>;
      const missingUsefulClaims =
        extractClaimPath(idTokenClaims, claimPaths.email) === undefined ||
        extractClaimPath(idTokenClaims, claimPaths.groups) === undefined ||
        extractClaimPath(idTokenClaims, claimPaths.displayName) === undefined ||
        extractClaimPath(idTokenClaims, claimPaths.username) === undefined;

      let userInfoClaims: Record<string, unknown> | undefined;
      const shouldFetchUserInfo =
        Boolean(userinfo_endpoint) &&
        Boolean(tokenJson.access_token) &&
        (fetchUserInfoMode === 'always' ||
          (fetchUserInfoMode === 'auto' && missingUsefulClaims));

      if (shouldFetchUserInfo && userinfo_endpoint && tokenJson.access_token) {
        const uiRes = await doFetch(userinfo_endpoint, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${tokenJson.access_token}`,
            accept: 'application/json',
          },
        });
        if (!uiRes.ok) {
          throw new Error(`oidc "${config.id}": userinfo endpoint error (${uiRes.status})`);
        }
        const uiJson = await readBoundedJson(uiRes);
        if (!uiJson || typeof uiJson !== 'object' || Array.isArray(uiJson)) {
          return { ok: false, reason: 'invalid' };
        }
        const candidate = uiJson as Record<string, unknown>;
        const uiSub = typeof candidate.sub === 'string' ? candidate.sub.trim() : '';
        // Security invariant: UserInfo subject MUST match verified ID token subject.
        if (!uiSub || uiSub !== sub) {
          return { ok: false, reason: 'invalid' };
        }
        userInfoClaims = candidate;
      }

      const rawEmail = mergeClaimSources(idTokenClaims, userInfoClaims, claimPaths.email);
      const email = typeof rawEmail === 'string' && rawEmail.trim() !== '' ? rawEmail : undefined;
      if (!email) {
        return { ok: false, reason: 'invalid' };
      }

      const rawEmailVerified = mergeClaimSources(
        idTokenClaims,
        userInfoClaims,
        claimPaths.emailVerified,
      );
      const emailVerified = rawEmailVerified === true;
      if (!emailVerified && !config.allowUnverifiedEmail) {
        return { ok: false, reason: 'invalid' };
      }

      const rawUsername = mergeClaimSources(idTokenClaims, userInfoClaims, claimPaths.username);
      const username =
        typeof rawUsername === 'string' && rawUsername.trim() !== ''
          ? rawUsername.trim()
          : undefined;

      const rawDisplayName = mergeClaimSources(
        idTokenClaims,
        userInfoClaims,
        claimPaths.displayName,
      );
      const displayName =
        typeof rawDisplayName === 'string' && rawDisplayName.trim() !== ''
          ? rawDisplayName.trim()
          : undefined;

      const overageDetected =
        hasGroupsOverage(idTokenClaims, claimPaths.groups) ||
        hasGroupsOverage(userInfoClaims, claimPaths.groups);
      const rawGroups = mergeClaimSources(idTokenClaims, userInfoClaims, claimPaths.groups);
      const extractedGroups = normalizeStringArray(rawGroups);
      let groups: string[] | undefined;
      let groupsComplete: boolean | undefined;
      if (overageDetected && extractedGroups === undefined) {
        groups = undefined;
        groupsComplete = false;
      } else if (overageDetected) {
        groups = undefined;
        groupsComplete = false;
      } else if (extractedGroups !== undefined) {
        groups = extractedGroups;
        groupsComplete = true;
      }

      let authenticatedAt: number | undefined;
      let reauthenticated: boolean | undefined;
      if (typeof payload.auth_time === 'number' && Number.isFinite(payload.auth_time)) {
        authenticatedAt = payload.auth_time * 1000;
        const nowMs = Date.now();
        const notTooFarInFuture = authenticatedAt <= nowMs + 5_000;
        const maxAuthAgeSec =
          typeof bundle.session?.maxAuthAgeSec === 'number' &&
          Number.isFinite(bundle.session.maxAuthAgeSec) &&
          bundle.session.maxAuthAgeSec >= 0
            ? bundle.session.maxAuthAgeSec
            : undefined;
        const startedAt =
          typeof bundle.session?.startedAt === 'number' &&
          Number.isFinite(bundle.session.startedAt)
            ? bundle.session.startedAt
            : undefined;

        if (maxAuthAgeSec !== undefined && maxAuthAgeSec > 0) {
          reauthenticated =
            notTooFarInFuture && nowMs - authenticatedAt <= maxAuthAgeSec * 1000;
        } else if (maxAuthAgeSec === 0) {
          reauthenticated =
            notTooFarInFuture &&
            (startedAt !== undefined
              ? authenticatedAt >= startedAt - 60_000
              : nowMs - authenticatedAt <= 60_000);
        } else if (startedAt !== undefined) {
          reauthenticated =
            notTooFarInFuture && authenticatedAt >= startedAt - 60_000;
        } else {
          reauthenticated = notTooFarInFuture && nowMs - authenticatedAt <= 300_000;
        }
      }

      return {
        ok: true,
        email: canonicalizeEmail(email),
        emailVerified,
        externalId: sub,
        ...(username !== undefined ? { username } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(groups !== undefined ? { groups } : {}),
        ...(groupsComplete !== undefined ? { groupsComplete } : {}),
        ...(authenticatedAt !== undefined ? { authenticatedAt } : {}),
        ...(reauthenticated !== undefined ? { reauthenticated } : {}),
      };
    },
  };

  Object.defineProperty(provider, 'dispose', {
    value: () => transport.close(),
    enumerable: false,
  });

  return provider;
}
