import { useState, useEffect, useCallback, type ComponentType } from 'react';
import { UICard, UISkeleton } from '@kb-labs/studio-ui-kit';
import type { StudioPluginI18nV2 } from '@kb-labs/plugin-contracts';
import { loadPageComponent } from './widget-loader.js';
import { PageErrorBoundary } from './page-error-boundary.js';
import { PluginErrorUI } from './plugin-error-ui.js';
import { normalizeStudioFailure, recordStudioFailure, type StudioFailure } from './error-contract.js';
import {
  PageContextProvider,
  PluginScopeProvider,
  ProjectScopeProvider,
  useLocale,
  type PageContext,
} from '@kb-labs/studio-hooks';

export interface PageContainerProps {
  remoteName: string;
  entry: string;
  /** Current remoteEntryUrl from registry. Used to detect plugin rebuilds at navigation time. */
  remoteEntryUrl?: string;
  pageId: string;
  pluginId: string;
  pluginVersion?: string;
  i18n?: StudioPluginI18nV2;
  config?: Record<string, unknown>;
  permissions?: string[];
  projectId?: string | null;
}

/**
 * Loads an MF remote page component and wraps it with shared scope providers.
 *
 * Intentionally does NOT mount a nested Ant Design `ConfigProvider` or `EventBusProvider`:
 * MF remotes share both singletons with Studio host so theme, AntD locale,
 * `UIKitLocaleProvider`, `StudioLocaleProvider`, and event bus stay consistent
 * across live language switches with zero page remounts.
 */
export function PageContainer({
  remoteName,
  entry,
  remoteEntryUrl,
  pageId,
  pluginId,
  pluginVersion,
  i18n,
  config = {},
  permissions = [],
  projectId = null,
}: PageContainerProps) {
  const { t } = useLocale();
  const [PageComponent, setPageComponent] = useState<ComponentType<unknown> | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [loadFailure, setLoadFailure] = useState<StudioFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setLoadFailure(null);
    setPageComponent(null);

    loadPageComponent(remoteName, entry, remoteEntryUrl)
      .then((mod) => {
        if (!cancelled) {
          setPageComponent(() => mod.default);
          setLoading(false);
        }
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setLoadError(err);
          const failure = normalizeStudioFailure(err);
          setLoadFailure(failure);
          recordStudioFailure(`Plugin page ${pluginId}/${pageId} failed to load`, failure);
          setLoading(false);
        }
      });

    return () => { cancelled = true; };
  }, [remoteName, entry, remoteEntryUrl, pageId, pluginId, retryKey]);

  const handleRetry = useCallback(() => {
    setRetryKey((k) => k + 1);
  }, []);

  if (loading) {
    return (
      <div
        role="status"
        aria-label={t('shell.loadingPlugin', { pluginId }, `Loading ${pluginId} page`)}
        style={{ padding: 24, maxWidth: 1440, width: '100%', margin: '0 auto', boxSizing: 'border-box' }}
      >
        <div style={{ marginBottom: 24 }}>
          <UISkeleton active title lines={2} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 16, marginBottom: 16 }}>
          {[0, 1, 2].map((item) => (
            <UICard key={item}>
              <UISkeleton active title={false} lines={2} />
            </UICard>
          ))}
        </div>
        <UICard>
          <UISkeleton active title lines={7} />
        </UICard>
      </div>
    );
  }

  if (loadError) {
    return (
      <PluginErrorUI
        type="load"
        pluginId={pluginId}
        pageId={pageId}
        failure={loadFailure ?? normalizeStudioFailure(loadError)}
        onRetry={handleRetry}
      />
    );
  }

  if (!PageComponent) { return null; }

  const pageContext: PageContext = { pageId, pluginId, config, permissions };

  return (
    <ProjectScopeProvider projectId={projectId} key={projectId ?? 'no-active-project'}>
      <PluginScopeProvider value={{ pluginId, pluginVersion, projectId, i18n }}>
        <PageErrorBoundary pageId={pageId} pluginId={pluginId} key={retryKey}>
          <PageContextProvider value={pageContext}>
            <PageComponent />
          </PageContextProvider>
        </PageErrorBoundary>
      </PluginScopeProvider>
    </ProjectScopeProvider>
  );
}
