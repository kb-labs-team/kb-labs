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
  'mcp-server': {
    label: 'MCP Server', plural: 'MCP Servers', scope: 'Project / Platform', targetScope: 'project',
    writePermission: 'plugins:write', displayPrefix: /^mcp-/,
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
  registryHandle?: string;
  registryName?: string;
}

/** Derive a stable canonical package identity even when a Registry summary omits `identity`. */
export function resolveRegistrySummaryIdentity(
  entry: Pick<MarketplacePackageSummary, 'identity' | 'name' | 'fullName' | 'handle'>,
): string {
  if (typeof entry.identity === 'string' && entry.identity.trim()) {
    return entry.identity.trim();
  }
  if (entry.name.startsWith('@')) {
    return entry.name;
  }
  if (entry.fullName.startsWith('@')) {
    return entry.fullName;
  }
  return entry.fullName || `${entry.handle}/${entry.name}`;
}

/** Build the canonical clean URL for an MCP server detail page. */
export function mcpDetailPath(serverId: string, returnTo?: string): string {
  const base = `/marketplace/mcp/${encodeURIComponent(serverId.trim())}`;
  return returnTo ? `${base}?returnTo=${encodeURIComponent(returnTo)}` : base;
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

const DISPLAY_ACRONYMS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  cli: 'CLI',
  db: 'DB',
  eventbus: 'Event Bus',
  fs: 'FS',
  http: 'HTTP',
  ipc: 'IPC',
  kv: 'KV',
  llm: 'LLM',
  localfs: 'Local FS',
  mcp: 'MCP',
  oauth: 'OAuth',
  openai: 'OpenAI',
  redis: 'Redis',
  ringbuffer: 'Ringbuffer',
  s3: 'S3',
  sdk: 'SDK',
  sql: 'SQL',
  sqlite: 'SQLite',
  url: 'URL',
};

/** Dev-only packages excluded from the official Discover catalog projection (S-429.3). */
export const EXCLUDED_OFFICIAL_DISCOVER_IDS: ReadonlySet<string> = new Set([
  '@kb-labs/viewer',
]);

/** Build the canonical clean URL for a package detail page (supports scoped @scope/name). */
export function packageDetailPath(identity: string, returnTo?: string): string {
  const cleaned = identity.trim();
  const base = cleaned.startsWith('@') && cleaned.includes('/')
    ? `/marketplace/package/${cleaned}`
    : `/marketplace/package/${encodeURIComponent(cleaned)}`;
  return returnTo ? `${base}?returnTo=${encodeURIComponent(returnTo)}` : base;
}

function safeDecodeSegment(value: string | undefined): string {
  if (!value) { return ''; }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Resolve canonical package identity across canonical and legacy route shapes. */
export function resolvePackageIdentityFromParams(params: {
  scope?: string;
  name?: string;
  packageId?: string;
  pluginId?: string;
}): string {
  if (params.scope && params.name) {
    const scope = safeDecodeSegment(params.scope);
    const name = safeDecodeSegment(params.name);
    if (scope.startsWith('@')) {
      return `${scope}/${name}`;
    }
    return `${scope}/${name}`;
  }
  if (params.packageId) {
    return safeDecodeSegment(params.packageId);
  }
  if (params.pluginId) {
    return safeDecodeSegment(params.pluginId);
  }
  if (params.name) {
    return safeDecodeSegment(params.name);
  }
  return '';
}

const MONOGRAM_TONES = ['tone0', 'tone1', 'tone2', 'tone3', 'tone4'] as const;
export type MonogramTone = typeof MONOGRAM_TONES[number];

/** Deterministic restrained monochrome/graphite tone key for fallback monograms. */
export function getMonogramTone(seed: string): MonogramTone {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return MONOGRAM_TONES[Math.abs(hash) % MONOGRAM_TONES.length]!;
}

const ADAPTER_SLOT_LABELS: Record<string, string> = {
  llm: 'LLM',
  embeddings: 'Embeddings',
  documentDatabase: 'Database',
  kvStore: 'KV Store',
  vectorStore: 'Vector Store',
  eventBus: 'Event Bus',
  logger: 'Logger',
  logPersistence: 'Log Persistence',
  logRingBuffer: 'Log Ring Buffer',
  logs: 'Logs',
  cache: 'Cache',
  storage: 'Storage',
  serviceTransport: 'Service Transport',
  workspace: 'Workspace',
  analytics: 'Analytics',
  authProvider: 'Auth',
  snapshotManager: 'Snapshots',
};

export function packageDisplayName(identity: string, kind: PackageKind): string {
  const name = identity.split('/').pop() ?? identity;
  const stem = name.replace(getKindDescriptor(kind).displayPrefix, '');
  return stem.split(/[-_]+/).filter(Boolean).map(word => {
    const lower = word.toLowerCase();
    const acronym = Object.hasOwn(DISPLAY_ACRONYMS, lower) ? DISPLAY_ACRONYMS[lower] : undefined;
    if (acronym) { return acronym; }
    return word.length <= 2 ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1);
  }).join(' ') || identity;
}

