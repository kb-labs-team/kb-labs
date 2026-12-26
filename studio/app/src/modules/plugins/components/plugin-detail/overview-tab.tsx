import {
  UIAlert,
  UIButton,
  UIIcon,
  UIKeyValueList,
  UITag,
  UIText,
  UITypographyText,
  type UIKeyValueItem,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { PluginManifestEntry } from '@kb-labs/studio-data-client';
import { PluginMarkdownContent } from './plugin-markdown-content';
import { toSafeExternalHttpUrl } from './plugin-status-strip';
import styles from '../marketplace-detail.module.css';

export interface OverviewTabProps {
  plugin: PluginManifestEntry;
  readmeContent: string | null;
  readmeLoading: boolean;
  readmeError: string | null;
  installed?: boolean;
  onOpenRawManifest?: () => void;
  onNavigateTab?: (tab: 'capabilities' | 'permissions' | 'changelog') => void;
}

function formatBuiltDate(timestamp: string, locale: string): string {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) { return timestamp; }
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(parsed);
}

export function OverviewTab({
  plugin,
  readmeContent,
  readmeLoading,
  readmeError,
  installed = false,
  onOpenRawManifest,
  onNavigateTab,
}: OverviewTabProps) {
  const { locale, t } = useLocale();
  const { manifest } = plugin;
  const display = manifest.display;
  const sourceLabel = typeof plugin.source === 'string' ? plugin.source : plugin.source?.kind;
  const cliCount = manifest.cli?.commands?.length ?? 0;
  const restCount = manifest.rest?.routes?.length ?? 0;
  const workflowCount = manifest.workflows?.handlers?.length ?? 0;
  const jobCount = manifest.jobs?.handlers?.length ?? 0;

  const capabilityParts = [
    ...(workflowCount > 0 ? [t('plugins.capabilities.capabilityWorkflows', { count: workflowCount }, '{count, plural, one {# workflow} other {# workflows}}')] : []),
    ...(cliCount > 0 ? [t('plugins.capabilities.capabilityCli', { count: cliCount }, '{count} CLI')] : []),
    ...(restCount > 0 ? [t('plugins.capabilities.capabilityRest', { count: restCount }, '{count} REST')] : []),
    ...(jobCount > 0 ? [t('plugins.capabilities.capabilityJobs', { count: jobCount }, '{count, plural, one {# job} other {# jobs}}')] : []),
  ];

  const safeHomepage = toSafeExternalHttpUrl(display?.homepage);
  const safeRepository = toSafeExternalHttpUrl(display?.repository);
  const visibleTags = (display?.tags ?? []).slice(0, 6);
  const hasLinks = Boolean(display?.homepage || display?.repository);
  const hasFooter = Boolean(plugin.buildTimestamp || onOpenRawManifest);
  const factItems: UIKeyValueItem[] = [
    {
      key: 'status',
      label: t('plugins.detail.status', undefined, 'Status'),
      value: (
        <span className={styles.statusInline}>
          <span className={`${styles.statusDot}${installed ? ` ${styles.statusDotInstalled}` : ''}`} />
          <span>{installed ? t('plugins.detail.statusInstalled', undefined, 'Installed') : t('plugins.detail.statusAvailable', undefined, 'Available')}</span>
          {sourceLabel && <span className={styles.statusSource}>· {sourceLabel}</span>}
        </span>
      ),
    },
    {
      key: 'id',
      label: t('plugins.detail.pluginId', undefined, 'Plugin ID'),
      value: manifest.id,
      mono: true,
      copyText: manifest.id,
    },
    {
      key: 'version',
      label: t('plugins.common.version', undefined, 'Version'),
      value: <UIText variant="body-sm" tabular>{`v${manifest.version}`}</UIText>,
    },
    {
      key: 'author',
      label: t('plugins.common.author', undefined, 'Author'),
      value: display?.author,
      hidden: !display?.author,
    },
    {
      key: 'capabilities',
      label: t('plugins.common.capabilities', undefined, 'Capabilities'),
      hidden: capabilityParts.length === 0,
      value: (
        <div className={styles.factGroup}>
          {capabilityParts.map((label) =>
            onNavigateTab ? (
              <button
                key={label}
                type="button"
                className={styles.factLink}
                onClick={() => onNavigateTab('capabilities')}
              >
                {label}
              </button>
            ) : (
              <span key={label}>{label}</span>
            ),
          )}
        </div>
      ),
    },
    {
      key: 'permissions',
      label: t('plugins.common.permissions', undefined, 'Permissions'),
      value: manifest.permissions ? (
        onNavigateTab ? (
          <button
            type="button"
            className={styles.factLink}
            onClick={() => onNavigateTab('permissions')}
          >
            {t('plugins.detail.reviewPermissions', undefined, 'Review permissions')}
          </button>
        ) : (
          t('plugins.common.required', undefined, 'Required')
        )
      ) : (
        <span className={styles.statusSource}>{t('plugins.common.none', undefined, 'None')}</span>
      ),
    },
    {
      key: 'platform',
      label: t('plugins.common.platform', undefined, 'Platform'),
      hidden: !(manifest.platform?.requires && manifest.platform.requires.length > 0),
      value: (
        <div className={styles.tagList}>
          {(manifest.platform?.requires ?? []).map((req) => (
            <UITag key={req}>{req}</UITag>
          ))}
        </div>
      ),
    },
    {
      key: 'tags',
      label: t('plugins.common.tags', undefined, 'Tags'),
      hidden: visibleTags.length === 0,
      value: (
        <div className={styles.tagList}>
          {visibleTags.map((tag, idx) => (
            <UITag key={typeof tag === 'string' ? tag : `tag-${idx}`}>
              {typeof tag === 'string' ? tag : JSON.stringify(tag)}
            </UITag>
          ))}
        </div>
      ),
    },
    {
      key: 'links',
      label: t('plugins.common.links', undefined, 'Links'),
      hidden: !hasLinks,
      value: (
        <div className={styles.factGroup}>
          {display?.homepage && (
            safeHomepage ? (
              <a className={styles.factLink} href={safeHomepage} target="_blank" rel="noopener noreferrer">
                <UIIcon name="GlobalOutlined" size="sm" />
                {t('plugins.common.homepage', undefined, 'Homepage')}
              </a>
            ) : (
              <span className={styles.blockedUrl} data-blocked-url="true">
                <UIIcon name="GlobalOutlined" size="sm" />
                {t('plugins.detail.homepageBlocked', undefined, 'Homepage (blocked unsafe URL)')}
              </span>
            )
          )}
          {display?.repository && (
            safeRepository ? (
              <a className={styles.factLink} href={safeRepository} target="_blank" rel="noopener noreferrer">
                <UIIcon name="LinkOutlined" size="sm" />
                {t('plugins.common.repository', undefined, 'Repository')}
              </a>
            ) : (
              <span className={styles.blockedUrl} data-blocked-url="true">
                <UIIcon name="LinkOutlined" size="sm" />
                {t('plugins.detail.repositoryBlocked', undefined, 'Repository (blocked unsafe URL)')}
              </span>
            )
          )}
        </div>
      ),
    },
  ];

  return (
    <div>
      {plugin.validation && !plugin.validation.valid && (
        <UIAlert
          variant="error"
          icon={<UIIcon name="CloseCircleOutlined" />}
          message={t('plugins.detail.validationFailed', { count: plugin.validation.errors.length }, 'Manifest validation failed ({count, plural, one {# error} other {# errors}})')}
          description={
            <ul style={{ margin: '8px 0 0', paddingLeft: 20 }}>
              {plugin.validation.errors.map((error, idx) => (
                <li key={idx} style={{ marginBottom: 4 }}>
                  <UITypographyText code style={{ fontSize: 12 }}>{error}</UITypographyText>
                </li>
              ))}
            </ul>
          }
          showIcon
          style={{ marginBottom: 20 }}
        />
      )}

      <div className={styles.overview}>
        <section className={styles.readme} aria-label={t('plugins.detail.readmeAria', undefined, 'README')}>
          <PluginMarkdownContent
            plain
            content={readmeContent}
            loading={readmeLoading}
            error={readmeError}
            emptyText={t('plugins.detail.noReadmeFile', undefined, 'This plugin has no README.md')}
            stripHeader={{ title: display?.name, id: manifest.id }}
          />
        </section>

        <aside className={styles.facts} aria-label={t('plugins.detail.pluginDetailsAria', undefined, 'Plugin details')}>
          <h3 className={styles.factsHeading}>{t('plugins.common.details', undefined, 'Details')}</h3>
          <UIKeyValueList layout="horizontal" items={factItems} />

          {hasFooter && (
            <div className={styles.factFooter}>
              {plugin.buildTimestamp && (
                <div className={styles.factMeta}>
                  <UITooltip title={new Date(plugin.buildTimestamp).toISOString()}>
                    <span>
                      {t('plugins.detail.builtOn', { date: formatBuiltDate(plugin.buildTimestamp, locale) }, 'Built {date}')}
                    </span>
                  </UITooltip>
                </div>
              )}
              {onOpenRawManifest && (
                <UIButton
                  variant="text"
                  size="small"
                  icon={<UIIcon name="CodeOutlined" size="sm" />}
                  onClick={onOpenRawManifest}
                  style={{ paddingInline: 0, color: 'var(--text-secondary)' }}
                >
                  {t('plugins.detail.viewManifestJson', undefined, 'View manifest JSON')}
                </UIButton>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
