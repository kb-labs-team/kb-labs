/**
 * Shared Marketplace package trust evaluation (`S-433`).
 * Keeps Discover cards, Installed rows, sidebar badge, and PackageDetailPage
 * aligned on a single source of truth from `/api/v1/marketplace/trust`.
 */

import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  usePlatformAdapters,
  usePlatformPlugins,
  useProjectPlugins,
  type MarketplaceInstalledPackage,
} from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { fetchTrustStore, type MarketplaceTrustGrantRecord } from '../api/trust-sources-client';
import { getInventoryKind } from './marketplace-catalog';

export type TrustStoreData = {
  schema: string;
  grants: MarketplaceTrustGrantRecord[];
  topology: 'local' | 'secured';
};

export type TrustDriftReason = 'version' | 'digest' | 'permissions' | 'source' | 'key';

export type TrustCapableEntry = MarketplaceInstalledPackage & {
  trust?: string;
  trustApprovalRequired?: boolean;
  artifactSha256?: string;
  link?: string;
  resolvedPath?: string;
  marketplaceSourceKeyFingerprint?: string;
};

export interface PackageTrustState {
  requiresGate: boolean;
  tier: 'trusted-local' | 'untrusted';
  needsTrust: boolean;
  driftReason?: TrustDriftReason;
  isLinked: boolean;
  sha256?: string;
  resolvedPath?: string;
}

export interface EvaluatePackageTrustParams {
  entry: TrustCapableEntry;
  kind: 'plugin' | 'adapter';
  scope: 'platform' | 'project';
  projectId?: string | null;
  version?: string;
  trustStore?: TrustStoreData | null;
  /** Pass on detail page where async permission fingerprint is computed; omit in list views. */
  computedPermFp?: string | null;
  hasManifest?: boolean;
  /**
   * Default `false` for list/card views so loading/unmocked trust stores never flash false warnings;
   * `true` on the detail page for fail-closed Trust Gate rendering.
   */
  assumeUntrustedWhenStoreUnavailable?: boolean;
}