export function getAdapterDisplayName(item: { id: string; displayName?: string }): string {
  return item.displayName?.trim() || packageDisplayName(item.id, 'adapter');
}

export function formatAdapterSlotLabel(slot: string): string {
  return Object.hasOwn(ADAPTER_SLOT_LABELS, slot) ? ADAPTER_SLOT_LABELS[slot]! : slot;
}

export function gatewayCatalogItems(entries: PluginManifestEntry[]): CatalogItem[] {
  return entries
    .filter(entry => !EXCLUDED_OFFICIAL_DISCOVER_IDS.has(entry.pluginId))
    .map(entry => ({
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
      detailPath: packageDetailPath(entry.pluginId),
    }));
}

export function registryCatalogItems(entries: MarketplacePackageSummary[]): CatalogItem[] {
  return entries.flatMap(entry => {
    const kind = getPackageKind(entry.primaryKind);
    if (!kind) return [];
    const identity = resolveRegistrySummaryIdentity(entry);
    const isScopedRawName = entry.name.startsWith('@') && entry.name.includes('/');
    const displayName = entry.name && !isScopedRawName
      ? entry.name
      : packageDisplayName(identity, kind);
    return [{
      kind,
      source: 'registry' as const,
      identity,
      name: displayName,
      publisher: entry.handle,
      tags: entry.badges,
      version: entry.version,
      description: entry.description,
      detailPath: `/marketplace/registry/${encodeURIComponent(entry.handle)}/${encodeURIComponent(entry.name)}`,
      registryHandle: entry.handle,
      registryName: entry.name,
    }];
  });
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v/, '').split('+')[0] ?? '';
  const dashIndex = cleaned.indexOf('-');
  const core = dashIndex >= 0 ? cleaned.slice(0, dashIndex) : cleaned;
  const pre = dashIndex >= 0 ? cleaned.slice(dashIndex + 1) : '';
  const parts = core.split('.');
  if (parts.length !== 3 || parts.some(part => !/^\d+$/.test(part))) return null;
  return {
    major: Number(parts[0]),
    minor: Number(parts[1]),
    patch: Number(parts[2]),
    prerelease: pre ? pre.split('.') : [],
  };
}

/** Returns true when availableVersion is strictly higher than installedVersion (SemVer). */
export function isUpdateAvailable(installedVersion: string | undefined, availableVersion: string | undefined): boolean {
  const installed = parseSemver(installedVersion);
  const available = parseSemver(availableVersion);
  if (!installed || !available) return false;
  if (available.major !== installed.major) return available.major > installed.major;
  if (available.minor !== installed.minor) return available.minor > installed.minor;
  if (available.patch !== installed.patch) return available.patch > installed.patch;
  if (installed.prerelease.length === 0 && available.prerelease.length > 0) return false;
  if (installed.prerelease.length > 0 && available.prerelease.length === 0) return true;
  const len = Math.max(installed.prerelease.length, available.prerelease.length);
  for (let i = 0; i < len; i++) {
    const a = available.prerelease[i];
    const b = installed.prerelease[i];
    if (a === undefined) return false;
    if (b === undefined) return true;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      if (Number(a) !== Number(b)) return Number(a) > Number(b);
    } else if (aNum !== bNum) {
      return !aNum;
    } else if (a !== b) {
      return a > b;
    }
  }
  return false;
}

export function filterCatalogItems(
  items: CatalogItem[], query: string, kind: KindFilter, source: SourceFilter,
): CatalogItem[] {
  const search = query.trim().toLowerCase();
  return items.filter(item =>
    (kind === 'all' || item.kind === kind)
    && (source === 'all' || item.source === source)
    && [item.name, item.identity, item.description ?? '', item.kind, item.publisher ?? '', ...(item.tags ?? [])]
      .some(value => (value ?? '').toLowerCase().includes(search)),
  );
}
