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
import { useLocale } from '@kb-labs/studio-hooks';
import { UIBox, UIButton, UIErrorState, UISkeletonDetail } from '@kb-labs/studio-ui-kit';
import { useRegistryV2 } from '../providers/registry-v2-provider';
import { NotFoundPage } from '../pages/not-found-page';
import { useProjectContext } from '../providers/project-context-provider';
import { useAuth } from '../auth/auth-provider';
import { ForbiddenPage } from '../auth/guards';
import { canOpenPluginPage } from '../utils/plugin-access';

const P_PREFIX = /^\/p\//;

export function PluginPageV2() {
  const { registry, loading, error, refreshRegistry, knownRoutes } = useRegistryV2();
  const { projectId } = useProjectContext();
  const auth = useAuth();
  const { t } = useLocale();
  const [retrying, setRetrying] = React.useState(false);

  const handleRetry = React.useCallback(async () => {
    setRetrying(true);
    try {
      await refreshRegistry();
    } catch {
      // RegistryV2Provider keeps query error state updated; avoid unhandled rejections.
    } finally {
      setRetrying(false);
    }
  }, [refreshRegistry]);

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
      <UIBox p={6}>
        <UISkeletonDetail variant="page" />
      </UIBox>
    );
  }

  if (error && registry.plugins.length === 0) {
    return (
      <UIBox pt={12} pb={12} pl={6} pr={6} style={{ maxWidth: 480, margin: '0 auto' }}>
        <UIErrorState
          layout="panel"
          title={t('shell.registry.unavailableTitle', undefined, 'Could not load Studio registry')}
          description={t(
            'shell.registry.unavailableDescription',
            undefined,
            'Studio could not load plugin routes. Retry to try again.',
          )}
          action={(
            <UIButton
              variant="primary"
              loading={retrying}
              disabled={retrying}
              onClick={() => { void handleRetry(); }}
            >
              {t('shell.registry.retry', undefined, 'Retry')}
            </UIButton>
          )}
        />
      </UIBox>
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
        const mountKey = `${plugin.remoteName}::${page.entry}::${projectId ?? 'no-project'}`;
        return (
          <Route
            key={mountKey}
            path={relativePath}
            element={
              !allowed ? (
                <ForbiddenPage />
              ) : (
                <div key={mountKey} data-kb-plugin-surface="true" style={{ display: 'contents' }}>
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
