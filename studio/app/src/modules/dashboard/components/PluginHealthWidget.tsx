import React from 'react';
import { Link } from 'react-router-dom';
import { useFormatters, useLocale } from '@kb-labs/studio-hooks';
import {
  UIButton,
  UICard,
  UIEmptyState,
  UIIcon,
  UISkeletonList,
  UIStatusMark,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { usePluginsRegistry, type PluginManifestEntry } from '@kb-labs/studio-data-client';
import { useManifestI18nBundle } from '../../../i18n/use-manifest-i18n';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useOptionalProjectContext } from '../../../providers/project-context-provider';
import styles from './PluginHealthWidget.module.css';

const PREVIEW_LIMIT = 6;

function capabilities(entry: PluginManifestEntry, jobsLabel: string): string[] {
  const m = entry.manifest;
  const labels: string[] = [];
  if (m.cli?.commands && m.cli.commands.length > 0) { labels.push('CLI'); }
  if (m.rest?.routes && m.rest.routes.length > 0) { labels.push('REST'); }
  if (m.studio?.pages && m.studio.pages.length > 0) { labels.push('Studio'); }
  if (m.jobs?.handlers && m.jobs.handlers.length > 0) { labels.push(jobsLabel); }
  return labels;
}

function priorityScore(entry: PluginManifestEntry): number {
  if (entry.validation && !entry.validation.valid) { return 0; }
  if ((entry.manifest.studio?.pages?.length ?? 0) > 0) { return 1; }
  if ((entry.manifest.rest?.routes?.length ?? 0) > 0) { return 2; }
  return 3;
}

export function PluginHealthWidget() {
  const { locale, t } = useLocale();
  const { compareText } = useFormatters();
  const sources = useDataSources();
  const projectCtx = useOptionalProjectContext();
  const manifestI18n = useManifestI18nBundle(projectCtx?.projectId ?? null, locale);
  const { data, isLoading, isError } = usePluginsRegistry(sources.plugins);
  const [expanded, setExpanded] = React.useState(false);

  const manifests = React.useMemo(() => data?.manifests ?? [], [data?.manifests]);
  const sortedManifests = React.useMemo(() => {
    return [...manifests].sort((a, b) => {
      const diff = priorityScore(a) - priorityScore(b);
      if (diff !== 0) { return diff; }
      const nameA = manifestI18n[a.pluginId]?.manifest?.display?.name ?? a.manifest.display?.name ?? a.pluginId;
      const nameB = manifestI18n[b.pluginId]?.manifest?.display?.name ?? b.manifest.display?.name ?? b.pluginId;
      return compareText(nameA, nameB);
    });
  }, [manifests, manifestI18n, compareText]);

  const withRest = manifests.filter((m) => (m.manifest.rest?.routes?.length ?? 0) > 0).length;
  const withStudio = manifests.filter((m) => (m.manifest.studio?.pages?.length ?? 0) > 0).length;
  const withErrors = manifests.filter((m) => m.validation && !m.validation.valid).length;
  const hasOverflow = sortedManifests.length > PREVIEW_LIMIT;
  const visibleManifests = expanded ? sortedManifests : sortedManifests.slice(0, PREVIEW_LIMIT);
  const jobsLabel = t('dashboard.plugins.jobs', undefined, 'Jobs');

  const title = (
    <div className={styles.header}>
      <span className={styles.title}>{t('dashboard.plugins.title', undefined, 'Plugins')}</span>
      {!isLoading && manifests.length > 0 && (
        <span className={styles.summary}>
          {t('dashboard.plugins.summary', { total: manifests.length, rest: withRest, studio: withStudio }, `${manifests.length} total · ${withRest} REST · ${withStudio} Studio`)}
          {withErrors > 0 && (
            <span className={styles.errorCount}> {t('dashboard.plugins.errorSummary', { count: withErrors }, `· ${withErrors} errors`)}</span>
          )}
        </span>
      )}
    </div>
  );

  return (
    <UICard title={title} className={styles.card}>
      {isLoading ? (
        <UISkeletonList
          rows={5}
          trailing="meta"
          bordered={false}
          compact
          label={t('dashboard.plugins.loading', undefined, 'Loading plugins…')}
        />
      ) : isError ? (
        <UIEmptyState
          compact
          icon={<UIIcon name="puzzle" size="base" />}
          description={t('dashboard.plugins.registryUnavailable', undefined, 'Plugin registry unavailable')}
        />
      ) : sortedManifests.length === 0 ? (
        <UIEmptyState
          compact
          icon={<UIIcon name="puzzle" size="base" />}
          description={t('dashboard.plugins.empty', undefined, 'No plugins discovered')}
        />
      ) : (
        <>
          <div className={styles.list}>
            {visibleManifests.map((entry) => {
              const isValid = entry.validation?.valid;
              const statusLabel = isValid === undefined
                ? t('dashboard.plugins.validationNotReported', undefined, 'Validation not reported')
                : isValid
                  ? t('dashboard.plugins.validationPassed', undefined, 'Validation passed')
                  : t('dashboard.plugins.validationFailed', undefined, 'Validation failed');
              const name = manifestI18n[entry.pluginId]?.manifest?.display?.name
                ?? entry.manifest.display?.name
                ?? entry.pluginId;
              const caps = capabilities(entry, jobsLabel);

              return (
                <div key={entry.pluginId} className={styles.row}>
                  <UIStatusMark
                    tone={isValid === undefined ? 'default' : isValid ? 'success' : 'error'}
                    ariaLabel={statusLabel}
                    title={statusLabel}
                  />
                  <div className={styles.identity}>
                    <UITooltip title={entry.pluginId}>
                      <span className={styles.name}>
                        {name}
                      </span>
                    </UITooltip>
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
              <UIButton
                variant="text"
                size="sm"
                className={styles.toggleButton}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded
                  ? t('dashboard.plugins.showLess', undefined, 'Show less')
                  : t('dashboard.plugins.showAll', { count: sortedManifests.length }, `Show all (${sortedManifests.length})`)}
              </UIButton>
            ) : (
              <span />
            )}
            <Link to="/marketplace" className={styles.footerLink}>
              <UIIcon name="store" size="xs" />
              <span>{t('dashboard.plugins.viewInMarketplace', undefined, 'View in Marketplace')}</span>
            </Link>
          </footer>
        </>
      )}
    </UICard>
  );
}
