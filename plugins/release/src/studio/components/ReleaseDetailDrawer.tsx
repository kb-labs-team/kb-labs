/**
 * Release reading drawer — formatted product changelog first, safe actions,
 * and progressive disclosure (Tier 4) for raw IDs, SHAs, packages, and CLI snippets.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICodeBlock,
  UIDrawer,
  UIEmptyState,
  UIIcon,
  UIKeyValueList,
  UIMarkdownViewer,
  UISegmented,
  UISkeletonDetail,
  UISkeletonKeyValue,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  formatShortSha,
  useData,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  HistoryChangelogResponse,
  HistoryPlanResponse,
  HistoryReportResponse,
  PackageVersion,
} from '../../contracts/index.js';
import {
  buildInspectCliCommand,
  channelSemanticVariant,
  formatReleaseDuration,
  formatVersionDisplay,
  parseChangelogGroups,
  type ChangelogGroup,
  type TimelineEntry,
} from './release-ui-logic';

type ReaderMode = 'summary' | 'markdown';

export interface ReleaseDetailDrawerProps {
  entry: TimelineEntry | null;
  open: boolean;
  onClose: () => void;
  onPromoteVersion?: (version: string) => void;
}

const GROUP_LABEL_KEY: Record<ChangelogGroup['kind'], string> = {
  breaking: 'timeline.group.breaking',
  new: 'timeline.group.new',
  fixes: 'timeline.group.fixes',
  other: 'timeline.group.other',
};

const GROUP_FALLBACK: Record<ChangelogGroup['kind'], string> = {
  breaking: 'Breaking changes',
  new: 'New',
  fixes: 'Fixes',
  other: 'Other changes',
};

export function ReleaseDetailDrawer({
  entry,
  open,
  onClose,
  onPromoteVersion,
}: ReleaseDetailDrawerProps) {
  const { t, locale } = usePluginI18n('@kb-labs/release');
  const [readerMode, setReaderMode] = React.useState<ReaderMode>('summary');

  React.useEffect(() => {
    setReaderMode('summary');
  }, [entry?.id]);

  const hasLocalHistory = Boolean(entry && !entry.id.startsWith('version-'));
  const base = entry && hasLocalHistory
    ? `/v1/plugins/release/history/${encodeURIComponent(entry.scope)}/${encodeURIComponent(entry.id)}`
    : '';

  const {
    data: changelogData,
    isLoading: changelogLoading,
    error: changelogError,
  } = useData<HistoryChangelogResponse>(base ? `${base}/changelog` : '', {
    enabled: Boolean(open && entry && base),
  });

  const { data: reportData, isLoading: reportLoading } = useData<HistoryReportResponse>(
    base ? `${base}/report` : '',
    { enabled: Boolean(open && entry && base) },
  );

  const { data: planData, isLoading: planLoading } = useData<HistoryPlanResponse>(
    base ? `${base}/plan` : '',
    { enabled: Boolean(open && entry && base) },
  );

  const parsed = React.useMemo(
    () => parseChangelogGroups(changelogData?.markdown),
    [changelogData?.markdown],
  );

  const hasVersion = Boolean(entry?.version);
  const displayVersion = entry?.version
    ? formatVersionDisplay(entry.version)
    : t('timeline.unversioned', undefined, 'Release');
  const drawerTitle = hasVersion
    ? t('drawer.title', { version: displayVersion }, `Release ${displayVersion}`)
    : displayVersion;

  const canPromote = Boolean(
    entry?.matchedVersion &&
      entry.matchedVersion.channel !== 'stable' &&
      onPromoteVersion,
  );

  const packageColumns: UITableColumn<PackageVersion>[] = [
    {
      key: 'name',
      title: t('common.package', undefined, 'Package'),
      dataIndex: 'name',
      ellipsis: true,
      render: (name: string) => <span className="kb-rel-mono">{name}</span>,
    },
    {
      key: 'version',
      title: t('common.next', undefined, 'Next'),
      dataIndex: 'nextVersion',
      width: 150,
      render: (nextVersion: string, row) => (
        <span className="kb-rel-mono">
          {row.currentVersion ? `${row.currentVersion} → ${nextVersion}` : nextVersion}
        </span>
      ),
    },
    {
      key: 'bump',
      title: t('common.bump', undefined, 'Bump'),
      dataIndex: 'bump',
      width: 90,
      render: (bump: string) => (
        <UITag
          variant={bump === 'major' ? 'error' : bump === 'minor' ? 'warning' : 'default'}
        >
          {bump}
        </UITag>
      ),
    },
  ];

  const techItems = React.useMemo(() => {
    if (!entry) {
      return [];
    }
    const items: Array<{
      key: string;
      label: string;
      value: React.ReactNode;
      mono?: boolean;
      copyText?: string;
      span?: 1 | 2;
    }> = [
      {
        key: 'releaseId',
        label: t('drawer.tech.releaseId', undefined, 'Release ID'),
        value: entry.id,
        mono: true,
        copyText: entry.id,
      },
      {
        key: 'scope',
        label: t('common.scope', undefined, 'Scope'),
        value: entry.scope || reportData?.report?.scope || planData?.plan?.scope || '—',
      },
      {
        key: 'stage',
        label: t('drawer.tech.stage', undefined, 'Stage'),
        value: (() => {
          const stage = reportData?.report?.stage ?? entry.stage;
          return t(`drawer.stage.${stage}`, undefined, stage);
        })(),
      },
    ];

    if (reportData?.report?.result?.timingMs !== undefined && reportData?.report?.result?.timingMs !== null) {
      items.push({
        key: 'duration',
        label: t('drawer.tech.duration', undefined, 'Duration'),
        value: formatReleaseDuration(reportData.report.result.timingMs, locale),
      });
    }

    if (planData?.plan?.strategy) {
      items.push({
        key: 'strategy',
        label: t('drawer.tech.strategy', undefined, 'Strategy'),
        value: t(`drawer.strategy.${planData.plan.strategy}`, undefined, planData.plan.strategy),
      });
    }

    if (planData?.plan) {
      items.push({
        key: 'rollback',
        label: t('drawer.tech.rollback', undefined, 'Rollback'),
        value: planData.plan.rollbackEnabled
          ? t('history.plan.rollbackEnabled', undefined, 'Enabled')
          : t('history.plan.rollbackDisabled', undefined, 'Disabled'),
      });
    }

    if (entry.commitSha) {
      items.push({
        key: 'commit',
        label: t('drawer.tech.commit', undefined, 'Commit SHA'),
        value: formatShortSha(entry.commitSha, 7),
        mono: true,
        copyText: entry.commitSha,
      });
    }

    if (entry.npmDistTag) {
      items.push({
        key: 'distTag',
        label: t('drawer.tech.distTag', undefined, 'npm dist-tag'),
        value: entry.npmDistTag,
        mono: true,
      });
    }

    if (entry.workflowRunId) {
      items.push({
        key: 'runId',
        label: t('drawer.tech.runId', undefined, 'Workflow run ID'),
        value: entry.workflowRunId,
        mono: true,
        copyText: entry.workflowRunId,
      });
    }

    return items;
  }, [entry, reportData, planData, t, locale]);

  return (
    <UIDrawer
      open={open && Boolean(entry)}
      onClose={onClose}
      placement="right"
      width={560}
      rootClassName="kb-rel-drawer-clamped"
      className="kb-rel-drawer-surface"
      style={{ backgroundColor: 'var(--bg-secondary)', opacity: 1 }}
      styles={{
        mask: { background: 'rgba(9, 10, 14, 0.45)' },
        wrapper: { background: 'var(--bg-secondary)' },
        content: { background: 'var(--bg-secondary)' },
        header: { background: 'var(--bg-secondary)' },
        body: { background: 'var(--bg-secondary)' },
      }}
      mobileBottomSheet
      snapPoints={[0.72, 0.94]}
      title={drawerTitle}
    >
      {entry && (
        <div className="kb-rel-drawer-body">
          <div className="kb-rel-drawer-meta">
            <UIStatusMark
              tone={entry.success ? 'success' : 'error'}
              label={
                entry.success
                  ? t('status.success', undefined, 'Published')
                  : t('status.failed', undefined, 'Failed')
              }
            />
            {entry.channel && (
              <UITag variant={channelSemanticVariant(entry.channel)}>
                {entry.channel === 'stable' ? 'Stable' : entry.channel === 'canary' ? 'Canary' : entry.channel}
              </UITag>
            )}
            {parsed.compatibility === 'breaking-migration' && (
              <UITag variant="warning">
                {t('timeline.compat.breaking', undefined, 'Breaking changes')}
              </UITag>
            )}
            {parsed.compatibility === 'compatible' && (
              <UITag variant="default">
                {t('timeline.compat.compatible', undefined, 'Compatible')}
              </UITag>
            )}
            <UITimestamp value={entry.timestamp} mode="datetime" />
            <span>
              {t(
                'timeline.packagesCount',
                { count: entry.packages.length },
                '{count, plural, =0 {0 packages} one {# package} other {# packages}}',
              )}
            </span>
          </div>

          <section className="kb-rel-drawer-section">
            <div className="kb-rel-drawer-section-header">
              <span className="kb-rel-changelog-heading">
                {t('history.tab.changelog', undefined, 'Changelog')}
              </span>
              {changelogData?.markdown && parsed.groups.length > 0 && (
                <UISegmented
                  size="small"
                  value={readerMode}
                  onChange={(val) => setReaderMode(val as ReaderMode)}
                  options={[
                    { label: t('drawer.viewMode.summary', undefined, 'Highlights'), value: 'summary' },
                    { label: t('drawer.viewMode.markdown', undefined, 'Full notes'), value: 'markdown' },
                  ]}
                />
              )}
            </div>

            {changelogLoading ? (
              <UISkeletonDetail variant="document" />
            ) : changelogError ? (
              <UIAlert
                variant="error"
                showIcon
                message={t('drawer.changelogError', undefined, 'Could not load changelog')}
                description={formatErrorMessage(changelogError)}
              />
            ) : !changelogData?.markdown ? (
              <UIEmptyState
                description={t('timeline.noChangelog', undefined, 'No changelog was recorded for this release.')}
              />
            ) : readerMode === 'summary' && parsed.groups.length > 0 ? (
              <div className="kb-rel-changelog-groups">
                {parsed.groups.map((group) => (
                  <div key={group.kind} className="kb-rel-changelog-group">
                    <span
                      className={`kb-rel-changelog-heading${group.kind === 'breaking' ? ' kb-rel-changelog-heading--breaking' : ''}`}
                    >
                      {t(GROUP_LABEL_KEY[group.kind], undefined, GROUP_FALLBACK[group.kind])}
                    </span>
                    <ul className="kb-rel-changelog-list">
                      {group.items.map((item, idx) => (
                        <li key={`${group.kind}-${idx}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : (
              <UIMarkdownViewer content={changelogData.markdown} />
            )}
          </section>

          {(canPromote || entry.githubReleaseUrl || entry.workflowRunUrl) && (
            <div className="kb-rel-drawer-actions">
              {canPromote && entry.matchedVersion && (
                <UIButton
                  variant="primary"
                  onClick={() => onPromoteVersion?.(entry.matchedVersion!.version)}
                >
                  {t('drawer.promote', undefined, 'Promote to Stable')}
                </UIButton>
              )}
              {entry.githubReleaseUrl && (
                <a
                  href={entry.githubReleaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="kb-rel-link"
                >
                  <UIIcon name="external-link" size="xs" />
                  <span>{t('drawer.openRelease', undefined, 'GitHub Release')}</span>
                </a>
              )}
              {entry.workflowRunUrl && (
                <a
                  href={entry.workflowRunUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="kb-rel-link"
                >
                  <UIIcon name="external-link" size="xs" />
                  <span>{t('drawer.openRun', undefined, 'Workflow run')}</span>
                </a>
              )}
            </div>
          )}

          {/* Tier 4: Progressive disclosure — raw technical metadata tucked away */}
          <div className="kb-rel-disclosure">
            <UIAccordion
              ghost
              size="small"
              items={[
                {
                  key: 'tech',
                  label: t('drawer.tech.title', undefined, 'Technical details'),
                  children: (
                    <div className="kb-rel-drawer-body">
                      {reportLoading && !reportData ? (
                        <UISkeletonKeyValue rows={3} bordered={false} />
                      ) : (
                        <UIKeyValueList columns={2} items={techItems} />
                      )}

                      {planLoading && !planData ? (
                        <UISkeletonKeyValue rows={3} bordered={false} />
                      ) : planData?.plan?.packages && planData.plan.packages.length > 0 ? (
                        <div className="kb-rel-drawer-section">
                          <span className="kb-rel-changelog-heading">
                            {t('drawer.tech.packages', undefined, 'Packages in release')}
                          </span>
                          <UITable<PackageVersion>
                            rowKey="name"
                            size="small"
                            columns={packageColumns}
                            dataSource={planData.plan.packages}
                            pagination={planData.plan.packages.length > 8 ? { pageSize: 8 } : false}
                            scroll={{ x: 'max-content' }}
                            mobileCardRender={(pkg) => (
                              <div className="kb-rel-mobile-card">
                                <div className="kb-rel-mobile-card-top">
                                  <span className="kb-rel-mono">{pkg.name}</span>
                                  <UITag variant={pkg.bump === 'major' ? 'error' : pkg.bump === 'minor' ? 'warning' : 'default'}>
                                    {pkg.bump}
                                  </UITag>
                                </div>
                                <span className="kb-rel-mono">
                                  {pkg.currentVersion ? `${pkg.currentVersion} → ${pkg.nextVersion}` : pkg.nextVersion}
                                </span>
                              </div>
                            )}
                          />
                        </div>
                      ) : null}

                      <UICodeBlock
                        title={t('drawer.tech.cliTitle', undefined, 'CLI command')}
                        language="bash"
                        code={buildInspectCliCommand(entry)}
                      />
                    </div>
                  ),
                },
              ]}
            />
          </div>
        </div>
      )}
    </UIDrawer>
  );
}
