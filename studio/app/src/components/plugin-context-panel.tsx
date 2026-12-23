import * as React from 'react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { PageContextProvider, ProjectScopeProvider, type PageContext } from '@kb-labs/studio-hooks';
import { UIButton } from '@kb-labs/studio-ui-kit';
import styles from './ui/kb-sidebar.module.css';
import { loadPluginModule } from '@kb-labs/studio-federation';
import type {
  StudioAttention,
  StudioAttentionModule,
  StudioPanelProps,
  StudioPluginEntryV2,
} from '@kb-labs/plugin-contracts';
import { AuthContext } from '../auth/auth-provider';
import { canMountPluginPanel } from '../utils/plugin-access';
import type { PluginNavModel } from '../utils/plugin-navigation';
import { buildPanelDestinationUrl } from '../utils/plugin-panel-navigation';
import { subscribePluginAttention } from '../utils/plugin-attention';

type PanelComponent = React.ComponentType<StudioPanelProps>;

class PanelBoundary extends React.Component<{
  children: React.ReactNode;
  fallback: React.ReactNode;
}, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function PluginContextPanel({
  plugin,
  model,
  projectId,
  permissions,
  onAfterNavigate,
}: {
  plugin: StudioPluginEntryV2;
  model: PluginNavModel;
  projectId: string | null;
  /** Optional explicit permissions override; defaults to live `AuthContext` permissions. */
  permissions?: ReadonlySet<string>;
  onAfterNavigate?: () => void;
}) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const auth = React.useContext(AuthContext);
  const effectivePermissionSet = React.useMemo<ReadonlySet<string>>(
    () => permissions ?? auth?.permissions ?? new Set<string>(),
    [permissions, auth?.permissions],
  );
  const isTransitioning = Boolean(auth?.isProjectPermissionsLoading);
  const canMount = React.useMemo(
    () =>
      !isTransitioning &&
      canMountPluginPanel(plugin, effectivePermissionSet, {
        enforcePluginAccess: auth?.enforcePluginAccess,
      }),
    [isTransitioning, plugin, effectivePermissionSet, auth?.enforcePluginAccess],
  );

  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);
  const [loaded, setLoaded] = React.useState<{
    key: string;
    component?: PanelComponent;
    failed?: boolean;
  }>();
  const loadKey = JSON.stringify([
    plugin.remoteName,
    plugin.remoteEntryUrl,
    plugin.panel?.entry,
    projectId,
    attempt,
  ]);

  React.useEffect(() => {
    let active = true;
    if (plugin.panel && canMount) {
      void loadPluginModule<{ default: PanelComponent }>(
        plugin.remoteName,
        plugin.panel.entry,
        plugin.remoteEntryUrl,
      )
        .then((module) => {
          if (!module.default) {
            throw new Error('Panel has no default export');
          }
          if (active) {
            setLoaded({ key: loadKey, component: module.default });
          }
        })
        .catch(() => {
          if (active) {
            setLoaded({ key: loadKey, failed: true });
          }
        });
    }
    return () => {
      active = false;
    };
  }, [plugin.remoteName, plugin.remoteEntryUrl, plugin.panel, loadKey, canMount]);

  const destinations = model.routes.map((route) => ({
    id: route.pageId,
    label: route.label,
    path: route.path,
    queryKeys: route.queryKeys,
  }));

  const go = (id: string, query?: Readonly<Record<string, string>>) => {
    const destination = destinations.find((item) => item.id === id);
    const url = destination && buildPanelDestinationUrl(destination, query);
    if (url) {
      navigate(url);
      onAfterNavigate?.();
    }
  };

  const fallback = (
    <div role="menu" aria-label={model.displayName}>
      {destinations.map((destination) => (
        <UIButton
          key={destination.id}
          variant="text"
          className={styles.panelLink}
          role="menuitem"
          aria-current={
            matchPath({ path: destination.path, end: true }, pathname) ? 'page' : undefined
          }
          onClick={() => go(destination.id)}
        >
          {destination.label}
        </UIButton>
      ))}
      {canMount && loaded?.key === loadKey && loaded.failed && (
        <UIButton variant="text" onClick={retry}>
          Retry panel
        </UIButton>
      )}
    </div>
  );

  const pageContextValue = React.useMemo<PageContext>(
    () => ({
      pageId: `${plugin.pluginId}.panel`,
      pluginId: plugin.pluginId,
      config: {},
      permissions: Array.from(effectivePermissionSet),
    }),
    [plugin.pluginId, effectivePermissionSet],
  );

  if (!canMount || loaded?.key !== loadKey || !loaded.component) {
    return fallback;
  }

  const Component = loaded.component;
  const errorFallback = (
    <>
      {fallback}
      <UIButton variant="text" onClick={retry}>
        Retry panel
      </UIButton>
    </>
  );

  return (
    <ProjectScopeProvider projectId={projectId}>
      <PageContextProvider value={pageContextValue}>
        <PanelBoundary key={loadKey} fallback={errorFallback}>
          <Component
            projectId={projectId}
            pathname={pathname}
            search={search}
            destinations={destinations}
            navigate={go}
          />
        </PanelBoundary>
      </PageContextProvider>
    </ProjectScopeProvider>
  );
}

/** Subscribe independently of the selected panel so rail indicators stay current. */
export function usePluginAttention(
  plugins: readonly StudioPluginEntryV2[],
  projectId: string | null,
  identityScope: string,
): ReadonlyMap<string, string> {
  const scope = JSON.stringify([projectId, identityScope, plugins]);
  const [state, setState] = React.useState<{ scope: string; labels: Map<string, string> }>();
  React.useEffect(() => {
    const publish = (id: string, attention: StudioAttention | null) => {
      setState((previous) => {
        const labels = new Map(previous?.scope === scope ? previous.labels : []);
        if (attention?.label) {
          labels.set(id, attention.label);
        } else {
          labels.delete(id);
        }
        return { scope, labels };
      });
    };
    return subscribePluginAttention(
      plugins,
      projectId,
      (plugin, entry) =>
        loadPluginModule<StudioAttentionModule>(plugin.remoteName, entry, plugin.remoteEntryUrl),
      publish,
    );
  }, [scope]);
  return state?.scope === scope ? state.labels : new Map();
}
