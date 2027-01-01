import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createErrorEnvelope, PluginError, type PluginContextV3 } from '@kb-labs/sdk';

const DELEGATED_AUTH_SOURCES = new Set(['api-token', 'platform-app', 'host-runner']);

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.internal',
  '169.254.170.2',
]);

const FORBIDDEN_CAUSE = 'Delegated tokens cannot perform operator approvals or modify MCP server settings.';

export interface OperatorGateDenial {
  ok: false;
  error: ReturnType<typeof createErrorEnvelope>;
}

interface HostAuthCarrier {
  securedMode?: boolean;
  canApprove?: boolean;
  authContext?: { source?: unknown };
  forwardedIdentity?: { source?: unknown; auth?: { source?: unknown } };
  headers?: Readonly<Record<string, string | string[] | undefined>>;
}

function readHeader(
  headers: Readonly<Record<string, string | string[] | undefined>> | undefined,
  name: string,
): { value: string | undefined; ambiguous: boolean } {
  if (!headers) { return { value: undefined, ambiguous: false }; }
  const lower = name.toLowerCase();
  let matched: string | undefined;
  let seen = false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) { continue; }
    if (Array.isArray(value) || seen) {
      return { value: undefined, ambiguous: true };
    }
    if (typeof value === 'string') {
      matched = value;
      seen = true;
    }
  }
  return { value: matched, ambiguous: false };
}

function secretMatches(expected: string, received: string | undefined): boolean {
  if (!received) { return false; }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const receivedDigest = createHash('sha256').update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function isDelegatedSource(source: unknown): source is string {
  return typeof source === 'string' && DELEGATED_AUTH_SOURCES.has(source);
}

function extractAuthSource(hostContext: HostAuthCarrier | undefined): { value: string | undefined; ambiguous: boolean } {
  if (!hostContext) { return { value: undefined, ambiguous: false }; }
  if (typeof hostContext.authContext?.source === 'string') {
    return { value: hostContext.authContext.source, ambiguous: false };
  }
  if (typeof hostContext.forwardedIdentity?.auth?.source === 'string') {
    return { value: hostContext.forwardedIdentity.auth.source, ambiguous: false };
  }
  if (typeof hostContext.forwardedIdentity?.source === 'string') {
    return { value: hostContext.forwardedIdentity.source, ambiguous: false };
  }
  return readHeader(hostContext.headers, 'x-kb-auth-source');
}

function makeForbiddenDenial(cause: string = FORBIDDEN_CAUSE): OperatorGateDenial {
  return {
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: 'human user session' },
      cause,
    }),
  };
}

export function isSecuredMode(ctx: Pick<PluginContextV3, 'hostContext'>): boolean {
  const hostContext = ctx.hostContext as HostAuthCarrier | undefined;
  if (hostContext?.securedMode) { return true; }
  if (process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true') {
    return false;
  }
  return process.env.KB_SECURED_MODE === 'true'
    || Boolean(process.env.GATEWAY_INTERNAL_SECRET);
}

/**
 * Checks whether the current request comes from a human operator rather than a
 * delegated token (`api-token`, `platform-app`, `host-runner`).
 *
 * Returns a `403 KB_AUTH_FORBIDDEN` failure envelope when denied, or `undefined`
 * when allowed. In secured mode, fails closed unless `hostContext.canApprove` is
 * explicitly true or the request carries a valid internal secret with a
 * `browser-session` source and `x-kb-auth-type: user`.
 */
export function requireHumanOperator(ctx: Pick<PluginContextV3, 'hostContext'>): OperatorGateDenial | undefined {
  const hostContext = ctx.hostContext as HostAuthCarrier | undefined;
  const sourceHeader = extractAuthSource(hostContext);
  const authTypeHeader = readHeader(hostContext?.headers, 'x-kb-auth-type');
  const receivedSecretHeader = readHeader(hostContext?.headers, 'x-internal-secret');

  if (sourceHeader.ambiguous || authTypeHeader.ambiguous || receivedSecretHeader.ambiguous) {
    return makeForbiddenDenial('Ambiguous duplicate authentication header.');
  }

  const source = sourceHeader.value;
  const authType = authTypeHeader.value?.toLowerCase();

  if (isDelegatedSource(source) || authType === 'machine') {
    return makeForbiddenDenial();
  }

  if (!isSecuredMode(ctx)) {
    return undefined;
  }

  if (hostContext?.canApprove === true) {
    return undefined;
  }

  const secret = process.env.GATEWAY_INTERNAL_SECRET;
  const receivedSecret = receivedSecretHeader.value;
  if (secret && receivedSecret && secretMatches(secret, receivedSecret) && source === 'browser-session' && authType === 'user') {
    return undefined;
  }

  return makeForbiddenDenial('Invalid or missing human operator authentication context.');
}