export function evaluatePackageTrustState({
  entry,
  kind,
  scope,
  projectId,
  version,
  trustStore,
  computedPermFp,
  hasManifest,
  assumeUntrustedWhenStoreUnavailable = false,
}: EvaluatePackageTrustParams): PackageTrustState {
  const isLocalEntry = entry.source === 'local';
  const requiresGate = entry.trust === 'untrusted' || entry.trustApprovalRequired === true || isLocalEntry;
  if (!requiresGate) {
    return { requiresGate: false, tier: 'trusted-local', needsTrust: false, isLinked: false };
  }

  const isLinked = Boolean(entry.link);
  const sha256 = entry.artifactSha256 && /^[a-f0-9]{64}$/i.test(entry.artifactSha256)
    ? entry.artifactSha256
    : undefined;
  const resolvedPath = entry.link ?? entry.resolvedPath;

  if (!trustStore) {
    const needsTrust = entry.trust === 'untrusted' || assumeUntrustedWhenStoreUnavailable;
    return {
      requiresGate: true,
      tier: needsTrust ? 'untrusted' : 'trusted-local',
      needsTrust,
      isLinked,
      ...(sha256 ? { sha256 } : {}),
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  }

  const matchingGrant = trustStore.grants.find((grant) => (
    grant.id === entry.id
    && grant.kind === kind
    && grant.scope === scope
    && (scope === 'platform' || (grant.projectId ?? '') === (projectId ?? ''))
  ));

  const isLocalTopology = trustStore.topology === 'local';
  const pathDrifted = Boolean(
    matchingGrant?.mode === 'live-dev-path'
    && matchingGrant.resolvedPath
    && resolvedPath
    && (() => {
      const normGrant = matchingGrant.resolvedPath.replace(/\\/g, '/').replace(/\/+$/, '');
      const normEntry = resolvedPath.replace(/\\/g, '/').replace(/\/+$/, '');
      const isAbsoluteEntry = normEntry.startsWith('/') || /^[a-zA-Z]:\//.test(normEntry);
      if (isAbsoluteEntry) {
        return normGrant !== normEntry;
      }
      const relEntry = normEntry.replace(/^\.\//, '');
      return normGrant !== relEntry && !normGrant.endsWith(`/${relEntry}`);
    })(),
  );
  const keyDrifted = Boolean(
    matchingGrant?.keyId
    && (!entry.marketplaceSourceKeyFingerprint || matchingGrant.keyId !== entry.marketplaceSourceKeyFingerprint),
  );
  const permissionsDrifted = computedPermFp !== undefined && Boolean(
    matchingGrant
    && matchingGrant.permissionsFingerprint
    && (!hasManifest || !computedPermFp || matchingGrant.permissionsFingerprint !== computedPermFp),
  );

  const effectiveVersion = version || entry.version || '0.0.0';
  const driftReason: TrustDriftReason | undefined = !matchingGrant
    ? undefined
    : matchingGrant.mode === 'live-dev-path'
      ? (!isLocalTopology || !isLinked || pathDrifted ? 'source' : (permissionsDrifted ? 'permissions' : undefined))
      : (matchingGrant.version !== effectiveVersion
        ? 'version'
        : (!sha256 || matchingGrant.artifactSha256 !== sha256
          ? 'digest'
          : (keyDrifted
            ? 'key'
            : (permissionsDrifted ? 'permissions' : undefined))));

  const tier = matchingGrant && !driftReason ? 'trusted-local' : 'untrusted';
  return {
    requiresGate: true,
    tier,
    needsTrust: tier === 'untrusted',
    ...(driftReason ? { driftReason } : {}),
    isLinked,
    ...(sha256 ? { sha256 } : {}),
    ...(resolvedPath ? { resolvedPath } : {}),
  };
}

export function useMarketplaceTrustStore() {
  return useQuery({
    queryKey: ['marketplace', 'trust'],
    queryFn: fetchTrustStore,
    staleTime: 10_000,
    retry: false,
  });
}

function normalizePermissionValues(value: unknown, prefix = ''): string[] {
  if (value === undefined || value === null || value === false) return [];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (!prefix) {
      const m = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*:\s*(.+)$/);
      return [m ? `${m[1]}:${m[2]}` : trimmed];
    }
    return [`${prefix}:${trimmed}`];
  }
  if (typeof value === 'boolean') return value ? [prefix || 'true'] : [];
  if (typeof value === 'number') return [prefix ? `${prefix}:${String(value)}` : String(value)];
  if (Array.isArray(value)) {
    if (value.length === 0) return prefix ? [`${prefix}:[]`] : [];
    return value.flatMap((entry) => {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const parts = normalizePermissionValues(entry).sort();
        return parts.length > 0 ? [`${prefix || 'item'}:{${parts.join(',')}}`] : [];
      }
      return normalizePermissionValues(entry, prefix);
    });
  }
  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).sort().flatMap((key) =>
      normalizePermissionValues((value as Record<string, unknown>)[key], prefix ? `${prefix}.${key}` : key),
    );
  }
  return [];
}

/** Computes the canonical SHA-256 hex fingerprint matching core-platform's `computePermissionsFingerprint`. */
export async function computePermissionsFingerprintHex(permissions: unknown): Promise<string | null> {
  if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
    return null;
  }
  try {
    const canonical = permissions === undefined ? [] : [...new Set(normalizePermissionValues(permissions))].sort();
    const bytes = new TextEncoder().encode(JSON.stringify(canonical));
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

export interface ManifestPermissionEntry {
  pluginId: string;
  manifest?: { permissions?: unknown };
}

/** Computes and caches canonical permission fingerprints for loaded plugin manifests. */
export function useManifestPermissionFingerprints(manifests: ManifestPermissionEntry[] | undefined): {
  fingerprints: Record<string, string>;
  manifestIds: Set<string>;
} {
  const manifestKey = useMemo(() => {
    if (!manifests || manifests.length === 0) return '';
    return manifests
      .map((entry) => `${entry.pluginId}:${entry.manifest?.permissions === undefined ? '__undefined__' : JSON.stringify(entry.manifest.permissions)}`)
      .sort()
      .join('|');
  }, [manifests]);

  const manifestIds = useMemo(
    () => new Set((manifests ?? []).filter((entry) => Boolean(entry.manifest)).map((entry) => entry.pluginId)),
    [manifests],
  );

  const [fingerprints, setFingerprints] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    if (!manifests || manifests.length === 0) {
      setFingerprints({});
      return;
    }
    void Promise.all(
      manifests
        .filter((entry) => Boolean(entry.manifest))
        .map(async (entry) => [entry.pluginId, await computePermissionsFingerprintHex(entry.manifest?.permissions)] as const),
    ).then((pairs) => {
      if (!active) return;
      const next: Record<string, string> = {};
      for (const [id, fp] of pairs) {
        if (fp) {
          next[id] = fp;
        }
      }
      setFingerprints(next);
    });
    return () => { active = false; };
  }, [manifestKey]);

  return { fingerprints, manifestIds };
}

