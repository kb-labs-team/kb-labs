import * as React from 'react';
import { matchPath, useLocation, useNavigate } from 'react-router-dom';
import { resolveLocalizedText, useLocale } from '@kb-labs/studio-hooks';
import { UIButton } from '@kb-labs/studio-ui-kit';
import styles from './ui/kb-sidebar.module.css';
import {
  PluginPanelContainer,
  loadPluginModule,
} from '@kb-labs/studio-federation';
import type {
  StudioAttention,
  StudioAttentionModule,
  StudioPluginEntryV2,
} from '@kb-labs/plugin-contracts';
import type { PluginNavModel } from '../utils/plugin-navigation';
import { buildPanelDestinationUrl } from '../utils/plugin-panel-navigation';
import { subscribePluginAttention } from '../utils/plugin-attention';

export function PluginContextPanel({ plugin, model, projectId, onAfterNavigate }: {
  plugin: StudioPluginEntryV2;
  model: PluginNavModel;
  projectId: string | null;
  onAfterNavigate?: () => void;
}) {
  const { t } = useLocale();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [attempt, retry] = React.useReducer((n: number) => n + 1, 0);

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
          aria-current={matchPath({ path: destination.path, end: true }, pathname) ? 'page' : undefined}
          onClick={() => go(destination.id)}
        >
          {destination.label}
        </UIButton>
      ))}
    </div>
  );

  const errorFallback = (
    <>
      {fallback}
      <UIButton variant="text" onClick={retry}>
        {t('plugin.retryPanel', undefined, 'Retry panel')}
      </UIButton>
    </>
  );

  return (
    <PluginPanelContainer
      plugin={plugin}
      projectId={projectId}
      pathname={pathname}
      search={search}
      destinations={destinations}
      navigate={go}
      attempt={attempt}
      fallback={fallback}
      errorFallback={errorFallback}
    />
  );
}

/**
 * Subscribe independently of the selected panel so rail indicators stay current.
 * Intentionally keeps `locale` OUT of the subscription scope key so switching
 * languages re-formats `attention.localized` without tearing down subscriptions.
 */
export function usePluginAttention(
  plugins: readonly StudioPluginEntryV2[],
  projectId: string | null,
  identityScope: string,
): ReadonlyMap<string, string> {
  const { locale, getCachedPluginDictionary } = useLocale();
  const scope = JSON.stringify([projectId, identityScope, plugins]);
  const [state, setState] = React.useState<{ scope: string; entries: Map<string, StudioAttention> }>();

  React.useEffect(() => {
    const publish = (id: string, attention: StudioAttention | null) => {
      setState((previous) => {
        const entries = new Map(previous?.scope === scope ? previous.entries : []);
        if (attention?.label) {
          entries.set(id, attention);
        } else {
          entries.delete(id);
        }
        return { scope, entries };
      });
    };
    return subscribePluginAttention(
      plugins,
      projectId,
      (plugin, entry) => loadPluginModule<StudioAttentionModule>(plugin.remoteName, entry, plugin.remoteEntryUrl),
      publish,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  return React.useMemo(() => {
    const labels = new Map<string, string>();
    if (state?.scope !== scope) {
      return labels;
    }
    const byId = new Map(plugins.map((p) => [p.pluginId, p]));
    for (const [pluginId, attention] of state.entries.entries()) {
      const plugin = byId.get(pluginId);
      const pluginScope = plugin ? { pluginId: plugin.pluginId, pluginVersion: plugin.pluginVersion, projectId, i18n: plugin.i18n } : null;
      const activeDict = pluginScope && plugin?.i18n ? getCachedPluginDictionary?.(pluginScope, locale) : undefined;
      const enDict = pluginScope && plugin?.i18n && locale !== 'en'
        ? getCachedPluginDictionary?.(pluginScope, 'en')
        : activeDict;
      labels.set(
        pluginId,
        resolveLocalizedText(attention.localized, attention.label, locale, activeDict, enDict),
      );
    }
    return labels;
  }, [state, scope, plugins, projectId, locale, getCachedPluginDictionary]);
}