/**
 * Throws a `403 KB_AUTH_FORBIDDEN` PluginError when `requireHumanOperator(ctx)`
 * denies access. Keeps REST handler return types unchanged for existing callers.
 */
export function assertHumanOperator(ctx: PluginContextV3): void {
  const denial = requireHumanOperator(ctx);
  if (denial) {
    throw new PluginError(
      denial.error.cause ?? denial.error.message,
      'KB_AUTH_FORBIDDEN',
      { permission: 'human user session' },
    );
  }
}

/**
 * Enforces `plugins:write` on shared project settings routes in secured mode
 * (ADR-0065 / S-417.6). In local mode, access stays unrestricted.
 */
export function assertProjectPluginsWrite(ctx: PluginContextV3): void {
  if (!isSecuredMode(ctx)) {
    return;
  }
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) {
    throw new PluginError(
      'Authenticated project administrator session required to access project plugin settings.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'plugins:write' },
    );
  }
  if (typeof caller.requirePermission === 'function') {
    caller.requirePermission('plugins:write');
    return;
  }
  if (typeof caller.hasPermission === 'function' && caller.hasPermission('plugins:write')) {
    return;
  }
  throw new PluginError(
    'Missing required permission "plugins:write" for project plugin settings.',
    'KB_AUTH_FORBIDDEN',
    { permission: 'plugins:write' },
  );
}

/**
 * Enforces a Tier-2 `@kb-labs/agents` capability slug (e.g. `run`, `fs-write`, `sessions-delete`)
 * in secured mode. Accepts the canonical capability slug, `plugins:write`, or `*`.
 */
export function assertAgentCapability(ctx: PluginContextV3, capability: string): void {
  if (!isSecuredMode(ctx)) {
    return;
  }
  const slug = capability.startsWith('plugin:') ? capability : `plugin:@kb-labs/agents:${capability}`;
  const caller = ctx.caller;
  if (!caller || caller.authenticated === false) {
    throw new PluginError(
      `Authenticated caller required for capability "${slug}".`,
      'KB_AUTH_FORBIDDEN',
      { permission: slug },
    );
  }
  if (typeof caller.hasPermission === 'function') {
    if (caller.hasPermission(slug) || caller.hasPermission('plugins:write') || caller.hasPermission('*')) {
      return;
    }
    throw new PluginError(
      `Missing required capability "${slug}".`,
      'KB_AUTH_FORBIDDEN',
      { permission: slug },
    );
  }
  if (typeof caller.requirePermission === 'function') {
    caller.requirePermission(slug);
    return;
  }
  throw new PluginError(
    `Missing required capability "${slug}".`,
    'KB_AUTH_FORBIDDEN',
    { permission: slug },
  );
}

/**
 * Returns true when the current request originates from a delegated / non-human
 * principal (`api-token`, `platform-app`, `host-runner`, or `machine` auth type).
 */
export function isDelegatedPrincipal(ctx: Pick<PluginContextV3, 'hostContext'>): boolean {
  const hostContext = ctx.hostContext as HostAuthCarrier | undefined;
  const sourceHeader = extractAuthSource(hostContext);
  const authTypeHeader = readHeader(hostContext?.headers, 'x-kb-auth-type');
  if (sourceHeader.ambiguous || authTypeHeader.ambiguous) {
    return true;
  }
  return isDelegatedSource(sourceHeader.value) || authTypeHeader.value?.toLowerCase() === 'machine';
}

/**
 * Resolves the authenticated caller's user ID strictly from server context.
 * Returns empty string in secured mode when absent (never spoofs `local-admin`).
 */
