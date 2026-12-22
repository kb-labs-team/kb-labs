import {
  UIAlert,
  UIButton,
  UIIcon,
  UIKeyValueList,
  UITag,
  UIText,
  UITypographyText,
  type UIKeyValueItem,
} from '@kb-labs/studio-ui-kit';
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

const shortDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function formatBuiltDate(timestamp: string): string {
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : shortDateFormat.format(parsed);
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
  const { manifest } = plugin;
  const display = manifest.display;
  const sourceLabel = typeof plugin.source === 'string' ? plugin.source : plugin.source?.kind;
  const cliCount = manifest.cli?.commands?.length ?? 0;
  const restCount = manifest.rest?.routes?.length ?? 0;
  const workflowCount = manifest.workflows?.handlers?.length ?? 0;
  const jobCount = manifest.jobs?.handlers?.length ?? 0;

  const capabilityParts = [
    ...(workflowCount > 0 ? [`${workflowCount} ${workflowCount === 1 ? 'workflow' : 'workflows'}`] : []),
    ...(cliCount > 0 ? [`${cliCount} CLI`] : []),
    ...(restCount > 0 ? [`${restCount} REST`] : []),
    ...(jobCount > 0 ? [`${jobCount} ${jobCount === 1 ? 'job' : 'jobs'}`] : []),
  ];

  const safeHomepage = toSafeExternalHttpUrl(display?.homepage);
  const safeRepository = toSafeExternalHttpUrl(display?.repository);
  const visibleTags = (display?.tags ?? []).slice(0, 6);
  const hasLinks = Boolean(display?.homepage || display?.repository);
  const hasFooter = Boolean(plugin.buildTimestamp || onOpenRawManifest);
  const factItems: UIKeyValueItem[] = [
    {
      key: 'status',
      label: 'Status',
      value: (
        <span className={styles.statusInline}>
          <span className={`${styles.statusDot}${installed ? ` ${styles.statusDotInstalled}` : ''}`} />
          <span>{installed ? 'Installed' : 'Available'}</span>
          {sourceLabel && <span className={styles.statusSource}>· {sourceLabel}</span>}
        </span>
      ),
    },
    {
      key: 'id',
      label: 'Plugin ID',
      value: manifest.id,
      mono: true,
      copyText: manifest.id,
    },
    {
      key: 'version',
      label: 'Version',
      value: <UIText variant="body-sm" tabular>{`v${manifest.version}`}</UIText>,
    },
    {
      key: 'author',
      label: 'Author',
      value: display?.author,
      hidden: !display?.author,
    },
    {
      key: 'capabilities',
      label: 'Capabilities',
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
      label: 'Permissions',
      value: manifest.permissions ? (
        onNavigateTab ? (
          <button
            type="button"
            className={styles.factLink}
            onClick={() => onNavigateTab('permissions')}
          >
            Review permissions
          </button>
        ) : (
          'Required'
        )
      ) : (
        <span className={styles.statusSource}>None</span>
      ),
    },
    {
      key: 'platform',
      label: 'Platform',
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
      label: 'Tags',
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
      label: 'Links',
      hidden: !hasLinks,
      value: (
        <div className={styles.factGroup}>
          {display?.homepage && (
            safeHomepage ? (
              <a className={styles.factLink} href={safeHomepage} target="_blank" rel="noopener noreferrer">
                <UIIcon name="GlobalOutlined" size="sm" />
                Homepage
              </a>
            ) : (
              <span className={styles.blockedUrl} data-blocked-url="true">
                <UIIcon name="GlobalOutlined" size="sm" />
                Homepage (blocked unsafe URL)
              </span>
            )
          )}
          {display?.repository && (
            safeRepository ? (
              <a className={styles.factLink} href={safeRepository} target="_blank" rel="noopener noreferrer">
                <UIIcon name="LinkOutlined" size="sm" />
                Repository
              </a>
            ) : (
              <span className={styles.blockedUrl} data-blocked-url="true">
                <UIIcon name="LinkOutlined" size="sm" />
                Repository (blocked unsafe URL)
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
          message={`Manifest validation failed (${plugin.validation.errors.length} error${plugin.validation.errors.length > 1 ? 's' : ''})`}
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
        <section className={styles.readme} aria-label="README">
          <PluginMarkdownContent
            plain
            content={readmeContent}
            loading={readmeLoading}
            error={readmeError}
            emptyText="This plugin has no README.md"
            stripHeader={{ title: display?.name, id: manifest.id }}
          />
        </section>

        <aside className={styles.facts} aria-label="Plugin details">
          <h3 className={styles.factsHeading}>Details</h3>
          <UIKeyValueList layout="horizontal" items={factItems} />

          {hasFooter && (
            <div className={styles.factFooter}>
              {plugin.buildTimestamp && (
                <div className={styles.factMeta}>
                  <span title={new Date(plugin.buildTimestamp).toISOString()}>
                    Built {formatBuiltDate(plugin.buildTimestamp)}
                  </span>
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
                  View manifest JSON
                </UIButton>
              )}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
