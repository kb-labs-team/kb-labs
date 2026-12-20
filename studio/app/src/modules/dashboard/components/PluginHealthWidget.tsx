import React from 'react';
import {
  UICard,
  UIEmptyState,
  UISkeleton,
  UIStatusMark,
} from '@kb-labs/studio-ui-kit';
import { usePluginsRegistry, type PluginManifestEntry } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import styles from './PluginHealthWidget.module.css';

function capabilities(entry: PluginManifestEntry): string[] {
  const m = entry.manifest;
  const labels: string[] = [];
  if (m.cli?.commands && m.cli.commands.length > 0) { labels.push('CLI'); }
  if (m.rest?.routes && m.rest.routes.length > 0) { labels.push('REST'); }
  if (m.studio?.pages && m.studio.pages.length > 0) { labels.push('Studio'); }
  if (m.jobs?.handlers && m.jobs.handlers.length > 0) { labels.push('Jobs'); }
  return labels;
}

export function PluginHealthWidget() {
  const sources = useDataSources();
  const { data, isLoading, isError } = usePluginsRegistry(sources.plugins);

  const manifests = data?.manifests ?? [];
  const withRest = manifests.filter((m) => (m.manifest.rest?.routes?.length ?? 0) > 0).length;
  const withStudio = manifests.filter((m) => (m.manifest.studio?.pages?.length ?? 0) > 0).length;
  const withErrors = manifests.filter((m) => m.validation && !m.validation.valid).length;

  const title = (
    <div className={styles.header}>
      <span className={styles.title}>Plugins</span>
      {!isLoading && manifests.length > 0 && (
        <span className={styles.summary}>
          {manifests.length} total · {withRest} REST · {withStudio} Studio
          {withErrors > 0 && (
            <span className={styles.errorCount}>· {withErrors} errors</span>
          )}
        </span>
      )}
    </div>
  );

  return (
    <UICard title={title} className={styles.card}>
      {isLoading ? (
        <UISkeleton active lines={5} />
      ) : isError ? (
        <UIEmptyState
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          description="Plugin registry unavailable"
        />
      ) : manifests.length === 0 ? (
        <UIEmptyState
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          description="No plugins discovered"
        />
      ) : (
        <div className={styles.list}>
          {manifests.map((entry) => {
            const isValid = entry.validation?.valid;
            const statusLabel = isValid === undefined
              ? 'Validation not reported'
              : isValid
                ? 'Validation passed'
                : 'Validation failed';
            const name = entry.manifest.display?.name ?? entry.pluginId;
            const caps = capabilities(entry);

            return (
              <div key={entry.pluginId} className={styles.row}>
                <UIStatusMark
                  tone={isValid === undefined ? 'default' : isValid ? 'success' : 'error'}
                  ariaLabel={statusLabel}
                  title={statusLabel}
                />
                <div className={styles.identity}>
                  <span className={styles.name} title={entry.pluginId}>
                    {name}
                  </span>
                  {caps.length > 0 && (
                    <div className={styles.capabilities}>
                      {caps.map((cap) => (
                        <span key={cap} className={styles.capLabel}>
                          {cap}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <span className={styles.version}>{entry.manifest.version}</span>
              </div>
            );
          })}
        </div>
      )}
    </UICard>
  );
}
