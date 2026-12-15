import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createDataSources, type DataSources } from '@kb-labs/studio-data-client';
import { studioConfig } from '@/config/studio.config';
import { useProjectContext } from './project-context-provider';

// Exported so tests can inject a mock DataSources value via <DataSourcesContext.Provider>.
export const DataSourcesContext = createContext<DataSources | null>(null);

export function DataSourcesProvider({ children }: { children: ReactNode }) {
  const { projectId } = useProjectContext();
  const previousProjectId = useRef(projectId);
  const queryClient = useQueryClient();
  const sources = useMemo(
    () => createDataSources({
      mode: studioConfig.dataSourceMode,
      baseUrl: studioConfig.apiBaseUrl,
      token: studioConfig.gatewayToken,
      projectId: projectId ?? undefined,
    }),
    [projectId],
  );

  useLayoutEffect(() => {
    if (previousProjectId.current === projectId) { return; }
    previousProjectId.current = projectId;
    // Refetch the selected project's data on every switch. Query keys include
    // the project id, so prior-project results cannot appear while new requests
    // run, and returning to a previously selected project cannot reuse stale data.
    for (const queryKey of [
      ['studio-data'], ['studio-infinite'], ['analytics'], ['observability'],
      ['adapters'], ['workflows'], ['projectPlugins'], ['studio-registry-v2'],
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [projectId, queryClient]);

  return <DataSourcesContext.Provider value={sources}>{children}</DataSourcesContext.Provider>;
}

export function useDataSources() {
  const context = useContext(DataSourcesContext);
  if (!context) {
    throw new Error('useDataSources must be used within DataSourcesProvider');
  }
  return context;
}
