/**
 * Registry V2 provider — fetches StudioRegistryV2 and initializes Module Federation.
 *
 * Fetches StudioRegistryV2 and initializes Module Federation remotes.
 */

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { initFederation, type StudioRegistryV2 } from '@kb-labs/studio-federation';
import { studioConfig } from '../config/studio.config';
import { useProjectContext } from './project-context-provider';

interface RegistryV2ContextValue {
  registry: StudioRegistryV2;
  loading: boolean;
  error: Error | null;
}

const EMPTY_REGISTRY: StudioRegistryV2 = {
  schema: 'kb.studio/2',
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  plugins: [],
};

const RegistryV2Context = React.createContext<RegistryV2ContextValue>({
  registry: EMPTY_REGISTRY,
  loading: true,
  error: null,
});

function unwrap<T>(json: { data?: T } | T): T {
  return typeof json === 'object' && json !== null && 'data' in json && json.data
    ? json.data
    : json as T;
}

async function fetchJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
  return unwrap(await res.json() as { data?: T } | T);
}

async function fetchRegistryV2(apiBaseUrl: string, token?: string, projectId?: string | null): Promise<StudioRegistryV2> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) {headers['Authorization'] = `Bearer ${token}`;}

  const platformRegistry = await fetchJson<StudioRegistryV2>(`${apiBaseUrl}/studio/registry`, headers);
  if (!projectId) return platformRegistry;

  // The selected project runtime owns its registry and widget files. Keep this
  // request on the normal authenticated Gateway project proxy so its exact-id,
  // active-project and filesystem checks remain in force.
  const projectPath = `${apiBaseUrl}/projects/${encodeURIComponent(projectId)}/rest`;
  let projectRegistry: StudioRegistryV2;
  let installed: Array<{ id: string; enabled: boolean }>;
  try {
    [projectRegistry, installed] = await Promise.all([
      fetchJson<StudioRegistryV2>(`${projectPath}/studio/registry`, headers),
      fetchJson<Array<{ id: string; enabled: boolean }>>(`${apiBaseUrl}/plugins?projectId=${encodeURIComponent(projectId)}`, headers),
    ]);
  } catch {
    // Keep platform pages usable if the selected project is offline, moved or
    // unavailable to this user. Project pages reappear after the project is
    // selected again and its registry becomes reachable.
    return platformRegistry;
  }
  const enabledProjectIds = new Set(installed.filter((plugin) => plugin.enabled).map((plugin) => plugin.id));
  const projectIds = new Set(installed.map((plugin) => plugin.id));
  // An explicit project entry owns this project's effective version. An
  // enabled entry contributes its project runtime remote; a disabled entry
  // suppresses the same platform page so it cannot bypass project disable.
  const platformPlugins = platformRegistry.plugins.filter((plugin) => !projectIds.has(plugin.pluginId));
  const projectPages = projectRegistry.plugins
    .filter((plugin) => enabledProjectIds.has(plugin.pluginId))
    .map((plugin) => ({
      ...plugin,
      remoteEntryUrl: `${projectPath}${plugin.remoteEntryUrl.startsWith('/') ? plugin.remoteEntryUrl : `/${plugin.remoteEntryUrl}`}`,
    }));

  // Platform plugins with no project-level installation keep their existing
  // registry and asset URLs. An enabled project copy takes precedence.
  return { ...platformRegistry, plugins: [...platformPlugins, ...projectPages] };
}

export function RegistryV2Provider({
  children,
  apiBaseUrl = '/api/v1',
}: {
  children: React.ReactNode;
  apiBaseUrl?: string;
}) {
  const { projectId } = useProjectContext();
  const { data, isLoading, error } = useQuery({
    queryKey: ['studio-registry-v2', apiBaseUrl, projectId],
    queryFn: () => fetchRegistryV2(apiBaseUrl, studioConfig.gatewayToken, projectId),
    staleTime: 10_000,
    gcTime: 60_000,
    retry: 2,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10_000),
  });

  const federationInitialized = React.useRef(false);
  // Tracks whether initFederation() has actually run for the current `data`.
  // Kept as separate state (not just a ref) so consumers re-render — and only
  // mount plugin pages — one commit *after* initFederation() has completed,
  // instead of racing it: React flushes effects bottom-up (children before
  // parents), so a child mounted in the same commit as this provider's effect
  // could call loadRemote() before initFederation() registers the remotes.
  const [federationReady, setFederationReady] = React.useState(false);

  // Initialize Module Federation once when registry is first loaded.
  // Cache invalidation is handled lazily at navigation time via syncRemoteEntry()
  // inside loadPageComponent — so the running page is never disrupted mid-session.
  React.useEffect(() => {
    if (!data) { return; }
    if (!federationInitialized.current) {
      if (data.plugins.length > 0) {
        initFederation(data.plugins);
      }
      federationInitialized.current = true;
    }
    setFederationReady(true);
  }, [data]);

  const value = React.useMemo<RegistryV2ContextValue>(
    () => ({
      registry: data ?? EMPTY_REGISTRY,
      loading: isLoading || !federationReady,
      error: error instanceof Error ? error : null,
    }),
    [data, isLoading, error, federationReady],
  );

  return (
    <RegistryV2Context.Provider value={value}>
      {children}
    </RegistryV2Context.Provider>
  );
}

export function useRegistryV2(): RegistryV2ContextValue {
  return React.useContext(RegistryV2Context);
}
