import type { MarketplacePackageSummary, PluginManifestEntry } from '@kb-labs/studio-data-client';
import { permissionLabels } from './marketplace-permissions';

const KIND_DESCRIPTORS = {
  plugin: {
    label: 'Plugin', plural: 'Plugins', scope: 'Project', targetScope: 'project',
    writePermission: 'plugins:write', displayPrefix: /^plugin-/,
  },
  adapter: {
    label: 'Adapter', plural: 'Adapters', scope: 'Platform', targetScope: 'platform',
    writePermission: 'platform-settings:write', displayPrefix: /^adapters?-/,
  },
} as const;

export type PackageKind = keyof typeof KIND_DESCRIPTORS;
export type CatalogSource = 'gateway' | 'registry';
export type KindFilter = 'all' | PackageKind;
export type SourceFilter = 'all' | CatalogSource;

export interface CatalogItem {
  kind: PackageKind;
  source: CatalogSource;
  identity: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  publisher?: string;
  tags?: string[];
  permissions?: string[];
  detailPath: string;
}

export function getPackageKind(value: unknown): PackageKind | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(KIND_DESCRIPTORS, value)
    ? value as PackageKind : null;
}

export function getKindDescriptor(kind: PackageKind) {
  return KIND_DESCRIPTORS[kind];
}

export function parseKindFilter(value: string | null): KindFilter {
  return getPackageKind(value) ?? 'all';
}

export function getKindFilterOptions() {
  const kinds = Object.keys(KIND_DESCRIPTORS) as PackageKind[];
  return [{ label: 'All', value: 'all' }, ...kinds.map(kind => ({
    label: getKindDescriptor(kind).plural, value: kind,
  }))];
}

/** The endpoint supplies its kind when inventory entries omit it. */
export function getInventoryKind(value: unknown, endpointKind: PackageKind): PackageKind | null {
  return value == null ? endpointKind : getPackageKind(value);
}

export function packageDisplayName(identity: string, kind: PackageKind): string {
  const name = identity.split('/').pop() ?? identity;
  const stem = name.replace(getKindDescriptor(kind).displayPrefix, '');
  return stem.split(/[-_]+/).filter(Boolean).map(word =>
    word.length <= 2 ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1),
  ).join(' ') || identity;
}

export function gatewayCatalogItems(entries: PluginManifestEntry[]): CatalogItem[] {
  return entries.map(entry => ({
    kind: 'plugin',
    source: 'gateway',
    identity: entry.pluginId,
    name: entry.manifest.display?.name || packageDisplayName(entry.pluginId, 'plugin'),
    version: entry.manifest.version,
    description: entry.manifest.display?.description,
    ...(entry.manifest.display?.icon ? { icon: entry.manifest.display.icon } : {}),
    ...(entry.manifest.display?.author ? { publisher: entry.manifest.display.author } : {}),
    ...(entry.manifest.display?.tags ? { tags: entry.manifest.display.tags } : {}),
    permissions: permissionLabels(entry.manifest.permissions),
    detailPath: `/marketplace/${encodeURIComponent(entry.pluginId)}`,
  }));
}

export function registryCatalogItems(entries: MarketplacePackageSummary[]): CatalogItem[] {
  return entries.flatMap(entry => {
    const kind = getPackageKind(entry.primaryKind);
    if (!kind) return [];
    return [{
      kind,
      source: 'registry' as const,
      identity: entry.identity,
      name: entry.name || packageDisplayName(entry.identity, kind),
      publisher: entry.handle,
      tags: entry.badges,
      version: entry.version,
      description: entry.description,
      detailPath: `/marketplace/registry/${encodeURIComponent(entry.handle)}/${encodeURIComponent(entry.name)}`,
    }];
  });
}

export function filterCatalogItems(
  items: CatalogItem[], query: string, kind: KindFilter, source: SourceFilter,
): CatalogItem[] {
  const search = query.trim().toLowerCase();
  return items.filter(item =>
    (kind === 'all' || item.kind === kind)
    && (source === 'all' || item.source === source)
    && [item.name, item.identity, item.description ?? '', item.kind, item.publisher ?? '', ...(item.tags ?? [])].some(value => value.toLowerCase().includes(search)),
  );
}
