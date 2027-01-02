import * as React from 'react';
import type {
  StudioPluginEntryV2,
  StudioSurfaceDescriptor,
  StudioSurfaceEntry,
} from '@kb-labs/plugin-contracts';
import {
  PageContextProvider,
  PluginScopeProvider,
  ProjectScopeProvider,
  StudioSurfaceProvider,
  type StudioSurfaceHostBridge,
} from '@kb-labs/studio-hooks';
import { loadPluginModule } from './widget-loader.js';

type SurfaceComponent = React.ComponentType;

class SurfaceErrorBoundary extends React.Component<{
  children: React.ReactNode;
  fallback: React.ReactNode;
}, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export interface SurfaceContainerProps {
  plugin: StudioPluginEntryV2;
  surface: StudioSurfaceEntry;
  descriptor: StudioSurfaceDescriptor;
  bridge?: StudioSurfaceHostBridge;
  projectId: string | null;
  permissions?: string[];
  loadingFallback: React.ReactNode;
  errorFallback: React.ReactNode;
}

/**
 * Shared Module Federation host wrapper for opt-in rich plugin surfaces (`ADR-0075 §4`, `S-495.2`).
 * Wraps the remote component in `ProjectScopeProvider` → `PluginScopeProvider` →
 * `StudioSurfaceProvider` → `SurfaceErrorBoundary` so throws stay isolated from the host view.
 */
export function SurfaceContainer({
  plugin,
  surface,
  descriptor,
  bridge,
  projectId,
  permissions,
  loadingFallback,
  errorFallback,
}: SurfaceContainerProps) {
  const [loaded, setLoaded] = React.useState<{ key: string; component?: SurfaceComponent; failed?: boolean }>();
  const loadKey = JSON.stringify([plugin.remoteName, plugin.remoteEntryUrl, surface.entry, projectId]);

  React.useEffect(() => {
    let active = true;
    void loadPluginModule<{ default: SurfaceComponent }>(
      plugin.remoteName,
      surface.entry,
      plugin.remoteEntryUrl,
    ).then((module) => {
      if (!module.default) {
        throw new Error('Surface has no default export');
      }
      if (active) {
        setLoaded({ key: loadKey, component: module.default });
      }
    }).catch(() => {
      if (active) {
        setLoaded({ key: loadKey, failed: true });
      }
    });
    return () => { active = false; };
  }, [plugin.remoteName, plugin.remoteEntryUrl, surface.entry, loadKey]);

  if (loaded?.key !== loadKey || !loaded.component) {
    return <>{loaded?.key === loadKey && loaded.failed ? errorFallback : loadingFallback}</>;
  }

  const Component = loaded.component;
  const safeBridge: StudioSurfaceHostBridge = bridge ?? {};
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
        <PageContextProvider
          value={{
            pageId: `surface:${surface.id}`,
            pluginId: plugin.pluginId,
            config: {},
            permissions: permissions ?? [],
          }}
        >
          <StudioSurfaceProvider value={{ descriptor, bridge: safeBridge }}>
            <SurfaceErrorBoundary key={`${loadKey}::${descriptor.instanceId}`} fallback={errorFallback}>
              <Component />
            </SurfaceErrorBoundary>
          </StudioSurfaceProvider>
        </PageContextProvider>
      </PluginScopeProvider>
    </ProjectScopeProvider>
  );
}
