import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UIEmptyState,
  UIErrorState,
  UIMetricBand,
  UISkeletonMetricBand,
  UISkeletonTable,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  formatShortSha,
  usePluginI18n,
  type UITableColumn,
} from '@kb-labs/sdk/studio';
import type {
  CiReliabilityOverview,
  QACatalogDefaultScope,
  QAModuleSummary,
  QAOverviewResponse,
} from '../../contracts/index.js';
import {
  buildOverviewMetricItems,
  formatSurfaceTargetLabel,
  isProposalReasonRedundantWithTitle,
  resolveLocalizedModuleLabel,
  resolveTriggerPresentation,
  resolveVerdictPresentation,
  sortModulesByPriority,
  stripRedundantTargetPrefix,
} from '../utils/qa-presentation.js';
import type { QAUrlPatch } from '../utils/url-state.js';
import { CiSloSummaryCard } from './CiSloSummaryCard.js';
import styles from './OverviewView.module.css';

export interface OverviewViewProps {
  data: QAOverviewResponse | undefined;
  ciOverview?: CiReliabilityOverview | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  scope: QACatalogDefaultScope;
  onRetry: () => void;
  onNavigateUrl: (patch: QAUrlPatch) => void;
}

const PREVIEW_MODULE_LIMIT = 6;