export function resolveCallerUserId(ctx: Pick<PluginContextV3, 'caller' | 'hostContext'>): string {
  const caller = ctx.caller as { userId?: string; id?: string; subject?: string } | undefined;
  return caller?.userId ?? caller?.id ?? caller?.subject ?? (isSecuredMode(ctx) ? '' : 'local-admin');
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number, securedMode: boolean): string | undefined {
  const ip = `${a}.${b}.${c}.${d}`;
  if (CLOUD_METADATA_HOSTS.has(ip)) {
    return `Cloud metadata endpoint "${ip}" is blocked for MCP targets.`;
  }
  if (!securedMode) {
    return undefined;
  }
  if (a === 127) {
    return 'Loopback IPv4 targets are blocked for MCP servers in secured mode.';
  }
  if (a === 0) {
    return 'Unspecified/network IPv4 targets (0.0.0.0/8) are blocked for MCP servers in secured mode.';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 'Carrier-grade NAT IPv4 targets (100.64.0.0/10) are blocked for MCP servers in secured mode.';
  }
  if (a === 10) {
    return 'Private RFC1918 targets (10.0.0.0/8) are blocked for MCP servers in secured mode.';
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return 'Private RFC1918 targets (172.16.0.0/12) are blocked for MCP servers in secured mode.';
  }
  if (a === 192 && b === 168) {
    return 'Private RFC1918 targets (192.168.0.0/16) are blocked for MCP servers in secured mode.';
  }
  if (a === 169 && b === 254) {
    return 'Link-local targets (169.254.0.0/16) are blocked for MCP servers in secured mode.';
  }
  return undefined;
}

