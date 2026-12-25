import type {
  MarketplaceRegistryCatalog,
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

/** Read public Marketplace Registry data without Registry install credentials. */
export class RegistryCatalogClient implements MarketplaceRegistryCatalog {
  readonly registryUrl: string;

  constructor(registryUrl: string) {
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
      const response = await globalThis.fetch(url, {
        headers: { Accept: 'application/json' },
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

function toSummary(value: unknown, index: number): RegistryCatalogSummary {
  if (!isRecord(value) || typeof value.handle !== 'string' || typeof value.name !== 'string' ||
    typeof value.fullName !== 'string' || typeof value.version !== 'string' || typeof value.primaryKind !== 'string') {
    throw new RegistryCatalogClientError(`Registry catalog package at index ${index} is invalid.`);
  }
  return {
    handle: value.handle,
    name: value.name,
    fullName: value.fullName,
    version: value.version,
    primaryKind: value.primaryKind,
    ...(typeof value.identity === 'string' ? { identity: value.identity } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(typeof value.featured === 'boolean' ? { featured: value.featured } : {}),
    ...(Array.isArray(value.badges) && value.badges.every(item => typeof item === 'string') ? { badges: value.badges } : {}),
    ...(typeof value.trust === 'string' ? { trust: value.trust } : {}),
    ...(typeof value.installs === 'number' && Number.isFinite(value.installs) ? { installs: value.installs } : {}),
  };
}

function toMeta(value: Record<string, unknown>) {
  return {
    name: value.name as string,
    identity: value.identity as string,
    version: value.version as string,
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(typeof value.readme === 'string' ? { readme: value.readme } : {}),
    ...(Array.isArray(value.permissions) && value.permissions.every(item => typeof item === 'string') ? { permissions: value.permissions } : {}),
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
    return {
      version: item.version,
      publishedAt: item.publishedAt,
      integrity: item.integrity,
      primaryKind: typeof item.primaryKind === 'string' ? item.primaryKind : packageKind,
      ...(item.yanked === true ? { yanked: true } : {}),
      ...(meta ? { meta } : {}),
    };
  });
  return {
    handle,
    authorHandle: handle,
    name: value.name,
    primaryKind: value.primaryKind,
    meta: toMeta(value.meta),
    versions,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
