import type {
  MarketplaceRegistryCatalog,
  RegistryCatalogCompatibility,
  RegistryCatalogPackage,
  RegistryCatalogSummary,
} from '@kb-labs/marketplace-contracts';
import { registryEndpointUrl } from './registry-url.js';

export class RegistryCatalogClientError extends Error {
  readonly code = 'TRANSPORT_FAILED';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RegistryCatalogClientError';
  }
}

export interface RegistryCatalogClientOptions {
  authToken?: string;
}

/** Read public Marketplace Registry data without Registry install credentials by default. */
export class RegistryCatalogClient implements MarketplaceRegistryCatalog {
  readonly registryUrl: string;
  private readonly authToken?: string;

  constructor(registryUrl: string, options?: RegistryCatalogClientOptions) {
    let base: URL;
    try {
      base = new URL(registryUrl);
    } catch (error) {
      throw new RegistryCatalogClientError('Marketplace Registry catalog URL is invalid.', { cause: error });
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new RegistryCatalogClientError('Marketplace Registry catalog URL must use HTTP or HTTPS.');
    }
    if (base.username || base.password) {
      throw new RegistryCatalogClientError('Marketplace Registry catalog URL must not embed credentials.');
    }
    base.search = '';
    base.hash = '';
    this.registryUrl = base.toString().replace(/\/$/, '');
    this.authToken = options?.authToken?.trim() || undefined;
    if (this.authToken && base.protocol !== 'https:') {
      throw new RegistryCatalogClientError('Marketplace Registry catalog authToken requires HTTPS.');
    }
  }

  async listPackages(query?: string): Promise<RegistryCatalogSummary[]> {
    const url = this.endpoint('packages');
    if (query?.trim()) { url.searchParams.set('q', query.trim()); }
    const response = await this.request(url);
    if (!response.ok) { throw new RegistryCatalogClientError(`Registry catalog request failed with HTTP ${response.status}.`); }
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) { throw new RegistryCatalogClientError('Registry catalog returned an invalid package list.'); }
    return payload.map((item, index) => toSummary(item, index));
  }

  async getPackage(handle: string, name: string): Promise<RegistryCatalogPackage | null> {
    const url = this.endpoint(`packages/${encodeURIComponent(handle)}/${encodeURIComponent(name)}`);
    const response = await this.request(url);
    if (response.status === 403 || response.status === 404) { return null; }
    if (!response.ok) { throw new RegistryCatalogClientError(`Registry package detail request failed with HTTP ${response.status}.`); }
    const payload: unknown = await response.json();
    return toPackage(payload);
  }

  private endpoint(endpoint: string): URL {
    return new URL(registryEndpointUrl(this.registryUrl, endpoint));
  }

  private async request(url: URL): Promise<Response> {
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (this.authToken) {
        headers.Authorization = `Bearer ${this.authToken}`;
      }
      const response = await globalThis.fetch(url, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new RegistryCatalogClientError('Marketplace Registry catalog redirects are not followed.');
      }
      return response;
    } catch (error) {
      if (error instanceof RegistryCatalogClientError) { throw error; }
      throw new RegistryCatalogClientError('Marketplace Registry catalog request failed.', { cause: error });
    }
  }
}

/**
 * Aggregates multiple ordered Registry catalog clients (`#1`, `#2`, ...).
 * Higher-priority registries win on duplicate package identities, and a
 * single unreachable registry does not hide results from healthy ones.
 */
export class CompositeRegistryCatalog implements MarketplaceRegistryCatalog {
  readonly registryUrl: string;
  readonly registryUrls: readonly string[];
  private readonly clients: readonly RegistryCatalogClient[];

  constructor(clients: readonly RegistryCatalogClient[]) {
    if (clients.length === 0) {
      throw new RegistryCatalogClientError('CompositeRegistryCatalog requires at least one client.');
    }
    this.clients = clients;
    this.registryUrl = clients[0]!.registryUrl;
    this.registryUrls = clients.map(client => client.registryUrl);
  }

  async listPackages(query?: string): Promise<RegistryCatalogSummary[]> {
    const settled = await Promise.allSettled(this.clients.map(client => client.listPackages(query)));
    const seen = new Set<string>();
    const merged: RegistryCatalogSummary[] = [];
    let succeeded = 0;
    let firstError: unknown;

    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        succeeded += 1;
        for (const pkg of outcome.value) {
          const key = pkg.identity ?? pkg.fullName;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(pkg);
          }
        }
      } else if (firstError === undefined) {
        firstError = outcome.reason;
      }
    }

    if (succeeded === 0 && firstError !== undefined) {
      throw firstError;
    }
    return merged;
  }

  async getPackage(handle: string, name: string): Promise<RegistryCatalogPackage | null> {
    for (const client of this.clients) {
      // Only fall through on explicit 404/403 (null). Do not fall back to a
      // lower-priority registry when a higher-priority registry fails with a
      // transport error, so review provenance stays aligned with install order.
      const pkg = await client.getPackage(handle, name);
      if (pkg !== null) {
        return pkg;
      }
    }
    return null;
  }
}

