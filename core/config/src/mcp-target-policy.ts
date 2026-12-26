/**
 * @module @kb-labs/core-config/mcp-target-policy
 *
 * Canonical outbound MCP transport, SSRF, and subprocess-environment policy
 * shared across Host connection testing and runtime connectors (ADR-0067).
 *
 * Security invariants:
 *   - In `securedMode`, `stdio` MCP execution is ALWAYS forbidden (no env escape hatch).
 *   - In `securedMode`, remote URLs must use `https:` (unless matching a
 *     platform-derived `trustedBuiltinUrl` origin + path) and must never resolve
 *     to loopback, private, link-local, carrier-grade NAT, or cloud metadata IPs.
 *   - IPv4, IPv6, and IPv4-mapped IPv6 addresses (dotted & hex forms) are checked.
 *   - Subprocess `stdio` environments receive only a minimal allowlist plus
 *     explicitly referenced `${KB_MCP_*}` secret vars — never the full Host env.
 */

import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { isReservedMcpEnvVar, type McpServerConfig } from './mcp-servers-store.js';

export const CLOUD_METADATA_HOSTS: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
  '100.100.100.200',
]);

const STDIO_SAFE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
] as const;

export class McpTargetError extends Error {
  readonly code = 'KB_MCP_TARGET_BLOCKED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'McpTargetError';
  }
}

export interface AssertSafeMcpTargetOptions {
  readonly securedMode: boolean;
  /** Platform-derived trusted built-in endpoint URL (never user-supplied). */
  readonly trustedBuiltinUrl?: string;
  /** Optional allowlist of exact hostnames or `*.domain.com` wildcards. */
  readonly allowedDomains?: readonly string[];
}

function normalizeHostname(raw: string): string {
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  return unbracketed.toLowerCase().replace(/\.+$/, '');
}

/**
 * Checks whether `hostname` matches an exact domain (`mcp.figma.com`) or
 * wildcard (`*.figma.com`, matching subdomains only) in `allowedDomains`.
 */
export function matchesAllowedMcpDomains(
  hostname: string,
  allowedDomains: readonly string[],
): boolean {
  const host = normalizeHostname(hostname);
  if (!host) {
    return false;
  }
  for (const rawPattern of allowedDomains) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.+$/, '');
    if (!pattern) {
      continue;
    }
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (suffix && host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true;
      }
      continue;
    }
    if (host === pattern) {
      return true;
    }
  }
  return false;
}

function isBlockedIpv4Tuple(
  a: number,
  b: number,
  securedMode: boolean,
): string | undefined {
  if (a === 169 && b === 254) {
    return 'Link-local / cloud metadata IPv4 targets (169.254.0.0/16) are blocked for MCP servers.';
  }
  if (!securedMode) {
    return undefined;
  }
  if (a === 0 || a === 127) {
    return 'Loopback IPv4 targets are blocked for MCP servers in secured mode.';
  }
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'Private IPv4 targets are blocked for MCP servers in secured mode.';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 'Carrier-grade NAT IPv4 targets are blocked for MCP servers in secured mode.';
  }
  return undefined;
}

/**
 * Expand a canonical IPv6 literal (with optional `::` compression or dotted
 * IPv4 tail) into 8 16-bit numeric hextets, or return `null` if invalid.
 */
