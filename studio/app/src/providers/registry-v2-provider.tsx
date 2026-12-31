/**
 * Registry V2 provider — fetches StudioRegistryV2 and initializes Module Federation.
 */

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import { registerFederationRemotes, type StudioRegistryV2 } from '@kb-labs/studio-federation';
import { studioConfig } from '../config/studio.config';

export interface KnownPluginRoute {
  pluginId: string;
  route: string;
}

interface RegistryV2ContextValue {
  registry: StudioRegistryV2;
  registryUrl: string;
  refreshRegistry: () => Promise<void>;
  loading: boolean;
  error: Error | null;
  /**
   * Plugin page routes observed across project registries in this session so direct
   * navigation to a plugin route omitted by another project's filtered registry
   * renders `<ForbiddenPage />` (403) instead of 404 (`S-402.2`).
   */
  knownRoutes?: ReadonlyArray<KnownPluginRoute>;
}

const EMPTY_REGISTRY: StudioRegistryV2 = {
  schema: 'kb.studio/2',
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  plugins: [],
};

export const RegistryV2Context = React.createContext<RegistryV2ContextValue>({
  registry: EMPTY_REGISTRY,
  registryUrl: '',
  refreshRegistry: async () => undefined,
  loading: true,
  error: null,
  knownRoutes: [],
});

async function fetchRegistryV2(url: string, signal: AbortSignal, token?: string): Promise<StudioRegistryV2> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { headers, signal, credentials: 'include' });
  if (!res.ok) {
    throw new Error(`Failed to fetch studio registry: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as { ok?: boolean; data?: StudioRegistryV2 } | StudioRegistryV2;
  if ('data' in json && json.data) {
    return json.data as StudioRegistryV2;
  }
  return json as StudioRegistryV2;
}

export function RegistryV2Provider({
  children,
  apiBaseUrl = studioConfig.apiBaseUrl,
  projectId,
}: {
  children: React.ReactNode;
  apiBaseUrl?: string;
  projectId: string | null;
}) {
  const url = projectId
    ? `${apiBaseUrl.replace(/\/$/, '')}${projectServicePath(projectId, 'rest', 'studio/registry').slice('/api/v1'.length)}`
    : '';
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['studio-registry-v2', url],
    queryFn: ({ signal }) => fetchRegistryV2(url, signal, studioConfig.gatewayToken),
    enabled: Boolean(projectId),
    staleTime: 10_000,
    gcTime: 60_000,
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
  });
  const refreshRegistry = React.useCallback(async () => {
    if (!projectId) {
      return;
    }
    await refetch({ throwOnError: true });
  }, [projectId, refetch]);

  const [federationReady, setFederationReady] = React.useState(false);
  const [knownRoutes, setKnownRoutes] = React.useState<KnownPluginRoute[]>([]);

  React.useEffect(() => {
    if (!data?.plugins.length) {
      return;
    }
    registerFederationRemotes(data.plugins);
    setFederationReady(true);
    setKnownRoutes((previous) => {
      const seen = new Set(previous.map((item) => `${item.pluginId}::${item.route}`));
      let changed = false;
      const next = [...previous];
      for (const plugin of data.plugins) {
        for (const page of plugin.pages) {
          const key = `${plugin.pluginId}::${page.route}`;
          if (!seen.has(key)) {
            seen.add(key);
            next.push({ pluginId: plugin.pluginId, route: page.route });
            changed = true;
          }
        }
      }
      return changed ? next : previous;
    });
  }, [data]);

  const value = React.useMemo<RegistryV2ContextValue>(
    () => ({
      registry: data ?? EMPTY_REGISTRY,
      registryUrl: url,
      refreshRegistry,
      loading: Boolean(projectId) && (isLoading || Boolean(data?.plugins.length && !federationReady)),
      error: error instanceof Error ? error : null,
      knownRoutes,
    }),
    [data, url, refreshRegistry, isLoading, error, federationReady, knownRoutes],
  );

  return <RegistryV2Context.Provider value={value}>{children}</RegistryV2Context.Provider>;
}

export function useRegistryV2(): RegistryV2ContextValue {
  return React.useContext(RegistryV2Context);
}
