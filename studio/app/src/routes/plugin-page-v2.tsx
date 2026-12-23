/**
 * Dynamic plugin page resolver.
 *
 * Studio router mounts this component at /p/*. Plugin page routes are declared
 * as absolute paths like /p/workflows/runs/:runId. We render them as a <Routes>
 * tree with relative paths (stripping the /p/ prefix) so React Router resolves
 * them correctly within the /p/* wildcard and sets useParams() for plugin pages.
 */

import * as React from 'react';
import { Routes, Route } from 'react-router-dom';
import { PageContainer } from '@kb-labs/studio-federation';
import { UISkeleton } from '@kb-labs/studio-ui-kit';
import { useRegistryV2 } from '../providers/registry-v2-provider';
import { NotFoundPage } from '../pages/not-found-page';
import { useProjectContext } from '../providers/project-context-provider';
import { useAuth } from '../auth/auth-provider';
import { ForbiddenPage } from '../auth/guards';
import { canOpenPluginPage } from '../utils/plugin-access';

const P_PREFIX = /^\/p\//;

export function PluginPageV2() {
  const { registry, loading, knownRoutes } = useRegistryV2();
  const { projectId } = useProjectContext();
  const auth = useAuth();

  // Pass the caller's live effective permissions (NOT static manifest `page.permissions`)
  // into `<PageContainer />` so `usePermissions()` inside federated plugin pages evaluates
  // real project-scoped caller capabilities (ADR-0063 §5.2, S-403.4).
  const livePermissions = React.useMemo(
    () => Array.from(auth.permissions),
    [auth.permissions],
  );

  // Hold rendering while project permissions or registry are loading so neither stale
  // previous-project controls nor premature 403 flashes occur during project switches (S-403.4).
  if (loading || auth.isProjectPermissionsLoading) {
    return (
      <div style={{ padding: 24 }}>
        <UISkeleton active lines={6} />
      </div>
    );
  }

  const allPages = registry.plugins.flatMap((plugin) =>
    plugin.pages.map((page) => ({ plugin, page })),
  );
  const activeRouteSet = new Set(allPages.map(({ page }) => page.route));
  const omittedKnownRoutes = (knownRoutes ?? []).filter(
    (entry) =>
      !activeRouteSet.has(entry.route) &&
      !auth.permissions.has('*') &&
      !auth.permissions.has(`plugin:${entry.pluginId}:access`),
  );

  return (
    <Routes>
      {allPages.map(({ plugin, page }) => {
        const relativePath = page.route.replace(P_PREFIX, '');
        const allowed = canOpenPluginPage(plugin, page.id, auth.permissions, {
          enforcePluginAccess: auth.enforcePluginAccess,
        });
        return (
          <Route
            key={`${plugin.remoteName}::${page.entry}`}
            path={relativePath}
            element={
              !allowed ? (
                <ForbiddenPage />
              ) : (
                <div data-kb-plugin-surface="true" style={{ display: 'contents' }}>
                  <PageContainer
                    remoteName={plugin.remoteName}
                    entry={page.entry}
                    remoteEntryUrl={plugin.remoteEntryUrl}
                    pageId={page.id}
                    pluginId={plugin.pluginId}
                    pluginVersion={plugin.pluginVersion}
                    i18n={plugin.i18n}
                    permissions={livePermissions}
                    projectId={projectId}
                  />
                </div>
              )
            }
          />
        );
      })}
      {omittedKnownRoutes.map((entry) => (
        <Route
          key={`forbidden::${entry.pluginId}::${entry.route}`}
          path={entry.route.replace(P_PREFIX, '')}
          element={<ForbiddenPage />}
        />
      ))}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