function parseIpv6Hextets(address: string): number[] | null {
  const lower = address.toLowerCase().split('%')[0] ?? '';
  if (!lower) {
    return null;
  }
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = normalized.slice(lastColon + 1);
    if (isIP(ipv4Tail) !== 4) {
      return null;
    }
    const parts = ipv4Tail.split('.').map(Number);
    const hi = ((parts[0]! << 8) | parts[1]!).toString(16);
    const lo = ((parts[2]! << 8) | parts[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) {
    return null;
  }
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...right,
  ];
  const nums = full.map((part) => Number.parseInt(part, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return nums;
}

/**
 * Returns a human-readable block reason when `ip` is disallowed, or `undefined` if allowed.
 */
export function getBlockedMcpIpReason(ip: string, securedMode: boolean): string | undefined {
  const version = isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    return isBlockedIpv4Tuple(a!, b!, securedMode);
  }
  if (version === 6) {
    const hextets = parseIpv6Hextets(ip);
    if (!hextets) {
      return securedMode ? 'Invalid IPv6 MCP target address.' : undefined;
    }
    // Check NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48) prefixes (S-384.1).
    if (
      hextets[0] === 0x0064
      && hextets[1] === 0xff9b
      && (
        (hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0)
        || hextets[2] === 0x0001
      )
    ) {
      if (hextets[2] === 0x0001) {
        if (securedMode) {
          return 'NAT64 local-use IPv6 targets (64:ff9b:1::/48) are blocked for MCP servers in secured mode.';
        }
      } else {
        const a = (hextets[6]! >> 8) & 0xff;
        const b = hextets[6]! & 0xff;
        const embeddedReason = isBlockedIpv4Tuple(a, b, securedMode);
        if (embeddedReason) {
          return `NAT64-embedded IPv4 target blocked: ${embeddedReason}`;
        }
        if (securedMode) {
          return 'NAT64 IPv6 targets (64:ff9b::/96) are blocked for MCP servers in secured mode.';
        }
      }
    }
    // Check IPv4-mapped (::ffff:a.b.c.d / ::ffff:7f00:1) & IPv4-compatible (::a.b.c.d).
    const isZeroPrefix =
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0;
    if (isZeroPrefix && (hextets[5] === 0xffff || (hextets[5] === 0 && (hextets[6] !== 0 || hextets[7]! > 1)))) {
      const a = (hextets[6]! >> 8) & 0xff;
      const b = hextets[6]! & 0xff;
      return isBlockedIpv4Tuple(a, b, securedMode);
    }
    // Unspecified (::) and loopback (::1).
    if (isZeroPrefix && hextets[5] === 0 && (hextets[7] === 0 || hextets[7] === 1)) {
      if (securedMode) {
        return 'Loopback IPv6 targets are blocked for MCP servers in secured mode.';
      }
    }
    // Link-local fe80::/10.
    if ((hextets[0]! & 0xffc0) === 0xfe80) {
      return 'Link-local IPv6 targets (fe80::/10) are blocked for MCP servers.';
    }
    // Unique local fc00::/7.
    if (securedMode && (hextets[0]! & 0xfe00) === 0xfc00) {
      return 'Unique local IPv6 targets (fc00::/7) are blocked for MCP servers in secured mode.';
    }
  }
  return undefined;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  return getBlockedMcpIpReason(ip, true) !== undefined;
}

function assertSafeIp(ip: string, securedMode: boolean): void {
  const reason = getBlockedMcpIpReason(ip, securedMode);
  if (reason) {
    throw new McpTargetError(reason);
  }
}

function matchesTrustedBuiltinUrl(candidate: URL, trustedBuiltinUrl: string | undefined): boolean {
  if (!trustedBuiltinUrl) {
    return false;
  }
  try {
    const trusted = new URL(trustedBuiltinUrl);
    return (
      candidate.origin === trusted.origin
      && candidate.pathname.replace(/\/+$/, '') === trusted.pathname.replace(/\/+$/, '')
      && !candidate.username
      && !candidate.password
      && !candidate.search
      && !candidate.hash
    );
  } catch {
    return false;
  }
}

export interface ValidatedMcpUrl {
  readonly url: URL;
  readonly pinnedAddresses: ReadonlyArray<{ address: string; family: 4 | 6 }>;
}

/**
 * Validates an outbound MCP URL against SSRF, scheme, and metadata rules,
 * returning resolved DNS addresses so callers can pin them at connect time
 * to prevent DNS rebinding races.
 */
export async function resolveAndValidateMcpUrl(
  rawUrl: string,
  opts: AssertSafeMcpTargetOptions,
): Promise<ValidatedMcpUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpTargetError('Invalid MCP URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new McpTargetError(`Unsupported MCP URL scheme "${parsed.protocol}".`);
  }
  if (parsed.username || parsed.password) {
    throw new McpTargetError('MCP URLs must not contain embedded credentials.');
  }
  if (matchesTrustedBuiltinUrl(parsed, opts.trustedBuiltinUrl)) {
    return { url: parsed, pinnedAddresses: [] };
  }
  if (opts.securedMode && parsed.protocol !== 'https:') {
    throw new McpTargetError('Remote MCP servers must use HTTPS in secured mode.');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new McpTargetError('MCP URL is missing a hostname.');
  }
  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new McpTargetError(`Cloud metadata endpoint "${host}" is blocked for MCP targets.`);
  }
  if (opts.securedMode && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new McpTargetError('Loopback hostname targets are blocked for MCP servers in secured mode.');
  }
  if (opts.allowedDomains && opts.allowedDomains.length > 0 && !matchesAllowedMcpDomains(host, opts.allowedDomains)) {
    throw new McpTargetError(`MCP target domain "${host}" is not in allowedRemoteDomains policy.`);
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4 || ipVersion === 6) {
    assertSafeIp(host, opts.securedMode);
    return { url: parsed, pinnedAddresses: [{ address: host, family: ipVersion }] };
  }
  if (opts.securedMode) {
    const records = await dns.lookup(host, { all: true }).catch(() => {
      throw new McpTargetError(`Could not resolve MCP hostname "${host}".`);
    });
    if (records.length === 0) {
      throw new McpTargetError(`Could not resolve MCP hostname "${host}".`);
    }
    const pinned: Array<{ address: string; family: 4 | 6 }> = [];
    for (const record of records) {
      assertSafeIp(record.address, true);
      if (record.family === 4 || record.family === 6) {
        pinned.push({ address: record.address, family: record.family });
      }
    }
    return { url: parsed, pinnedAddresses: pinned };
  }
  return { url: parsed, pinnedAddresses: [] };
}

