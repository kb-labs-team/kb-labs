import * as React from 'react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { RouterProvider } from 'react-router-dom';
import { KBConfigProvider } from '@/components/ui/kb-config-provider';
import { DataSourcesProvider } from './providers/data-sources-provider';
// Real auth provider (ADR-0020) replaces old localStorage-based fake.
// The old providers/auth-provider.tsx is kept for backward-compat during migration.
import { AuthProvider, useAuth } from './auth/auth-provider';
import { SettingsProvider } from './providers/settings-provider';
import { StudioAppLocaleProvider } from './providers/locale-provider';
import { EventBusProvider } from '@kb-labs/studio-event-bus';
import { router } from './router';
import { DevToolsProvider } from './providers/devtools-provider';
import { DevToolsPanel } from './components/devtools/devtools-panel';
import { ProjectContextProvider } from './providers/project-context-provider';
import { setStudioFetchAdapter } from '@kb-labs/studio-hooks';
import { authAwareFetchAdapter } from './auth/use-auth-queries';
import { CloudOutageFallbackHost } from './modules/settings/components/cloud-outage-fallback-host';

setStudioFetchAdapter(authAwareFetchAdapter);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30000,
      refetchOnWindowFocus: false,
    },
  },
});

/**
 * Clears cached TanStack Query account/data entries whenever the authenticated
 * identity changes (logout, login, or switching users in the same tab) so no
 * user can ever see a previous account's cached sessions, tokens, or admin data.
 */
function AuthCacheSync() {
  const auth = useAuth();
  const qc = useQueryClient();
  const identity = auth.status === 'authenticated'
    ? `${auth.user.tenantId}:${auth.user.userId}`
    : auth.status;
  const prevIdentityRef = React.useRef<string>(identity);

  React.useEffect(() => {
    if (prevIdentityRef.current !== identity) {
      prevIdentityRef.current = identity;
      qc.clear();
    }
  }, [identity, qc]);

  return null;
}

export function App() {
  return (
    <SettingsProvider>
      <StudioAppLocaleProvider>
        <KBConfigProvider defaultTheme="auto" storageKey="studio-ui-theme">
          <AuthProvider>
            <QueryClientProvider client={queryClient}>
              <AuthCacheSync />
              <ProjectContextProvider>
                <DataSourcesProvider>
                  <DevToolsProvider>
                    <EventBusProvider>
                      <RouterProvider router={router} />
                      {typeof window !== 'undefined' && window.localStorage.getItem('kb-studio-rq-devtools') === '1' && (
                        <ReactQueryDevtools initialIsOpen={false} buttonPosition="bottom-left" />
                      )}
                    </EventBusProvider>
                    <DevToolsPanel />
                  </DevToolsProvider>
                </DataSourcesProvider>
                <CloudOutageFallbackHost />
              </ProjectContextProvider>
            </QueryClientProvider>
          </AuthProvider>
        </KBConfigProvider>
      </StudioAppLocaleProvider>
    </SettingsProvider>
  );
}