function parseIpv6Groups(raw: string): number[] | undefined {
  let addr = raw.toLowerCase();
  const zoneIndex = addr.indexOf('%');
  if (zoneIndex !== -1) {
    addr = addr.slice(0, zoneIndex);
  }

  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const tail = addr.slice(lastColon + 1);
    const octets = tail.split('.').map(part => Number(part));
    if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      return undefined;
    }
    const g6 = (octets[0]! << 8) | octets[1]!;
    const g7 = (octets[2]! << 8) | octets[3]!;
    addr = `${addr.slice(0, lastColon)}:${g6.toString(16)}:${g7.toString(16)}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) {
    return undefined;
  }

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right = doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (doubleColonParts.length === 1 && missing !== 0) {
    return undefined;
  }
  if (missing < 0) {
    return undefined;
  }

  const fullParts = doubleColonParts.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  if (fullParts.length !== 8) {
    return undefined;
  }

  const groups: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) {
      return undefined;
    }
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function checkIpv6(host: string, securedMode: boolean): string | undefined {
  const groups = parseIpv6Groups(host);
  if (!groups) { return undefined; }

  // AWS EC2 IPv6 IMDS (fd00:ec2::254) — always blocked, even in local mode.
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return 'Cloud metadata endpoint "fd00:ec2::254" is blocked for MCP targets.';
  }

  const isZeroPrefix = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  // IPv4-mapped IPv6 (::ffff:a.b.c.d / ::ffff:xxxx:xxxx)
  if (isZeroPrefix && groups[5] === 0xffff) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isBlockedIpv4Octets(a, b, c, d, securedMode);
  }

  // IPv4-compatible IPv6 (::a.b.c.d)
  if (isZeroPrefix && groups[5] === 0 && (groups[6]! !== 0 || groups[7]! > 1)) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    const embeddedReason = isBlockedIpv4Octets(a, b, c, d, securedMode);
    if (embeddedReason) {
      return embeddedReason;
    }
    if (securedMode) {
      return 'IPv4-compatible IPv6 targets are blocked for MCP servers in secured mode.';
    }
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    const embeddedReason = isBlockedIpv4Octets(a, b, c, d, securedMode);
    if (embeddedReason) {
      return embeddedReason;
    }
    if (securedMode) {
      return 'NAT64 IPv6 targets (64:ff9b::/96) are blocked for MCP servers in secured mode.';
    }
  }

  if (!securedMode) {
    return undefined;
  }

  const isAllZero = groups.every(g => g === 0);
  if (isAllZero) {
    return 'Unspecified IPv6 target :: is blocked for MCP servers in secured mode.';
  }
  if (isZeroPrefix && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) {
    return 'Loopback IPv6 target ::1 is blocked for MCP servers in secured mode.';
  }
  if ((groups[0]! & 0xfe00) === 0xfc00) {
    return 'Unique local IPv6 targets (fc00::/7) are blocked for MCP servers in secured mode.';
  }
  if ((groups[0]! & 0xffc0) === 0xfe80) {
    return 'Link-local IPv6 targets (fe80::/10) are blocked for MCP servers in secured mode.';
  }
  return undefined;
}

/**
 * Validates that an MCP server configuration does not run unapproved `stdio`
 * commands in secured mode or target cloud metadata / internal SSRF hosts.
 */
export function assertSafeMcpTarget(
  config: { transport?: string; command?: string; url?: string },
  opts?: { allowStdio?: boolean; securedMode?: boolean },
): void {
  const securedMode = opts?.securedMode ?? (
    !(process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true') &&
    (process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET))
  );
  const allowStdio = opts?.allowStdio === true
    || process.env.KB_AGENTS_ALLOW_STDIO_MCP === 'true'
    || !securedMode;

  if (config.transport === 'stdio' || (Boolean(config.command) && !config.url)) {
    if (!allowStdio) {
      throw new PluginError(
        'Arbitrary stdio MCP execution is disabled in secured mode. Set KB_AGENTS_ALLOW_STDIO_MCP=true only on trusted single-tenant hosts.',
        'KB_AUTH_FORBIDDEN',
        { permission: 'stdio MCP execution' },
      );
    }
    return;
  }

  if (!config.url) {
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new PluginError('Invalid MCP server URL.', 'KB_RUNTIME_INPUT_INVALID');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PluginError(
      `Unsupported MCP server URL scheme "${parsed.protocol}". Only http: and https: are allowed.`,
      'KB_AUTH_FORBIDDEN',
      { permission: 'http(s) MCP target' },
    );
  }

  const rawHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const host = rawHost.toLowerCase().replace(/\.+$/, '');

  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new PluginError(
      `Cloud metadata endpoint "${host}" is blocked for MCP targets.`,
      'KB_AUTH_FORBIDDEN',
      { permission: 'external MCP target' },
    );
  }

  if (securedMode && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new PluginError(
      'Loopback hostname targets are blocked for MCP servers in secured mode.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'external MCP target' },
    );
  }

  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const [a, b, c, d] = host.split('.').map(part => Number(part));
    const reason = isBlockedIpv4Octets(a!, b!, c!, d!, securedMode);
    if (reason) {
      throw new PluginError(reason, 'KB_AUTH_FORBIDDEN', { permission: 'external MCP target' });
    }
  } else if (ipVersion === 6) {
    const reason = checkIpv6(host, securedMode);
    if (reason) {
      throw new PluginError(reason, 'KB_AUTH_FORBIDDEN', { permission: 'external MCP target' });
    }
  }
}

/**
 * Validates an MCP target both lexically (`assertSafeMcpTarget`) and via DNS
 * resolution, failing closed if hostname lookup fails or resolves to any
 * blocked IP address.
 */
export async function assertSafeMcpTargetResolved(
  config: { transport?: string; command?: string; url?: string },
  opts?: { allowStdio?: boolean; securedMode?: boolean },
): Promise<void> {
  assertSafeMcpTarget(config, opts);
  if (!config.url) {
    return;
  }

  const securedMode = opts?.securedMode ?? (
    !(process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true') &&
    (process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET))
  );
  const parsed = new URL(config.url);
  const rawHost = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const host = rawHost.toLowerCase().replace(/\.+$/, '');

  if (isIP(host) !== 0) {
    return;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(host, { all: true });
  } catch {
    throw new PluginError(
      `Failed to resolve MCP server hostname "${host}".`,
      'KB_AUTH_FORBIDDEN',
      { permission: 'external MCP target' },
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new PluginError(
      `MCP server hostname "${host}" did not resolve to any IP address.`,
      'KB_AUTH_FORBIDDEN',
      { permission: 'external MCP target' },
    );
  }

  for (const record of records) {
    const version = isIP(record.address);
    if (version === 4) {
      const [a, b, c, d] = record.address.split('.').map(part => Number(part));
      const reason = isBlockedIpv4Octets(a!, b!, c!, d!, securedMode);
      if (reason) {
        throw new PluginError(reason, 'KB_AUTH_FORBIDDEN', { permission: 'external MCP target' });
      }
    } else if (version === 6) {
      const reason = checkIpv6(record.address, securedMode);
      if (reason) {
        throw new PluginError(reason, 'KB_AUTH_FORBIDDEN', { permission: 'external MCP target' });
      }
    } else {
      throw new PluginError(
        `MCP server hostname "${host}" resolved to an unrecognized address.`,
        'KB_AUTH_FORBIDDEN',
        { permission: 'external MCP target' },
      );
    }
  }
}
