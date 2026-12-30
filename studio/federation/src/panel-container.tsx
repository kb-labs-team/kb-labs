import * as React from 'react';
import type { StudioPanelProps, StudioPluginEntryV2 } from '@kb-labs/plugin-contracts';
import { PluginScopeProvider, ProjectScopeProvider } from '@kb-labs/studio-hooks';
import { loadPluginModule } from './widget-loader.js';

type PanelComponent = React.ComponentType<StudioPanelProps>;

class PanelErrorBoundary extends React.Component<{
  children: React.ReactNode;
  fallback: React.ReactNode;
}, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export interface PluginPanelContainerProps {
  plugin: StudioPluginEntryV2;
  projectId: string | null;
  pathname: string;
  search: string;
  destinations: StudioPanelProps['destinations'];
  navigate: StudioPanelProps['navigate'];
  attempt: number;
  fallback: React.ReactNode;
  errorFallback: React.ReactNode;
  onLoadFailed?: () => void;
}

/**
 * Shared MF host wrapper for plugin contextual panels.
 * Mounts the same `ProjectScopeProvider` + `PluginScopeProvider` as `PageContainer`
 * so `usePluginI18n()` and `useFormatters()` behave identically inside panels and pages.
 */
export function PluginPanelContainer({
  plugin,
  projectId,
  pathname,
  search,
  destinations,
  navigate,
  attempt,
  fallback,
  errorFallback,
  onLoadFailed,
}: PluginPanelContainerProps) {
  const [loaded, setLoaded] = React.useState<{ key: string; component?: PanelComponent; failed?: boolean }>();
  const loadKey = JSON.stringify([plugin.remoteName, plugin.remoteEntryUrl, plugin.panel?.entry, projectId, attempt]);

  React.useEffect(() => {
    let active = true;
    const panelEntry = plugin.panel?.entry;
    if (panelEntry) {
      void loadPluginModule<{ default: PanelComponent }>(
        plugin.remoteName,
        panelEntry,
        plugin.remoteEntryUrl,
      ).then((module) => {
        if (!module.default) {
          throw new Error('Panel has no default export');
        }
        if (active) {
          setLoaded({ key: loadKey, component: module.default });
        }
      }).catch(() => {
        if (active) {
          setLoaded({ key: loadKey, failed: true });
          onLoadFailed?.();
        }
      });
    }
    return () => { active = false; };
  }, [plugin.remoteName, plugin.remoteEntryUrl, plugin.panel, loadKey, onLoadFailed]);

  if (loaded?.key !== loadKey || !loaded.component) {
    return <>{loaded?.key === loadKey && loaded.failed ? errorFallback : fallback}</>;
  }

  const Component = loaded.component;
  return (
    <ProjectScopeProvider projectId={projectId}>
      <PluginScopeProvider
        value={{
          pluginId: plugin.pluginId,
          pluginVersion: plugin.pluginVersion,
          projectId,
          i18n: plugin.i18n,
        }}
      >
        <PanelErrorBoundary key={loadKey} fallback={errorFallback}>
          <Component
            projectId={projectId}
            pathname={pathname}
            search={search}
            destinations={destinations}
            navigate={navigate}
          />
        </PanelErrorBoundary>
      </PluginScopeProvider>
    </ProjectScopeProvider>
  );
}
