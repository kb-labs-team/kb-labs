/**
 * @module @kb-labs/gateway-auth/providers/oidc-http
 *
 * Hardened outbound HTTP transport for built-in OIDC (`S-507.5`):
 * - Two-layer SSRF guard:
 *   1. Pre-fetch literal-IP & metadata-hostname validation (`net.isIP`), closing
 *      the Node 24 bypass where `dns.lookup()` is skipped for literal IPs.
 *   2. DNS-pinned `undici.Agent` custom `lookup` validating every resolved IP
 *      against link-local / cloud metadata / unspecified / multicast ranges
 *      while allowing RFC 1918, Docker DNS, loopback, and public IdPs.
 * - Custom Root CA PEM validation (max 64 KiB, parsed via `X509Certificate`).
 * - `redirect: 'error'`, 5s request timeout, and 256 KiB response body cap.
 */

import { X509Certificate } from 'node:crypto';
import dns, { type LookupAddress } from 'node:dns';
import net, { type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { GatewayAuthError } from '../rbac-errors.js';

export const OIDC_HTTP_TIMEOUT_MS = 5_000;
export const OIDC_MAX_RESPONSE_BYTES = 256 * 1024;
export const OIDC_MAX_CA_PEM_BYTES = 64 * 1024;

const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  '169.254.169.254',
]);

const CERT_BLOCK_REGEX = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  if (a === 0) {
    return true; // 0.0.0.0/8 unspecified
  }
  if (a === 169 && b === 254) {
    return true; // 169.254.0.0/16 link-local & cloud metadata
  }
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return true; // Alibaba Cloud metadata
  }
  if (a === 168 && b === 63 && c === 129 && d === 16) {
    return true; // Azure Wireserver / metadata
  }
  if (a === 192 && b === 0 && c === 0 && d === 192) {
    return true; // Oracle Cloud / IANA special metadata
  }
  if (a >= 224) {
    return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  }
  return false;
}

function expandIpv6ToWords(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  const zoneIdx = lower.indexOf('%');
  const clean = zoneIdx >= 0 ? lower.slice(0, zoneIdx) : lower;

  // Handle dotted-quad tail in IPv4-mapped IPv6 like ::ffff:169.254.169.254
  const lastColon = clean.lastIndexOf(':');
  let normalized = clean;
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(clean.slice(lastColon + 1));
    if (!octets) {
      return null;
    }
    const w1 = ((octets[0] << 8) | octets[1]).toString(16);
    const w2 = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${clean.slice(0, lastColon + 1)}${w1}:${w2}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) {
    return null;
  }
  if (halves.length === 2 && missing < 0) {
    return null;
  }
  const words = [...left, ...Array<string>(missing > 0 ? missing : 0).fill('0'), ...right].map((w) =>
    Number.parseInt(w, 16),
  );
  if (words.length !== 8 || words.some((w) => !Number.isInteger(w) || w < 0 || w > 0xffff)) {
    return null;
  }
  return words;
}

/**
 * Returns `true` when `ip` belongs to a blocked link-local, cloud metadata,
 * unspecified, or multicast address range. Allows RFC 1918, ULA (except AWS
 * IMDS `fd00:ec2::254`), loopback, and public addresses.
 */
