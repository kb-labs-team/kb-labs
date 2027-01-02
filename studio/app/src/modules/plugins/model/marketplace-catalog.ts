import type { MarketplaceInstalledPackage, MarketplacePackageCompatibility, MarketplacePackageSummary, PluginManifestEntry } from '@kb-labs/studio-data-client';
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

export type PackageSurface = 'Studio' | 'CLI' | 'REST' | 'Workflows';

export interface PlatformCompatibilityIssue {
  requiredRange?: string;
  currentVersion?: string;
  reason?: string;
}

export interface CatalogItem {
  kind: PackageKind;
  source: CatalogSource;
  identity: string;
  name: string;
  version: string;
  /** Strictly distinct stable channel pointer version (never inferred from max SemVer). */
  stableVersion?: string;
  channels?: Record<string, { version: string; updatedAt: string; revision?: number }>;
  deprecated?: boolean;
  deprecateMessage?: string;
  trust?: string;
  description?: string;
  icon?: string;
  publisher?: string;
  tags?: string[];
  permissions?: string[];
  surfaces?: PackageSurface[];
  compatibility?: MarketplacePackageCompatibility;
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

function extractManifestSurfaces(manifest: PluginManifestEntry['manifest']): PackageSurface[] {
  const surfaces: PackageSurface[] = [];
  if (manifest.studio?.pages?.length) surfaces.push('Studio');
  if (manifest.cli?.commands?.length) surfaces.push('CLI');
  if (manifest.rest?.routes?.length) surfaces.push('REST');
  if (manifest.workflows?.handlers?.length) surfaces.push('Workflows');
  return surfaces;
}

export function gatewayCatalogItems(entries: PluginManifestEntry[]): CatalogItem[] {
  return entries
    .filter(entry => !EXCLUDED_OFFICIAL_DISCOVER_IDS.has(entry.pluginId))
    .map(entry => {
      const surfaces = extractManifestSurfaces(entry.manifest);
      const compatibility = entry.manifest.compatibility;
      return {
        kind: 'plugin',
        source: 'gateway',
        identity: entry.pluginId,
        name: entry.manifest.display?.name || packageDisplayName(entry.pluginId, 'plugin'),
        version: entry.manifest.version,
        description: entry.manifest.display?.description,
        ...(entry.manifest.display?.icon ? { icon: entry.manifest.display.icon } : {}),
        ...(entry.manifest.display?.author ? { publisher: entry.manifest.display.author } : {}),
        ...(entry.manifest.display?.tags ? { tags: entry.manifest.display.tags } : {}),
        ...(surfaces.length > 0 ? { surfaces } : {}),
        ...(compatibility ? { compatibility } : {}),
        permissions: permissionLabels(entry.manifest.permissions),
        detailPath: packageDetailPath(entry.pluginId),
      };
    });
}

export function installedPluginCatalogItems(
  entries: Iterable<MarketplaceInstalledPackage>,
  existingIds: ReadonlySet<string>,
): CatalogItem[] {
  const items: CatalogItem[] = [];
  for (const entry of entries) {
    if (existingIds.has(entry.id) || EXCLUDED_OFFICIAL_DISCOVER_IDS.has(entry.id)) {
      continue;
    }
    const kind = getPackageKind(entry.primaryKind) ?? 'plugin';
    items.push({
      kind,
      source: 'gateway',
      identity: entry.id,
      name: entry.displayName?.trim() || packageDisplayName(entry.id, kind),
      version: entry.version,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.author ? { publisher: entry.author } : {}),
      ...(entry.trust ? { trust: entry.trust } : {}),
      permissions: permissionLabels(entry.permissions),
      detailPath: packageDetailPath(entry.id),
    });
  }
  return items;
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
    // Never infer stableVersion from summary version when omitted: backend omits empty filtered channel maps.
    const stableVersion = entry.stableVersion ?? entry.channels?.stable?.version;
    return [{
      kind,
      source: 'registry' as const,
      identity,
      name: displayName,
      publisher: entry.handle,
      tags: entry.keywords?.length ? entry.keywords : entry.badges,
      version: entry.version,
      ...(stableVersion ? { stableVersion } : {}),
      ...(entry.channels ? { channels: entry.channels } : {}),
      ...(entry.deprecated !== undefined ? { deprecated: entry.deprecated } : {}),
      ...(entry.deprecateMessage !== undefined ? { deprecateMessage: entry.deprecateMessage } : {}),
      ...(entry.trust !== undefined ? { trust: entry.trust } : {}),
      description: entry.description,
      ...(entry.compatibility ? { compatibility: entry.compatibility } : {}),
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

/** Compare two parsed SemVer values (-1 if a < b, 0 if equal, 1 if a > b). */
function compareParsedSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const pa = a.prerelease[i];
    const pb = b.prerelease[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    if (aNum && bNum) {
      if (Number(pa) !== Number(pb)) return Number(pa) > Number(pb) ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (pa !== pb) {
      return pa > pb ? 1 : -1;
    }
  }
  return 0;
}

/** Compare two SemVer strings; returns >0 if a > b, <0 if a < b, 0 if equal, null if invalid. */
export function compareSemver(aRaw: string | undefined, bRaw: string | undefined): number | null {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return null;
  return compareParsedSemver(a, b);
}

interface PartialSemver {
  major: number;
  minor?: number;
  patch?: number;
  prerelease: string[];
}

function parsePartialSemver(raw: string): PartialSemver | null {
  const cleaned = raw.trim().replace(/^v/, '').split('+')[0] ?? '';
  if (!cleaned) return null;
  const dashIndex = cleaned.indexOf('-');
  const core = dashIndex >= 0 ? cleaned.slice(0, dashIndex) : cleaned;
  const pre = dashIndex >= 0 ? cleaned.slice(dashIndex + 1) : '';
  const parts = core.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const isWildcard = (s: string) => s === '*' || s.toLowerCase() === 'x';
  const [rawMaj, rawMin, rawPat] = parts;
  if (!rawMaj || isWildcard(rawMaj) || !/^\d+$/.test(rawMaj)) return null;
  const parsed: PartialSemver = {
    major: Number(rawMaj),
    prerelease: pre ? pre.split('.') : [],
  };
  if (rawMin !== undefined && !isWildcard(rawMin)) {
    if (!/^\d+$/.test(rawMin)) return null;
    parsed.minor = Number(rawMin);
  }
  if (rawPat !== undefined && !isWildcard(rawPat)) {
    if (parsed.minor === undefined || !/^\d+$/.test(rawPat)) return null;
    parsed.patch = Number(rawPat);
  }
  return parsed;
}

function toFullSemver(partial: PartialSemver): ParsedSemver {
  return {
    major: partial.major,
    minor: partial.minor ?? 0,
    patch: partial.patch ?? 0,
    prerelease: partial.prerelease,
  };
}

function matchComparator(version: ParsedSemver, token: string): boolean | null {
  const trimmed = token.trim();
  if (!trimmed) return true;
  if (trimmed === '*' || trimmed.toLowerCase() === 'x') return true;

  if (trimmed.startsWith('^')) {
    const base = parsePartialSemver(trimmed.slice(1));
    if (!base) return null;
    const min = toFullSemver(base);
    let max: ParsedSemver;
    if (base.major > 0) {
      max = { major: base.major + 1, minor: 0, patch: 0, prerelease: [] };
    } else if (base.minor !== undefined && base.minor > 0) {
      max = { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] };
    } else if (base.minor === undefined) {
      max = { major: 1, minor: 0, patch: 0, prerelease: [] };
    } else if (base.patch !== undefined) {
      max = { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] };
    } else {
      max = { major: 0, minor: 1, patch: 0, prerelease: [] };
    }
    return compareParsedSemver(version, min) >= 0 && compareParsedSemver(version, max) < 0;
  }

  if (trimmed.startsWith('~')) {
    const base = parsePartialSemver(trimmed.slice(1));
    if (!base) return null;
    const min = toFullSemver(base);
    const max: ParsedSemver = base.minor === undefined
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] };
    return compareParsedSemver(version, min) >= 0 && compareParsedSemver(version, max) < 0;
  }

  const opMatch = /^(>=|<=|>|<|=)(.+)$/.exec(trimmed);
  if (opMatch) {
    const op = opMatch[1]!;
    const rawTarget = opMatch[2]!.trim();
    if (rawTarget === '*' || rawTarget.toLowerCase() === 'x') {
      return op === '=' || op === '>=' || op === '<=';
    }
    const base = parsePartialSemver(rawTarget);
    if (!base) return null;
    const target = toFullSemver(base);
    if (op === '>=') return compareParsedSemver(version, target) >= 0;
    if (op === '<=') {
      if (base.minor === undefined) {
        return compareParsedSemver(version, { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }) < 0;
      }
      if (base.patch === undefined) {
        return compareParsedSemver(version, { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }) < 0;
      }
      return compareParsedSemver(version, target) <= 0;
    }
    if (op === '>') {
      if (base.minor === undefined) {
        return compareParsedSemver(version, { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }) >= 0;
      }
      if (base.patch === undefined) {
        return compareParsedSemver(version, { major: base.major, minor: base.minor + 1, patch: 0, prerelease: [] }) >= 0;
      }
      return compareParsedSemver(version, target) > 0;
    }
    if (op === '<') return compareParsedSemver(version, target) < 0;
    if (base.minor === undefined) return version.major === base.major;
    if (base.patch === undefined) return version.major === base.major && version.minor === base.minor;
    return compareParsedSemver(version, target) === 0;
  }

  // Bare wildcard prefix like `2.*` or `2.1.x` or partial `2.1` or exact `2.1.0`
  const bare = parsePartialSemver(trimmed);
  if (!bare) return null;
  if (bare.minor === undefined) return version.major === bare.major;
  if (bare.patch === undefined) return version.major === bare.major && version.minor === bare.minor;
  return compareParsedSemver(version, toFullSemver(bare)) === 0;
}

