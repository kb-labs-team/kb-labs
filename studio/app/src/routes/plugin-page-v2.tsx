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
  const { registry, loading } = useRegistryV2();
  const { projectId } = useProjectContext();
  const auth = useAuth();

  if (loading) {
    return <div style={{ padding: 24 }}><UISkeleton active lines={6} /></div>;
  }

  const allPages = registry.plugins.flatMap((plugin) =>
    plugin.pages.map((page) => ({ plugin, page })),
  );

  return (
    <Routes>
      {allPages.map(({ plugin, page }) => {
        // Strip /p/ prefix → relative path for <Routes> inside /p/*
        const relativePath = page.route.replace(P_PREFIX, '');
        return (
          <Route
            key={`${plugin.remoteName}::${page.entry}`}
            path={relativePath}
            element={
              !canOpenPluginPage(plugin, page.id, auth.permissions) ? <ForbiddenPage /> : (
                <div data-kb-plugin-surface="true" style={{ display: 'contents' }}>
                  <PageContainer
                    remoteName={plugin.remoteName}
                    entry={page.entry}
                    remoteEntryUrl={plugin.remoteEntryUrl}
                    pageId={page.id}
                    pluginId={plugin.pluginId}
                    pluginVersion={plugin.pluginVersion}
                    i18n={plugin.i18n}
                    permissions={page.permissions}
                    projectId={projectId}
                  />
                </div>
              )
            }
          />
        );
      })}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}
