import type { IServiceTransport } from '@kb-labs/core-platform';
import type { PackageListing } from '@kb-labs/marketplace-contracts';

/** Public API used by the KB Labs Marketplace website. */
const PUBLIC_REGISTRY = 'https://api.kblabs.ru/api/v1/registry';

interface CatalogOptions {
  registryUrl?: string;
  /** Base URL of an install source, whose API lives below /api/v1. */
  sourceRegistryUrl?: string;
  transport?: Pick<IServiceTransport, 'listenAddress' | 'call'>;
  netOffset?: number;
  internalSecret?: string;
}

function readListing(value: unknown): PackageListing | null {
  if (typeof value !== 'object' || value === null) { throw new Error('Invalid Marketplace listing'); }
  if (!('primaryKind' in value)) { throw new Error('Marketplace listing omitted its kind'); }
  const kind = value.primaryKind;
  if (kind !== 'plugin' && kind !== 'adapter') { return null; }
  const identity = 'identity' in value && typeof value.identity === 'string' && value.identity ? value.identity : undefined;
  const fullName = 'fullName' in value && typeof value.fullName === 'string' ? value.fullName : undefined;
  const id = identity ?? fullName;
  if (!id || !('version' in value) || typeof value.version !== 'string') { throw new Error('Invalid Marketplace listing'); }
  const permissions = 'permissions' in value ? value.permissions : undefined;
  return {
    id, version: value.version, primaryKind: kind, provides: [kind],
    ...(!identity ? { installable: false as const } : {}),
    ...('description' in value && typeof value.description === 'string' ? { description: value.description } : {}),
    ...(Array.isArray(permissions) && permissions.every(p => typeof p === 'string') ? { permissions } : {}),
  };
}

export class MarketplaceCatalog {
  constructor(private readonly options: CatalogOptions = {}) {}

  async search(query: string): Promise<PackageListing[]> {
    const sourceUrl = this.options.sourceRegistryUrl;
    const url = new URL(sourceUrl ?? this.options.registryUrl ?? PUBLIC_REGISTRY);
    const root = url.pathname.replace(/\/$/, '');
    url.pathname = sourceUrl ? root + '/api/v1/packages' : (root || '/api/v1') + '/packages';
    if (query) { url.searchParams.set('q', query); }
    const signal = AbortSignal.timeout(8000);
    const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const transport = this.options.transport;
    const address = isLocal && !root ? transport?.listenAddress?.('marketplace-registry') : undefined;
    let summaries: unknown;
    if (transport && address && 'port' in address && (Number(url.port) === address.port || Number(url.port) + (this.options.netOffset ?? 0) === address.port) && url.protocol === 'http:') {
      // Only the platform transport receives internal identity material; an external catalog never does.
      const result = await transport.call('marketplace-registry', {
        path: url.pathname + url.search, signal,
        ...(this.options.internalSecret ? { metadata: { 'x-internal-secret': this.options.internalSecret } } : {}),
      });
      if (!result.ok) { throw new Error(`Marketplace registry returned HTTP ${result.statusCode}`); }
      summaries = result.payload;
    } else {
      const result = await fetch(url, { signal, redirect: 'error' });
      if (!result.ok) { throw new Error(`Marketplace registry returned HTTP ${result.status}`); }
      summaries = await result.json();
    }
    if (!Array.isArray(summaries)) { throw new Error('Invalid Marketplace catalog response'); }
    const entries: PackageListing[] = [];
    for (const summary of summaries) {
      const entry = readListing(summary);
      if (entry) { entries.push(entry); }
    }
    return entries;
  }
}
