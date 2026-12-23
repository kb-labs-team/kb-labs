/**
 * @module @kb-labs/gateway-auth/trusted-proxy
 *
 * Trusted reverse-proxy / zero-trust header authentication helpers
 * (`ADR-0063` §1.3, `S-398.6`, `S-398.13`–`S-398.15`).
 *
 * Security invariants:
 * - Provenance is evaluated strictly against normalized `remoteAddress`
 *   (`request.raw.socket.remoteAddress`) — **never** `X-Forwarded-For` or `Forwarded` (`S-398.6`).
 * - Supports IPv4, IPv6, and IPv4-mapped IPv6 (`::ffff:10.0.0.1` / `::ffff:0a00:0001`) CIDRs.
 * - Untrusted edges have claimed proxy identity headers stripped (or rejected when
 *   attempting direct proxy authentication).
 * - Duplicate or conflicting proxy identity headers fail closed with `401 KB_AUTH_REQUIRED` (`S-398.13`).
 * - Simultaneous conflicting cookie/Bearer principal vs proxy header fails closed with `401` (`S-398.14`).
 * - Browser state-mutating methods under `proxy-session` require matching same-origin `Origin`
 *   and `kb_csrf` / `X-CSRF-Token` verification (`403 KB_AUTH_FORBIDDEN`, `S-398.14`).
 */

import { isIP } from 'node:net';
import type {
  AuthRequestMeta,
  ProxySessionPrincipal,
} from '@kb-labs/core-contracts';
import type { AccountProvisioningConfig, AccountResolver } from './account-resolver.js';
import { verifyCsrfToken } from './csrf.js';
import type { NormalizedAuthAdapter } from './provider-registry.js';
import { GatewayAuthError } from './rbac-errors.js';

type ParsedIp =
  | { readonly family: 4; readonly bits: bigint }
  | { readonly family: 6; readonly bits: bigint; readonly embeddedIpv4?: bigint };

function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let acc = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    if (part.length > 1 && part.startsWith('0')) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    acc = (acc << 8n) | BigInt(n);
  }
  return acc;
}

