import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { RouterProvider } from 'react-router-dom';
import { KBConfigProvider } from '@/components/ui/kb-config-provider';
import { DataSourcesProvider } from './providers/data-sources-provider';
// Real auth provider (ADR-0020) replaces old localStorage-based fake.
// The old providers/auth-provider.tsx is kept for backward-compat during migration.
import { AuthProvider } from './auth/auth-provider';
import { SettingsProvider } from './providers/settings-provider';
import { StudioAppLocaleProvider } from './providers/locale-provider';
import { EventBusProvider } from '@kb-labs/studio-event-bus';
import { router } from './router';
import { DevToolsProvider } from './providers/devtools-provider';
import { DevToolsPanel } from './components/devtools/devtools-panel';
import { ProjectContextProvider } from './providers/project-context-provider';
import { CloudOutageFallbackHost } from './modules/settings/components/cloud-outage-fallback-host';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30000,
      refetchOnWindowFocus: false,
    },
  },
});

export function App() {
  return (
    <SettingsProvider>
      <StudioAppLocaleProvider>
        <KBConfigProvider defaultTheme="auto" storageKey="studio-ui-theme">
          <AuthProvider>
            <QueryClientProvider client={queryClient}>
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