/**
 * Evaluates a SemVer version against a range string (`||`, space-AND, `^`, `~`, `>=`, `<=`, `>`, `<`, `=`, `*`/`x`, partial versions).
 * Returns `null` if either input cannot be parsed cleanly (fail-silent so UI never raises false alarms).
 */
export function satisfiesSemverRange(version: string, range: string): boolean | null {
  const parsedVersion = parseSemver(version);
  const trimmedRange = range.trim();
  if (!parsedVersion || !trimmedRange) return null;

  const unionGroups = trimmedRange.split('||').map(group => group.trim()).filter(Boolean);
  if (unionGroups.length === 0) return null;

  for (const group of unionGroups) {
    // Normalize spaces after operators like `>= 2.0.0` so tokens stay atomic.
    const normalized = group.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    let groupMatched = true;
    for (const token of tokens) {
      const result = matchComparator(parsedVersion, token);
      if (result === null) return null;
      if (!result) groupMatched = false;
    }
    if (groupMatched) return true;
  }
  return false;
}

/**
 * Silent-by-default compatibility check against the running platform version.
 * Returns an issue only when explicitly incompatible or when a parseable `platformRange` is unmet.
 */
export function evaluatePlatformCompatibility(
  compatibility: MarketplacePackageCompatibility | undefined,
  platformVersion: string | undefined,
): PlatformCompatibilityIssue | null {
  if (!compatibility) return null;
  if (compatibility.compatible === false) {
    return {
      ...(compatibility.platformRange ? { requiredRange: compatibility.platformRange } : {}),
      ...(platformVersion ? { currentVersion: platformVersion } : {}),
      ...(compatibility.reason ? { reason: compatibility.reason } : {}),
    };
  }
  if (compatibility.platformRange && platformVersion) {
    const matches = satisfiesSemverRange(platformVersion, compatibility.platformRange);
    if (matches === false) {
      return {
        requiredRange: compatibility.platformRange,
        currentVersion: platformVersion,
        ...(compatibility.reason ? { reason: compatibility.reason } : {}),
      };
    }
  }
  return null;
}

/** Returns true when availableVersion is strictly higher than installedVersion (SemVer). */
export function isUpdateAvailable(installedVersion: string | undefined, availableVersion: string | undefined): boolean {
  const cmp = compareSemver(availableVersion, installedVersion);
  return cmp !== null && cmp > 0;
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
