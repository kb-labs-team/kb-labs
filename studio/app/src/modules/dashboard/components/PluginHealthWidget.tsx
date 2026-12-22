import React from 'react';
import { Link } from 'react-router-dom';
import {
  UICard,
  UIEmptyState,
  UIIcon,
  UISkeleton,
  UIStatusMark,
} from '@kb-labs/studio-ui-kit';
import { usePluginsRegistry, type PluginManifestEntry } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import styles from './PluginHealthWidget.module.css';

const PREVIEW_LIMIT = 6;

function capabilities(entry: PluginManifestEntry): string[] {
  const m = entry.manifest;
  const labels: string[] = [];
  if (m.cli?.commands && m.cli.commands.length > 0) { labels.push('CLI'); }
  if (m.rest?.routes && m.rest.routes.length > 0) { labels.push('REST'); }
  if (m.studio?.pages && m.studio.pages.length > 0) { labels.push('Studio'); }
  if (m.jobs?.handlers && m.jobs.handlers.length > 0) { labels.push('Jobs'); }
  return labels;
}

function priorityScore(entry: PluginManifestEntry): number {
  if (entry.validation && !entry.validation.valid) { return 0; }
  if ((entry.manifest.studio?.pages?.length ?? 0) > 0) { return 1; }
  if ((entry.manifest.rest?.routes?.length ?? 0) > 0) { return 2; }
  return 3;
}

export function PluginHealthWidget() {
  const sources = useDataSources();
  const { data, isLoading, isError } = usePluginsRegistry(sources.plugins);
  const [expanded, setExpanded] = React.useState(false);

  const manifests = React.useMemo(() => data?.manifests ?? [], [data?.manifests]);
  const sortedManifests = React.useMemo(() => {
    return [...manifests].sort((a, b) => {
      const diff = priorityScore(a) - priorityScore(b);
      if (diff !== 0) { return diff; }
      const nameA = a.manifest.display?.name ?? a.pluginId;
      const nameB = b.manifest.display?.name ?? b.pluginId;
      return nameA.localeCompare(nameB);
    });
  }, [manifests]);

  const withRest = manifests.filter((m) => (m.manifest.rest?.routes?.length ?? 0) > 0).length;
  const withStudio = manifests.filter((m) => (m.manifest.studio?.pages?.length ?? 0) > 0).length;
  const withErrors = manifests.filter((m) => m.validation && !m.validation.valid).length;
  const hasOverflow = sortedManifests.length > PREVIEW_LIMIT;
  const visibleManifests = expanded ? sortedManifests : sortedManifests.slice(0, PREVIEW_LIMIT);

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
      ) : sortedManifests.length === 0 ? (
        <UIEmptyState
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          description="No plugins discovered"
        />
      ) : (
        <>
          <div className={styles.list}>
            {visibleManifests.map((entry) => {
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
          <footer className={styles.footer}>
            {hasOverflow ? (
              <button
                type="button"
                className={styles.toggleButton}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? 'Show less' : `Show all (${sortedManifests.length})`}
              </button>
            ) : (
              <span />
            )}
            <Link to="/marketplace" className={styles.footerLink}>
              <span>View in Marketplace</span>
              <UIIcon name="arrow-right" size="xs" />
            </Link>
          </footer>
        </>
      )}
    </UICard>
  );
}