export function isBlockedOutboundIp(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(trimmed);
  if (version === 4) {
    const octets = parseIpv4Octets(trimmed);
    return octets ? isBlockedIpv4(octets) : true;
  }
  if (version === 6) {
    const words = expandIpv6ToWords(trimmed);
    if (!words) {
      return true;
    }
    const [w0, w1, w2, w3, w4, w5, w6, w7] = words;
    // ::/128 unspecified
    if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && w7 === 0) {
      return true;
    }
    // IPv4-mapped IPv6 ::ffff:0:0/96 and IPv4-compatible ::a.b.c.d (excluding ::1 loopback)
    if (
      w0 === 0 &&
      w1 === 0 &&
      w2 === 0 &&
      w3 === 0 &&
      w4 === 0 &&
      (w5 === 0xffff || (w5 === 0 && (w6 !== 0 || w7! > 1)))
    ) {
      const octets: [number, number, number, number] = [
        (w6! >> 8) & 0xff,
        w6! & 0xff,
        (w7! >> 8) & 0xff,
        w7! & 0xff,
      ];
      return isBlockedIpv4(octets);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
      const octets: [number, number, number, number] = [
        (w6! >> 8) & 0xff,
        w6! & 0xff,
        (w7! >> 8) & 0xff,
        w7! & 0xff,
      ];
      return isBlockedIpv4(octets);
    }
    // 6to4 2002::/16 embedded IPv4
    if (w0 === 0x2002) {
      const octets: [number, number, number, number] = [
        (w1! >> 8) & 0xff,
        w1! & 0xff,
        (w2! >> 8) & 0xff,
        w2! & 0xff,
      ];
      return isBlockedIpv4(octets);
    }
    // fe80::/10 link-local
    if ((w0! & 0xffc0) === 0xfe80) {
      return true;
    }
    // ff00::/8 multicast
    if ((w0! & 0xff00) === 0xff00) {
      return true;
    }
    // AWS IPv6 IMDS fd00:ec2::254
    if (
      w0 === 0xfd00 &&
      w1 === 0x0ec2 &&
      w2 === 0 &&
      w3 === 0 &&
      w4 === 0 &&
      w5 === 0 &&
      w6 === 0 &&
      w7 === 0x0254
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export function isBlockedOutboundHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return BLOCKED_HOSTNAMES.has(normalized);
}

/**
 * Layer 1 SSRF validation: rejects disallowed schemes, embedded credentials,
 * blocked metadata hostnames, and blocked literal IPv4/IPv6/IPv4-mapped IPs.
 */
export function assertSafeOutboundUrl(
  rawUrl: string,
  options: { allowHttp?: boolean; field?: string } = {},
): URL {
  const field = options.field ?? 'url';
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid outbound OIDC URL for "${field}".`,
      { details: { field } },
    );
  }
  if (parsed.username || parsed.password) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Outbound OIDC URL for "${field}" must not embed credentials.`,
      { details: { field } },
    );
  }
  const protocolOk =
    parsed.protocol === 'https:' || (options.allowHttp === true && parsed.protocol === 'http:');
  if (!protocolOk) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Outbound OIDC URL for "${field}" must use ${options.allowHttp ? 'https or http' : 'https'}.`,
      { details: { field } },
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedOutboundHostname(host)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Outbound OIDC host "${host}" is blocked by SSRF policy.`,
      { details: { field } },
    );
  }
  if (net.isIP(host) !== 0 && isBlockedOutboundIp(host)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Outbound OIDC IP address "${host}" is blocked by SSRF policy.`,
      { details: { field } },
    );
  }
  return parsed;
}

/**
 * Validate inline X.509 Root CA PEM bundle (<= 64 KiB, all certificate blocks parseable).
 */
export function validateCaCertPem(pem: string): string {
  const trimmed = pem.trim();
  if (!trimmed) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'caCertPem must be a non-empty X.509 PEM certificate bundle.',
      { details: { field: 'caCertPem' } },
    );
  }
  if (Buffer.byteLength(trimmed, 'utf8') > OIDC_MAX_CA_PEM_BYTES) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `caCertPem exceeds maximum allowed size (${OIDC_MAX_CA_PEM_BYTES} bytes).`,
      { details: { field: 'caCertPem' } },
    );
  }
  const blocks = trimmed.match(CERT_BLOCK_REGEX);
  if (!blocks || blocks.length === 0) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'caCertPem must contain at least one PEM CERTIFICATE block.',
      { details: { field: 'caCertPem' } },
    );
  }
  for (const block of blocks) {
    try {
      // Throws if certificate DER/PEM structure is malformed.
      new X509Certificate(block);
    } catch {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'caCertPem contains an invalid X.509 certificate.',
        { details: { field: 'caCertPem' } },
      );
    }
  }
  return trimmed;
}

function createSafeDnsLookup(): LookupFunction {
  return (hostname, opts, callback) => {
    const cleanHost = hostname.replace(/^\[|\]$/g, '');
    const familyOpt = typeof opts === 'number' ? opts : opts?.family;
    const hintsOpt = typeof opts === 'object' && opts ? opts.hints : undefined;
    const wantsAll = typeof opts === 'object' && opts !== null && opts.all === true;

    const fail = (err: NodeJS.ErrnoException): void => {
      if (wantsAll) {
        callback(err, []);
      } else {
        callback(err, '', 4);
      }
    };

    if (isBlockedOutboundHostname(cleanHost)) {
      fail(
        new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Outbound OIDC host "${cleanHost}" is blocked by SSRF policy.`,
        ),
      );
      return;
    }
    if (net.isIP(cleanHost) !== 0) {
      if (isBlockedOutboundIp(cleanHost)) {
        fail(
          new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            `Outbound OIDC IP address "${cleanHost}" is blocked by SSRF policy.`,
          ),
        );
        return;
      }
      const family = net.isIP(cleanHost);
      if (wantsAll) {
        callback(null, [{ address: cleanHost, family }]);
      } else {
        callback(null, cleanHost, family);
      }
      return;
    }

    dns.lookup(cleanHost, { family: familyOpt, hints: hintsOpt, all: true }, (err, results) => {
      if (err) {
        fail(err);
        return;
      }
      const list: LookupAddress[] = Array.isArray(results) ? results : [];
      if (list.length === 0) {
        fail(new Error(`DNS lookup returned no addresses for "${cleanHost}"`));
        return;
      }
      for (const entry of list) {
        if (isBlockedOutboundIp(entry.address)) {
          fail(
            new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Outbound OIDC host "${cleanHost}" resolved to blocked address "${entry.address}".`,
            ),
          );
          return;
        }
      }
      if (wantsAll) {
        callback(null, list);
      } else {
        const first = list[0]!;
        callback(null, first.address, first.family);
      }
    });
  };
}

/**
 * Read a JSON HTTP response enforcing a strict byte limit (`256 KiB`).
 */
export async function readBoundedJson(
  response: Response,
  maxBytes: number = OIDC_MAX_RESPONSE_BYTES,
): Promise<unknown> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`OIDC response exceeded maximum allowed size (${maxBytes} bytes)`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`OIDC response exceeded maximum allowed size (${maxBytes} bytes)`);
    }
    return JSON.parse(text);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`OIDC response exceeded maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return JSON.parse(merged.toString('utf8'));
}

export interface HardenedOidcFetchOptions {
  readonly caCertPem?: string;
  readonly allowInsecureInternalHttp?: boolean;
  readonly baseFetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

export interface HardenedOidcFetchHandle {
  readonly fetch: typeof globalThis.fetch;
  close(): Promise<void>;
}

function resolveRequestUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

/**
 * Construct a hardened OIDC outbound fetch transport backed by a DNS-pinned
 * `undici.Agent` (or wrapping an injected `baseFetch` in unit tests).
 */
export function createHardenedOidcFetch(
  options: HardenedOidcFetchOptions = {},
): HardenedOidcFetchHandle {
  const timeoutMs = options.timeoutMs ?? OIDC_HTTP_TIMEOUT_MS;
  const allowHttp = options.allowInsecureInternalHttp === true;
  const validatedCa = options.caCertPem ? validateCaCertPem(options.caCertPem) : undefined;

  if (options.baseFetch) {
    const baseFetch = options.baseFetch;
    const wrapped: typeof globalThis.fetch = async (input, init) => {
      assertSafeOutboundUrl(resolveRequestUrl(input), { allowHttp });
      const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
      return baseFetch(input, {
        ...init,
        redirect: 'error',
        signal,
      });
    };
    return {
      fetch: wrapped,
      async close() {
        // Nothing to close for injected fetch.
      },
    };
  }

  const agent = new Agent({
    connect: {
      lookup: createSafeDnsLookup(),
      ...(validatedCa ? { ca: validatedCa } : {}),
    },
  });

  const wrapped: typeof globalThis.fetch = async (input, init) => {
    const urlStr = resolveRequestUrl(input);
    assertSafeOutboundUrl(urlStr, { allowHttp });
    const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
    const headersInit: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headersInit[key] = value;
      });
    }
    const response = await undiciFetch(urlStr, {
      method: init?.method ?? 'GET',
      headers: headersInit,
      body: init?.body as string | Uint8Array | undefined,
      redirect: 'error',
      signal,
      dispatcher: agent,
    });
    return response as unknown as Response;
  };

  return {
    fetch: wrapped,
    async close() {
      await agent.close();
    },
  };
}