export function OverviewView({
  data,
  ciOverview,
  isLoading,
  isError,
  error,
  scope,
  onRetry,
  onNavigateUrl,
}: OverviewViewProps) {
  const { t } = usePluginI18n('@kb-labs/qa');
  const [showAllModules, setShowAllModules] = React.useState(false);

  if (isLoading && !data) {
    return (
      <div className={styles.stack}>
        <UISkeletonMetricBand count={4} />
        <UISkeletonTable rows={6} />
      </div>
    );
  }

  if (isError && !data) {
    return (
      <UIErrorState
        layout="panel"
        title={t('overview.error.title', undefined, 'Could not load QA overview')}
        description={formatErrorMessage(
          error,
          t('overview.error.description', undefined, 'The QA overview endpoint did not respond.'),
        )}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={onRetry}
      />
    );
  }

  if (!data) {
    return null;
  }

  const verdict = resolveVerdictPresentation(data.verdict, data.completeness, data.counts, t);
  const metricItems = buildOverviewMetricItems(data.counts, scope, t);
  const sortedModules = sortModulesByPriority(data.modules);
  const visibleModules = showAllModules
    ? sortedModules
    : sortedModules.slice(0, PREVIEW_MODULE_LIMIT);
  const hasMoreModules = sortedModules.length > PREVIEW_MODULE_LIMIT;
  const pendingPreviews = data.pendingReviews.slice(0, 2);
  const showIncompleteAlert =
    data.completeness === 'incomplete' || data.diagnostics.length > 0;

  const renderProfileProgress = (verified: number, required: number) => {
    if (required <= 0) {
      return (
        <span className={styles.mutedText}>
          {t('overview.modules.notRequired', undefined, 'Not required')}
        </span>
      );
    }
    const allOk = verified >= required;
    return (
      <UIStatusMark
        tone={allOk ? 'success' : 'error'}
        label={`${verified} / ${required}`}
      />
    );
  };

  const renderModuleAttention = (mod: QAModuleSummary) => {
    if (mod.blockerCases === 0 && mod.unmappedSurfaces === 0) {
      if (mod.inReleaseCases === 0) {
        return (
          <span className={styles.mutedText}>
            {t('overview.modules.noReleaseCases', undefined, 'Outside release')}
          </span>
        );
      }
      return (
        <span className={styles.mutedText}>
          {t('overview.modules.allVerified', undefined, 'All verified')}
        </span>
      );
    }
    return (
      <span className={styles.attentionTags}>
        {mod.blockerCases > 0 && (
          <UITag variant="error">
            {t(
              'overview.modules.blockersTag',
              { count: mod.blockerCases },
              '{count, plural, one {# blocker} other {# blockers}}',
            )}
          </UITag>
        )}
        {mod.unmappedSurfaces > 0 && (
          <UITag variant="warning">
            {t(
              'overview.modules.unmappedTag',
              { count: mod.unmappedSurfaces },
              '{count, plural, one {# unmapped} other {# unmapped}}',
            )}
          </UITag>
        )}
      </span>
    );
  };

  const columns: UITableColumn<QAModuleSummary>[] = [
    {
      key: 'module',
      title: t('overview.modules.col.module', undefined, 'Module'),
      render: (_val, record) => {
        const activeCount = Math.max(0, record.totalCases - record.archivedCases);
        return (
          <div className={styles.moduleCell}>
            <span className={styles.modulePrimary}>
              {resolveLocalizedModuleLabel(record.id || record.label, t)}
            </span>
            <span className={styles.moduleSecondary}>
              {record.archivedCases > 0
                ? t(
                    'overview.modules.casesMetaWithArchived',
                    { active: activeCount, archived: record.archivedCases },
                    '{active} active · {archived} archived',
                  )
                : t(
                    'overview.modules.casesMeta',
                    { total: record.totalCases },
                    '{total, plural, =0 {0 cases} one {# case} other {# cases}}',
                  )}
            </span>
          </div>
        );
      },
    },
    {
      key: 'inRelease',
      title: t('overview.modules.col.inRelease', undefined, 'In release'),
      align: 'right',
      width: 120,
      render: (_val, record) => (
        <span className={styles.numericCell}>
          {`${record.verifiedReleaseCases} / ${record.inReleaseCases}`}
        </span>
      ),
    },
    {
      key: 'local',
      title: t('overview.modules.col.local', undefined, 'Local'),
      width: 140,
      render: (_val, record) =>
        renderProfileProgress(record.localVerifiedSteps, record.localRequiredSteps),
    },
    {
      key: 'secured',
      title: t('overview.modules.col.secured', undefined, 'Secured'),
      width: 140,
      render: (_val, record) =>
        renderProfileProgress(record.securedVerifiedSteps, record.securedRequiredSteps),
    },
    {
      key: 'attention',
      title: t('overview.modules.col.attention', undefined, 'Attention'),
      width: 220,
      render: (_val, record) => renderModuleAttention(record),
    },
  ];

  return (
    <div className={styles.stack}>
      <UICard>
        <div className={styles.verdictRow}>
          <div className={styles.verdictLead}>
            <UIStatusMark tone={verdict.tone} label={verdict.label} />
          </div>
          <div className={styles.verdictMeta}>
            {data.sourceRevision && (
              <>
                <span className={styles.monoSha} title={data.sourceRevision}>
                  {formatShortSha(data.sourceRevision)}
                </span>
                <span className={styles.metaDot} aria-hidden="true">·</span>
              </>
            )}
            <UITimestamp value={data.generatedAt} mode="relative" />
          </div>
        </div>
        <UIMetricBand items={metricItems} />
      </UICard>

      {pendingPreviews.length > 0 && (
        <UICard
          title={t('overview.pending.title', undefined, 'Waiting for review')}
          extra={
            <UIButton
              variant="link"
              size="sm"
              onClick={() => onNavigateUrl({ tab: 'review', proposal: null })}
            >
              {t(
                'overview.pending.viewAll',
                { count: data.counts.pendingProposals },
                'View all ({count}) →',
              )}
            </UIButton>
          }
        >
          <div className={styles.reviewList}>
            {pendingPreviews.map((item) => {
              const triggerInfo = resolveTriggerPresentation(item.trigger, t);
              const moduleLabel = resolveLocalizedModuleLabel(item.module, t);
              const targetLabel =
                item.caseId ??
                (item.surfaceId ? formatSurfaceTargetLabel(item.surfaceId) : moduleLabel);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={styles.reviewRow}
                  onClick={() => onNavigateUrl({ tab: 'review', proposal: item.id })}
                >
                  <div className={styles.reviewMain}>
                    <div className={styles.reviewTitleLine}>
                      <span className={styles.reviewTarget}>{targetLabel}</span>
                      {(() => {
                        const stripped = stripRedundantTargetPrefix(
                          item.title,
                          item.caseId,
                          item.surfaceId,
                        );
                        return !isProposalReasonRedundantWithTitle(stripped, targetLabel) ? (
                          <span className={styles.reviewTitle}>{stripped}</span>
                        ) : null;
                      })()}
                    </div>
                    <div className={styles.reviewSub}>
                      <span>{moduleLabel}</span>
                      <span className={styles.metaDot} aria-hidden="true">·</span>
                      <span>{triggerInfo.label}</span>
                      <span className={styles.metaDot} aria-hidden="true">·</span>
                      <UITimestamp value={item.createdAt} mode="relative" />
                    </div>
                  </div>
                  <span className={styles.reviewAction}>
                    {t('overview.pending.reviewAction', undefined, 'Review →')}
                  </span>
                </button>
              );
            })}
          </div>
        </UICard>
      )}

      {showIncompleteAlert && (
        <UIAlert
          variant="warning"
          showIcon
          title={t('overview.incomplete.title', undefined, 'Catalog index is incomplete')}
          message={t(
            'overview.incomplete.description',
            undefined,
            'One or more scenario files could not be parsed cleanly. Release readiness fails closed until diagnostics are resolved.',
          )}
          description={
            data.diagnostics.length > 0 ? (
              <ul className={styles.diagnosticList}>
                {data.diagnostics.slice(0, 3).map((diag, index) => (
                  <li key={`${diag.file}:${diag.line}:${index}`}>
                    <span className={styles.diagnosticPath}>
                      {`${diag.file}:${diag.line}`}
                    </span>
                    {` — ${diag.message}`}
                  </li>
                ))}
              </ul>
            ) : undefined
          }
        />
      )}

      <UICard
        title={t('overview.modules.title', undefined, 'Coverage by module')}
        subtitle={t(
          'overview.modules.subtitle',
          undefined,
          'Priority-ordered by release blockers and unmapped surfaces',
        )}
        extra={
          <UIButton
            variant="link"
            size="sm"
            onClick={() => onNavigateUrl({ tab: 'cases', module: null, slice: null })}
          >
            {t('overview.modules.openCatalog', undefined, 'Open catalog →')}
          </UIButton>
        }
        footer={
          hasMoreModules ? (
            <div className={styles.cardFooter}>
              <UIButton
                variant="text"
                size="sm"
                onClick={() => setShowAllModules((prev) => !prev)}
              >
                {showAllModules
                  ? t('overview.modules.showLess', undefined, 'Show top 6')
                  : t(
                      'overview.modules.showAll',
                      { count: sortedModules.length },
                      'Show all ({count})',
                    )}
              </UIButton>
              <UIButton
                variant="link"
                size="sm"
                onClick={() => onNavigateUrl({ tab: 'cases', module: null, slice: null })}
              >
                {t('overview.modules.openCatalog', undefined, 'Open catalog →')}
              </UIButton>
            </div>
          ) : undefined
        }
      >
        {sortedModules.length === 0 ? (
          <UIEmptyState
            compact
            title={t('overview.modules.emptyTitle', undefined, 'No product cases found')}
            description={t(
              'overview.modules.emptyDescription',
              undefined,
              'Add scenario files under docs/qa/scenarios to track module coverage and release obligations.',
            )}
          />
        ) : (
          <UITable<QAModuleSummary>
            ariaLabel={t('overview.modules.title', undefined, 'Coverage by module')}
            columns={columns}
            dataSource={visibleModules}
            rowKey="id"
            pagination={false}
            scroll={{ x: 'max-content' }}
            onRow={(record) => ({
              onClick: () =>
                onNavigateUrl({
                  tab: 'cases',
                  module: record.id,
                  slice: record.blockerCases > 0 ? 'blockers' : 'all',
                }),
            })}
            mobileCardRender={(record) => (
              <div className={styles.mobileModuleRow}>
                <div className={styles.mobileModuleHead}>
                  <span className={styles.modulePrimary}>
                    {resolveLocalizedModuleLabel(record.id || record.label, t)}
                  </span>
                  {renderModuleAttention(record)}
                </div>
                <div className={styles.mobileModuleStats}>
                  <span>
                    {`${t('overview.modules.col.inRelease', undefined, 'In release')}: ${record.verifiedReleaseCases}/${record.inReleaseCases}`}
                  </span>
                  <span>
                    {`${t('overview.modules.col.local', undefined, 'Local')}: ${record.localVerifiedSteps}/${record.localRequiredSteps}`}
                  </span>
                  <span>
                    {`${t('overview.modules.col.secured', undefined, 'Secured')}: ${record.securedVerifiedSteps}/${record.securedRequiredSteps}`}
                  </span>
                </div>
              </div>
            )}
          />
        )}
      </UICard>

      {ciOverview?.slo && <CiSloSummaryCard slo={ciOverview.slo} />}
    </div>
  );
}