/**
 * Validates an outbound MCP URL against SSRF, scheme, and metadata rules.
 */
export async function assertSafeMcpUrl(
  rawUrl: string,
  opts: AssertSafeMcpTargetOptions,
): Promise<URL> {
  const { url } = await resolveAndValidateMcpUrl(rawUrl, opts);
  return url;
}

/**
 * Validates an MCP server configuration before persisting, testing, or connecting.
 */
export async function assertSafeMcpTarget(
  config: Pick<McpServerConfig, 'transport' | 'command' | 'url'>,
  opts: AssertSafeMcpTargetOptions,
): Promise<void> {
  if (config.transport === 'stdio') {
    if (opts.securedMode) {
      throw new McpTargetError(
        'Arbitrary stdio MCP execution is forbidden in secured mode.',
      );
    }
    return;
  }
  if (!config.url) {
    throw new McpTargetError('Remote MCP servers require a URL.');
  }
  await assertSafeMcpUrl(config.url, opts);
}

/**
 * Validates a server-supplied SSE `endpoint` event URL: must share the exact
 * origin of the initial SSE URL and pass the same SSRF checks before any
 * headers or JSON-RPC payloads are sent to it.
 */
export async function assertSafeSseEndpoint(
  baseUrl: string,
  endpointData: string,
  opts: AssertSafeMcpTargetOptions,
): Promise<string> {
  const base = new URL(baseUrl);
  let resolved: URL;
  try {
    resolved = new URL(endpointData, base);
  } catch {
    throw new McpTargetError('SSE MCP server returned an invalid endpoint URL.');
  }
  if (resolved.origin !== base.origin) {
    throw new McpTargetError('SSE MCP endpoint must share the same origin as the server URL.');
  }
  if (resolved.username || resolved.password) {
    throw new McpTargetError('SSE MCP endpoint must not contain embedded credentials.');
  }
  await assertSafeMcpUrl(`${resolved.origin}${resolved.pathname}`, opts);
  return resolved.href;
}

/**
 * Builds a minimal, sanitized environment for local `stdio` MCP subprocesses.
 * Never leaks unrelated Host environment variables or credentials.
 */
export function buildSanitizedStdioEnv(
  envRefs: Record<string, string> | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of STDIO_SAFE_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      childEnv[key] = value;
    }
  }
  if (envRefs) {
    for (const [key, ref] of Object.entries(envRefs)) {
      const varName = ref.slice(2, -1);
      if (isReservedMcpEnvVar(varName)) {
        throw new McpTargetError(`Environment variable "${varName}" is reserved for Host internals.`);
      }
      const value = sourceEnv[varName];
      if (!value) {
        throw new Error(`Environment variable "${varName}" is not set on the host.`);
      }
      childEnv[key] = value;
    }
  }
  return childEnv;
}

/**
 * Resolves `${KB_MCP_*}` secret references from `sourceEnv` for HTTP/SSE headers.
 */
export function resolveMcpSecretRefs(
  refs: Record<string, string> | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  if (!refs) {
    return resolved;
  }
  for (const [key, ref] of Object.entries(refs)) {
    const varName = ref.slice(2, -1);
    if (isReservedMcpEnvVar(varName)) {
      throw new McpTargetError(`Environment variable "${varName}" is reserved for Host internals.`);
    }
    const value = sourceEnv[varName];
    if (!value) {
      throw new Error(`Environment variable "${varName}" is not set on the host.`);
    }
    resolved[key] = value;
  }
  return resolved;
}