export function countPendingTrustPackages(params: {
  projectPlugins: MarketplaceInstalledPackage[] | undefined;
  platformPlugins: MarketplaceInstalledPackage[] | undefined;
  platformAdapters: MarketplaceInstalledPackage[] | undefined;
  projectId?: string | null;
  trustStore?: TrustStoreData | null;
  permissionFingerprints?: Record<string, string>;
  manifestIds?: Set<string>;
}): number {
  const {
    projectPlugins,
    platformPlugins,
    platformAdapters,
    projectId,
    trustStore,
    permissionFingerprints,
    manifestIds,
  } = params;
  if (!trustStore) return 0;
  const seen = new Set<string>();
  const check = (
    item: MarketplaceInstalledPackage,
    kind: 'plugin' | 'adapter',
    scope: 'platform' | 'project',
  ) => {
    if (item.enabled === false) return;
    const key = `${scope}:${kind}:${item.id}`;
    if (seen.has(key)) return;
    const hasManifest = kind === 'plugin' && Boolean(manifestIds?.has(item.id));
    const computedPermFp = hasManifest ? permissionFingerprints?.[item.id] : undefined;
    const state = evaluatePackageTrustState({
      entry: item,
      kind,
      scope,
      projectId,
      version: item.version,
      trustStore,
      ...(hasManifest && computedPermFp !== undefined ? { hasManifest: true, computedPermFp } : {}),
    });
    if (state.needsTrust) {
      seen.add(key);
    }
  };

  for (const item of projectPlugins ?? []) {
    if (item.scope !== 'platform' && getInventoryKind(item.primaryKind, 'plugin') === 'plugin') {
      check(item, 'plugin', 'project');
    }
  }
  for (const item of platformPlugins ?? []) {
    if (getInventoryKind(item.primaryKind, 'plugin') === 'plugin') {
      check(item, 'plugin', 'platform');
    }
  }
  for (const item of platformAdapters ?? []) {
    if (getInventoryKind(item.primaryKind, 'adapter') === 'adapter') {
      check(item, 'adapter', 'platform');
    }
  }
  return seen.size;
}

export function usePendingTrustCount(): number {
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const trustQuery = useMarketplaceTrustStore();
  const projectPlugins = useProjectPlugins(sources.projectPlugins, projectId);
  const platformPlugins = usePlatformPlugins(sources.marketplaceInventory);
  const platformAdapters = usePlatformAdapters(sources.marketplaceInventory);
  const manifestsQuery = useQuery({
    queryKey: ['marketplace', 'gateway', 'catalog'],
    queryFn: () => sources.plugins.getPlugins(),
    staleTime: 30_000,
    retry: false,
  });
  const { fingerprints, manifestIds } = useManifestPermissionFingerprints(manifestsQuery.data?.manifests);

  return countPendingTrustPackages({
    projectPlugins: projectPlugins.data,
    platformPlugins: platformPlugins.data,
    platformAdapters: platformAdapters.data,
    projectId,
    trustStore: trustQuery.data,
    permissionFingerprints: fingerprints,
    manifestIds,
  });
}