function parseIpv6ToBigInt(rawIp: string): ParsedIp | null {
  // Strip zone index (e.g. `fe80::1%lo0`)
  const zoneIdx = rawIp.indexOf('%');
  const ip = (zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp).toLowerCase();
  if (isIP(ip) !== 6) {
    return null;
  }

  // Handle trailing dotted IPv4 in IPv6 (e.g. `::ffff:192.168.1.1`)
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Bits = parseIpv4ToBigInt(normalized.slice(lastColon + 1));
    if (v4Bits === null) {
      return null;
    }
    const hi = Number((v4Bits >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4Bits & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }

  const head = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (head.length + tail.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) {
    return null;
  }

  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (groups.length !== 8) {
    return null;
  }

  let bits = 0n;
  for (const g of groups) {
    const val = Number.parseInt(g, 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) {
      return null;
    }
    bits = (bits << 16n) | BigInt(val);
  }

  // Check RFC 4291 IPv4-mapped IPv6 prefix `::ffff:0:0/96` (`0x0000...ffff________`)
  const upper96 = bits >> 32n;
  const embeddedIpv4 = upper96 === 0xffffn ? bits & 0xffffffffn : undefined;

  return { family: 6, bits, ...(embeddedIpv4 !== undefined ? { embeddedIpv4 } : {}) };
}

export function parseNormalizedIp(rawAddress: string | undefined): ParsedIp | null {
  if (!rawAddress || typeof rawAddress !== 'string') {
    return null;
  }
  let trimmed = rawAddress.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  const family = isIP(trimmed.includes('%') ? trimmed.slice(0, trimmed.indexOf('%')) : trimmed);
  if (family === 4) {
    const bits = parseIpv4ToBigInt(trimmed);
    return bits !== null ? { family: 4, bits } : null;
  }
  if (family === 6) {
    return parseIpv6ToBigInt(trimmed);
  }
  return null;
}

interface ParsedCidr {
  readonly family: 4 | 6;
  readonly network: bigint;
  readonly mask: bigint;
  readonly embeddedIpv4Network?: { readonly network: bigint; readonly mask: bigint };
}

export function parseCidr(rawCidr: string): ParsedCidr {
  const trimmed = rawCidr.trim();
  const slashIdx = trimmed.indexOf('/');
  const addrPart = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : trimmed;
  const parsedAddr = parseNormalizedIp(addrPart);
  if (!parsedAddr) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid CIDR address "${rawCidr}".`,
      { details: { field: 'trustedProxyCidrs' } },
    );
  }

  const totalBits = parsedAddr.family === 4 ? 32 : 128;
  let prefixLen = totalBits;
  if (slashIdx >= 0) {
    const rawPrefix = trimmed.slice(slashIdx + 1);
    if (!/^\d{1,3}$/.test(rawPrefix)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid CIDR prefix length in "${rawCidr}".`,
        { details: { field: 'trustedProxyCidrs' } },
      );
    }
    prefixLen = Number(rawPrefix);
    if (prefixLen < 0 || prefixLen > totalBits) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `CIDR prefix length out of range in "${rawCidr}".`,
        { details: { field: 'trustedProxyCidrs' } },
      );
    }
  }

  const allOnes = (1n << BigInt(totalBits)) - 1n;
  const mask =
    prefixLen === 0 ? 0n : (allOnes << BigInt(totalBits - prefixLen)) & allOnes;
  const network = parsedAddr.bits & mask;

  let embeddedIpv4Network: { network: bigint; mask: bigint } | undefined;
  if (parsedAddr.family === 6 && parsedAddr.embeddedIpv4 !== undefined && prefixLen >= 96) {
    const v4Prefix = prefixLen - 96;
    const v4AllOnes = 0xffffffffn;
    const v4Mask = v4Prefix === 0 ? 0n : (v4AllOnes << BigInt(32 - v4Prefix)) & v4AllOnes;
    embeddedIpv4Network = {
      network: parsedAddr.embeddedIpv4 & v4Mask,
      mask: v4Mask,
    };
  }

  return {
    family: parsedAddr.family,
    network,
    mask,
    ...(embeddedIpv4Network !== undefined ? { embeddedIpv4Network } : {}),
  };
}

/**
 * Evaluate whether `remoteAddress` (`request.raw.socket.remoteAddress`) falls within
 * `trustedProxyCidrs`. Normalizes IPv4-mapped IPv6 (`::ffff:a.b.c.d`) against IPv4 CIDRs
 * and vice versa. Never reads `X-Forwarded-For` (`S-398.6`).
 */