function toCompatibility(value: unknown): RegistryCatalogCompatibility | undefined {
  if (!isRecord(value)) { return undefined; }
  const nonEmptyString = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  let platformRange = nonEmptyString(value.platformRange) ?? nonEmptyString(value.platform);
  if (!platformRange) {
    const min = nonEmptyString(value.minPlatformVersion);
    const max = nonEmptyString(value.maxPlatformVersion);
    if (min && max) {
      platformRange = `>=${min} <=${max}`;
    } else if (min) {
      platformRange = `>=${min}`;
    } else if (max) {
      platformRange = `<=${max}`;
    }
  }
  const sdkRange = nonEmptyString(value.sdkRange);
  const compatible = typeof value.compatible === 'boolean' ? value.compatible : undefined;
  const reason = nonEmptyString(value.reason);

  const result: RegistryCatalogCompatibility = {
    ...(platformRange ? { platformRange } : {}),
    ...(sdkRange ? { sdkRange } : {}),
    ...(compatible !== undefined ? { compatible } : {}),
    ...(reason ? { reason } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseChannels(value: unknown): Record<string, { version: string; updatedAt: string; revision?: number }> | undefined {
  if (!isRecord(value)) { return undefined; }
  const out: Record<string, { version: string; updatedAt: string; revision?: number }> = {};
  for (const [channel, pointer] of Object.entries(value)) {
    if (isRecord(pointer) && typeof pointer.version === 'string' && typeof pointer.updatedAt === 'string') {
      out[channel] = {
        version: pointer.version,
        updatedAt: pointer.updatedAt,
        ...(typeof pointer.revision === 'number' && Number.isFinite(pointer.revision) ? { revision: pointer.revision } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function compareNumericCore(a: string, b: string): number {
  if (a.length !== b.length) { return b.length - a.length; }
  return a === b ? 0 : (b > a ? 1 : -1);
}

function compareSemverDesc(a: { version: string; publishedAt: string }, b: { version: string; publishedAt: string }): number {
  const parse = (raw: string) => {
    const cleaned = raw.trim().replace(/^v/, '').split('+')[0] ?? '';
    const dash = cleaned.indexOf('-');
    const core = (dash >= 0 ? cleaned.slice(0, dash) : cleaned).split('.');
    if (core.length !== 3 || core.some(part => !/^\d+$/.test(part))) { return null; }
    return {
      core: core.map(part => part.replace(/^0+(?=\d)/, '')),
      pre: dash >= 0 ? cleaned.slice(dash + 1).split('.') : [],
    };
  };
  const pa = parse(a.version);
  const pb = parse(b.version);
  if (pa && pb) {
    for (let i = 0; i < 3; i += 1) {
      const cmp = compareNumericCore(pa.core[i]!, pb.core[i]!);
      if (cmp !== 0) { return cmp; }
    }
    if (pa.pre.length === 0 && pb.pre.length > 0) { return -1; }
    if (pa.pre.length > 0 && pb.pre.length === 0) { return 1; }
    const len = Math.max(pa.pre.length, pb.pre.length);
    for (let i = 0; i < len; i += 1) {
      const x = pa.pre[i];
      const y = pb.pre[i];
      if (x === undefined) { return 1; }
      if (y === undefined) { return -1; }
      const xNum = /^\d+$/.test(x);
      const yNum = /^\d+$/.test(y);
      if (xNum && yNum) {
        const cmp = compareNumericCore(x.replace(/^0+(?=\d)/, ''), y.replace(/^0+(?=\d)/, ''));
        if (cmp !== 0) { return cmp; }
      } else if (xNum !== yNum) {
        return xNum ? 1 : -1;
      } else if (x !== y) {
        // Strict SemVer ASCII code-unit ordering (not locale-dependent).
        return y > x ? 1 : -1;
      }
    }
  } else if (pa !== pb) {
    return pa ? -1 : 1;
  }
  return b.publishedAt === a.publishedAt ? 0 : (b.publishedAt > a.publishedAt ? 1 : -1);
}

function toSummary(value: unknown, index: number): RegistryCatalogSummary {
  if (!isRecord(value) || typeof value.handle !== 'string' || typeof value.name !== 'string' ||
    typeof value.fullName !== 'string' || typeof value.version !== 'string' || typeof value.primaryKind !== 'string') {
    throw new RegistryCatalogClientError(`Registry catalog package at index ${index} is invalid.`);
  }
  const resolvedIdentity = typeof value.identity === 'string' && value.identity.trim()
    ? value.identity.trim()
    : value.name.startsWith('@')
      ? value.name
      : value.fullName.startsWith('@')
        ? value.fullName
        : value.fullName || `${value.handle}/${value.name}`;
  const compatibility = toCompatibility(value.compatibility);
  const channels = parseChannels(value.channels);
  return {
    handle: value.handle,
    name: value.name,
    fullName: value.fullName,
    identity: resolvedIdentity,
    version: value.version,
    primaryKind: value.primaryKind,
    ...(typeof value.stableVersion === 'string' ? { stableVersion: value.stableVersion } : {}),
    ...(channels ? { channels } : {}),
    ...(typeof value.deprecated === 'boolean' ? { deprecated: value.deprecated } : {}),
    ...(typeof value.deprecateMessage === 'string' ? { deprecateMessage: value.deprecateMessage } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(Array.isArray(value.keywords) && value.keywords.every(item => typeof item === 'string') ? { keywords: value.keywords } : {}),
    ...(typeof value.featured === 'boolean' ? { featured: value.featured } : {}),
    ...(Array.isArray(value.badges) && value.badges.every(item => typeof item === 'string') ? { badges: value.badges } : {}),
    ...(typeof value.trust === 'string' ? { trust: value.trust } : {}),
    ...(typeof value.installs === 'number' && Number.isFinite(value.installs) ? { installs: value.installs } : {}),
    ...(compatibility ? { compatibility } : {}),
    ...(typeof value.publishedAt === 'string' ? { publishedAt: value.publishedAt } : {}),
  };
}

function toMeta(value: Record<string, unknown>) {
  const compatibility = toCompatibility(value.compatibility);
  return {
    name: value.name as string,
    identity: value.identity as string,
    version: value.version as string,
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(typeof value.readme === 'string' ? { readme: value.readme } : {}),
    ...(Array.isArray(value.permissions) && value.permissions.every(item => typeof item === 'string') ? { permissions: value.permissions } : {}),
    ...(compatibility ? { compatibility } : {}),
  };
}

function toPackage(value: unknown): RegistryCatalogPackage {
  const handle = isRecord(value)
    ? (typeof value.authorHandle === 'string' ? value.authorHandle : (typeof value.handle === 'string' ? value.handle : null))
    : null;
  if (!isRecord(value) || !handle || typeof value.name !== 'string' ||
    typeof value.primaryKind !== 'string' || !isRecord(value.meta) ||
    typeof value.meta.name !== 'string' || typeof value.meta.identity !== 'string' ||
    typeof value.meta.version !== 'string' || !Array.isArray(value.versions)) {
    throw new RegistryCatalogClientError('Registry package detail is invalid.');
  }
  const packageKind = value.primaryKind;
  const versions = value.versions.map((item, index) => {
    if (!isRecord(item) || typeof item.version !== 'string' || typeof item.publishedAt !== 'string' ||
      typeof item.integrity !== 'string') {
      throw new RegistryCatalogClientError(`Registry package version at index ${index} is invalid.`);
    }
    const meta = isRecord(item.meta) && typeof item.meta.name === 'string' &&
      typeof item.meta.identity === 'string' && typeof item.meta.version === 'string'
      ? toMeta(item.meta)
      : undefined;
    const signatureStatus: 'verified' | 'unsigned' | 'invalid' | undefined =
      item.signatureStatus === 'verified' || item.signatureStatus === 'unsigned' || item.signatureStatus === 'invalid'
        ? item.signatureStatus
        : undefined;
    return {
      version: item.version,
      publishedAt: item.publishedAt,
      integrity: item.integrity,
      primaryKind: typeof item.primaryKind === 'string' ? item.primaryKind : packageKind,
      ...(typeof item.channel === 'string' ? { channel: item.channel } : {}),
      ...(typeof item.visibility === 'string' ? { visibility: item.visibility } : {}),
      ...(item.yanked === true ? { yanked: true } : {}),
      ...(typeof item.yankReason === 'string' ? { yankReason: item.yankReason } : {}),
      ...(item.deprecated === true ? { deprecated: true } : {}),
      ...(typeof item.deprecateMessage === 'string' ? { deprecateMessage: item.deprecateMessage } : {}),
      ...(typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) ? { sizeBytes: item.sizeBytes } : {}),
      ...(typeof item.releaseNotes === 'string' ? { releaseNotes: item.releaseNotes } : {}),
      ...(signatureStatus ? { signatureStatus } : {}),
      ...(meta ? { meta } : {}),
    };
  });
  const sortedVersions = [...versions].sort(compareSemverDesc);
  const channels = parseChannels(value.channels);
  return {
    handle,
    authorHandle: handle,
    name: value.name,
    primaryKind: value.primaryKind,
    ...(typeof value.stableVersion === 'string' ? { stableVersion: value.stableVersion } : {}),
    ...(channels ? { channels } : {}),
    ...(typeof value.deprecated === 'boolean' ? { deprecated: value.deprecated } : {}),
    ...(typeof value.deprecateMessage === 'string' ? { deprecateMessage: value.deprecateMessage } : {}),
    ...(typeof value.trust === 'string' ? { trust: value.trust } : {}),
    meta: toMeta(value.meta),
    versions: sortedVersions,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