export function isTrustedProxyRemoteAddress(
  remoteAddress: string | undefined,
  trustedProxyCidrs: readonly string[],
): boolean {
  if (!trustedProxyCidrs || trustedProxyCidrs.length === 0) {
    return false;
  }
  const peer = parseNormalizedIp(remoteAddress);
  if (!peer) {
    return false;
  }

  for (const rawCidr of trustedProxyCidrs) {
    let cidr: ParsedCidr;
    try {
      cidr = parseCidr(rawCidr);
    } catch {
      continue;
    }

    if (peer.family === cidr.family) {
      if ((peer.bits & cidr.mask) === cidr.network) {
        return true;
      }
    } else if (peer.family === 6 && peer.embeddedIpv4 !== undefined && cidr.family === 4) {
      // Socket bound on dual-stack `::` reports IPv4 peer as `::ffff:a.b.c.d`
      if ((peer.embeddedIpv4 & cidr.mask) === cidr.network) {
        return true;
      }
    } else if (peer.family === 4 && cidr.family === 6 && cidr.embeddedIpv4Network !== undefined) {
      if ((peer.bits & cidr.embeddedIpv4Network.mask) === cidr.embeddedIpv4Network.network) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strip all claimed proxy identity headers (case-insensitively) from a mutable header map.
 */
export function stripUntrustedProxyHeaders(
  headers: Record<string, unknown>,
  claimedHeaderNames: readonly string[],
): string[] {
  const claimedLower = new Set(claimedHeaderNames.map((h) => h.toLowerCase()));
  const stripped: string[] = [];
  for (const key of Object.keys(headers)) {
    if (claimedLower.has(key.toLowerCase())) {
      delete headers[key];
      stripped.push(key);
    }
  }
  return stripped;
}

export type ProxyHeaderInspectionResult =
  | {
      readonly ok: true;
      readonly present: boolean;
      readonly normalizedHeaders: Record<string, string>;
    }
  | {
      readonly ok: false;
      readonly reason: 'duplicate_header_keys' | 'multiple_header_values' | 'conflicting_comma_values';
      readonly headerName: string;
    };

/**
 * Inspect proxy identity headers for presence and duplicate/conflicting values (`S-398.13`).
 */
export function inspectProxyIdentityHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  claimedHeaderNames: readonly string[],
): ProxyHeaderInspectionResult {
  const claimedLower = new Set(claimedHeaderNames.map((h) => h.toLowerCase()));
  const seenLowerToValue = new Map<string, string>();

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const lower = rawKey.toLowerCase();
    if (!claimedLower.has(lower) || rawVal === undefined) {
      continue;
    }

    if (seenLowerToValue.has(lower)) {
      return { ok: false, reason: 'duplicate_header_keys', headerName: lower };
    }

    if (Array.isArray(rawVal)) {
      if (rawVal.length > 1) {
        return { ok: false, reason: 'multiple_header_values', headerName: lower };
      }
      if (rawVal.length === 1 && typeof rawVal[0] === 'string') {
        if (hasConflictingCommaSeparatedIdentity(lower, rawVal[0])) {
          return { ok: false, reason: 'conflicting_comma_values', headerName: lower };
        }
        seenLowerToValue.set(lower, rawVal[0]);
      }
      continue;
    }

    if (typeof rawVal === 'string') {
      if (hasConflictingCommaSeparatedIdentity(lower, rawVal)) {
        return { ok: false, reason: 'conflicting_comma_values', headerName: lower };
      }
      seenLowerToValue.set(lower, rawVal);
    }
  }

  return {
    ok: true,
    present: seenLowerToValue.size > 0,
    normalizedHeaders: Object.fromEntries(seenLowerToValue),
  };
}

function hasConflictingCommaSeparatedIdentity(headerLower: string, value: string): boolean {
  // Single-valued subject/user/email/assertion headers folded by HTTP parsers as "alice, bob"
  // indicate duplicate HTTP headers injected upstream (`S-398.13`).
  if (headerLower.includes('group') || headerLower.includes('role')) {
    return false;
  }
  if (!value.includes(',')) {
    return false;
  }
  const segments = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length > 1;
}

const STATE_MUTATING_METHODS: ReadonlySet<string> = new Set<string>([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

export function verifyBrowserSameOriginAndCsrf(input: {
  readonly method: string;
  readonly expectedOrigin: string;
  readonly originHeader?: string;
  readonly csrfCookie?: string;
  readonly csrfHeader?: string;
}): void {
  if (!STATE_MUTATING_METHODS.has(input.method.toUpperCase())) {
    return;
  }
  if (!input.originHeader || input.originHeader.trim() !== input.expectedOrigin) {
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      'Cross-origin state-mutating request rejected: missing or mismatched Origin header.',
    );
  }
  if (!verifyCsrfToken(input.csrfCookie, input.csrfHeader)) {
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      'State-mutating request rejected: missing or invalid X-CSRF-Token.',
    );
  }
}

export type ProxyLogoutOutcome =
  | {
      readonly clearLocalCookies: true;
      readonly mode: 'redirect-upstream';
      readonly redirectUrl: string;
    }
  | {
      readonly clearLocalCookies: true;
      readonly mode: 'proxy-managed-notice';
      readonly message: string;
    };

export function resolveProxyLogoutOutcome(
  adapter: Pick<NormalizedAuthAdapter, 'id' | 'upstreamLogoutUrl'>,
): ProxyLogoutOutcome {
  if (adapter.upstreamLogoutUrl && adapter.upstreamLogoutUrl.trim() !== '') {
    return {
      clearLocalCookies: true,
      mode: 'redirect-upstream',
      redirectUrl: adapter.upstreamLogoutUrl,
    };
  }
  return {
    clearLocalCookies: true,
    mode: 'proxy-managed-notice',
    message: `Local session cookies were cleared, but authentication is managed by upstream proxy "${adapter.id}". Sign out at your identity proxy to end access.`,
  };
}

export interface AuthenticateTrustedProxyInput {
  readonly adapter: NormalizedAuthAdapter;
  readonly providerNamespaceId: string;
  readonly tenantId: string;
  readonly trustedProxyCidrs: readonly string[];
  readonly request: AuthRequestMeta;
  readonly accountResolver: AccountResolver;
  readonly provisioning?: AccountProvisioningConfig;
  /** Simultaneous cookie/Bearer userId if another credential was also sent on the request (`S-398.14`). */
  readonly concurrentAuthenticatedUserId?: string;
  /** When true, enforces same-origin `Origin` + `X-CSRF-Token` on `POST`/`PUT`/`PATCH`/`DELETE` (`S-398.14`). */
  readonly enforceBrowserCsrf?: {
    readonly expectedOrigin: string;
    readonly csrfCookie?: string;
    readonly csrfHeader?: string;
  };
}

export async function authenticateTrustedProxyRequest(
  input: AuthenticateTrustedProxyInput,
): Promise<{
  readonly principal: ProxySessionPrincipal;
  readonly userId: string;
  readonly policyRevision: number;
} | null> {
  const inspection = inspectProxyIdentityHeaders(
    input.request.headers,
    input.adapter.identityHeaderNames,
  );
  if (!inspection.ok) {
    throw new GatewayAuthError(
      'KB_AUTH_REQUIRED',
      `Conflicting or duplicate proxy identity header "${inspection.headerName}".`,
    );
  }
  if (!inspection.present) {
    return null;
  }

  // Strictly verify socket `remoteAddress` against `trustedProxyCidrs` — ignoring `X-Forwarded-For` (`S-398.6`)!
  if (!isTrustedProxyRemoteAddress(input.request.remoteAddress, input.trustedProxyCidrs)) {
    throw new GatewayAuthError(
      'KB_AUTH_REQUIRED',
      'Proxy identity headers rejected: socket remoteAddress is outside gateway.auth.trustedProxyCidrs.',
    );
  }

  const verified = await input.adapter.authenticateRequest({
    ...input.request,
    tenantId: input.tenantId,
  });
  if (!verified.ok) {
    throw new GatewayAuthError(
      'KB_AUTH_REQUIRED',
      'Proxy identity assertion verification failed.',
    );
  }

  const resolved = await input.accountResolver.resolve({
    tenantId: input.tenantId,
    providerId: input.adapter.id,
    providerNamespaceId: input.providerNamespaceId,
    identity: verified.identity,
    provisioning: input.provisioning,
  });

  // Conflicting dual-principal identity check (`S-398.14`): never silently switch users!
  if (
    input.concurrentAuthenticatedUserId !== undefined &&
    input.concurrentAuthenticatedUserId !== resolved.user.userId
  ) {
    throw new GatewayAuthError(
      'KB_AUTH_REQUIRED',
      'Conflicting simultaneous proxy identity and session/Bearer credential.',
    );
  }

  if (input.enforceBrowserCsrf) {
    const originHeader =
      typeof input.request.headers.origin === 'string'
        ? input.request.headers.origin
        : typeof input.request.headers.Origin === 'string'
          ? input.request.headers.Origin
          : undefined;
    verifyBrowserSameOriginAndCsrf({
      method: input.request.method ?? 'GET',
      expectedOrigin: input.enforceBrowserCsrf.expectedOrigin,
      originHeader,
      csrfCookie: input.enforceBrowserCsrf.csrfCookie,
      csrfHeader: input.enforceBrowserCsrf.csrfHeader,
    });
  }

  const principal: ProxySessionPrincipal = {
    kind: 'proxy-session',
    userId: resolved.user.userId,
    tenantId: input.tenantId,
    providerNamespaceId: input.providerNamespaceId,
    assurance: 'none',
  };

  return {
    principal,
    userId: resolved.user.userId,
    policyRevision: resolved.policyRevision,
  };
}
