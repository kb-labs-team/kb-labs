/**
 * Release Execution inspection drawer — shows attempt-level recovery history
 * (preserving attempt #1 failure and attempt #2 recovery distinctly), event log,
 * redacted failure summary, and Tier-4 collapsed technical metadata.
 */

import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UICodeBlock,
  UIDrawer,
  UIEmptyState,
  UIIcon,
  UIKeyValueList,
  UIStatusMark,
  UITag,
  UITimestamp,
  formatShortSha,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { ReliabilityExecutionDetail } from '../../contracts/schema/reliability.schema.js';
import {
  buildReliabilityCliCommand,
  failureClassTagVariant,
  formatAttemptRunUrl,
  localizeReliabilityEvent,
  outcomeTone,
} from './reliability-logic';
import { formatReleaseDuration, formatVersionDisplay } from './release-ui-logic';

export interface ReleaseExecutionDrawerProps {
  execution: ReliabilityExecutionDetail | null;
  open: boolean;
  onClose: () => void;
}

export function ReleaseExecutionDrawer({
  execution,
  open,
  onClose,
}: ReleaseExecutionDrawerProps) {
  const { t, locale } = usePluginI18n('@kb-labs/release');

  const outcomeLabel = (outcome: ReliabilityExecutionDetail['finalOutcome']) => {
    const fallbacks: Record<ReliabilityExecutionDetail['finalOutcome'], string> = {
      success: 'Succeeded',
      failure: 'Failed',
      cancelled: 'Cancelled',
      timed_out: 'Timed out',
      skipped: 'Skipped',
      in_progress: 'In progress',
      unknown: 'Unknown',
    };
    return t(`reliability.outcome.${outcome}`, undefined, fallbacks[outcome]);
  };

  const failureClassLabel = (failureClass: NonNullable<ReliabilityExecutionDetail['failureClass']>) => {
    const fallbacks: Record<NonNullable<ReliabilityExecutionDetail['failureClass']>, string> = {
      'package-content': 'Package content',
      'ci-infrastructure': 'CI infrastructure',
      environment: 'Environment',
      'policy-gate': 'Policy gate',
      'suspected-flake': 'Suspected flake',
      'test-harness': 'Test harness',
      unknown: 'Unknown',
    };
    return t(`reliability.failureClass.${failureClass}`, undefined, fallbacks[failureClass]);
  };

  const title = execution
    ? execution.version
      ? t('reliability.drawer.titleVersion', { version: formatVersionDisplay(execution.version) }, `Execution ${formatVersionDisplay(execution.version)}`)
      : t('reliability.drawer.titleRun', { id: execution.externalRunId }, `Execution #${execution.externalRunId}`)
    : '';

  const techItems = React.useMemo(() => {
    if (!execution) {
      return [];
    }
    const items: Array<{
      key: string;
      label: string;
      value: React.ReactNode;
      mono?: boolean;
      copyText?: string;
    }> = [
      {
        key: 'executionId',
        label: t('reliability.drawer.tech.executionId', undefined, 'Execution ID'),
        value: execution.executionId,
        mono: true,
        copyText: execution.executionId,
      },
      {
        key: 'externalRunId',
        label: t('reliability.drawer.tech.runId', undefined, 'Run ID'),
        value: execution.externalRunId,
        mono: true,
        copyText: execution.externalRunId,
      },
      {
        key: 'provider',
        label: t('reliability.drawer.tech.provider', undefined, 'Provider'),
        value: execution.provider,
        mono: true,
      },
      {
        key: 'repo',
        label: t('reliability.drawer.tech.repo', undefined, 'Repository'),
        value: execution.repo,
        mono: true,
      },
      {
        key: 'operation',
        label: t('reliability.col.operation', undefined, 'Operation'),
        value: t(`reliability.operation.${execution.operation}`, undefined, execution.operation),
      },
      {
        key: 'track',
        label: t('reliability.col.track', undefined, 'Track'),
        value: t(`reliability.track.${execution.track}`, undefined, execution.track),
      },
    ];
    if (execution.commitSha) {
      items.push({
        key: 'commitSha',
        label: t('drawer.tech.commit', undefined, 'Commit SHA'),
        value: formatShortSha(execution.commitSha, 7),
        mono: true,
        copyText: execution.commitSha,
      });
    }
    if (execution.workflow) {
      items.push({
        key: 'workflow',
        label: t('reliability.drawer.tech.workflow', undefined, 'Workflow'),
        value: execution.workflow,
      });
    }
    return items;
  }, [execution, t]);

  return (
    <UIDrawer
      open={open && Boolean(execution)}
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
      title={title}
    >
      {execution && (
        <div className="kb-rel-drawer-body">
          <div className="kb-rel-drawer-meta">
            <UIStatusMark
              tone={outcomeTone(execution.finalOutcome)}
              label={outcomeLabel(execution.finalOutcome)}
            />
            {execution.recoveredOnRetry && (
              <UITag variant="info">
                {t('reliability.badge.recovered', undefined, 'Recovered on retry')}
              </UITag>
            )}
            {execution.isRollback && (
              <UITag variant="warning">
                {t('reliability.badge.rollback', undefined, 'Rollback')}
              </UITag>
            )}
            {execution.failureClass && (
              <UITag variant={failureClassTagVariant(execution.failureClass)}>
                {failureClassLabel(execution.failureClass)}
              </UITag>
            )}
            <UITimestamp value={execution.startedAt} mode="datetime" />
            <span>{formatReleaseDuration(execution.durationMs, locale)}</span>
          </div>

          {execution.failureSummary && (
            <UIAlert
              variant={execution.finalOutcome === 'success' ? 'warning' : 'error'}
              showIcon
              message={t('reliability.drawer.failureSummary', undefined, 'Failure summary')}
              description={execution.failureSummary}
            />
          )}

          {/* Attempts timeline — preserves attempt #1 failure and attempt #2 recovery separately */}
          <section className="kb-rel-drawer-section">
            <span className="kb-rel-changelog-heading">
              {t('reliability.drawer.attemptsTitle', undefined, 'Attempts')} ({execution.attemptCount})
            </span>

            {execution.attempts.length === 0 ? (
              <UIEmptyState
                description={t('reliability.drawer.noAttempts', undefined, 'No individual attempt records were captured.')}
              />
            ) : (
              <div className="kb-rel-attempt-list">
                {execution.attempts.map((att) => (
                  <div key={att.attemptId} className="kb-rel-attempt-row">
                    <div className="kb-rel-attempt-top">
                      <div className="kb-rel-attempt-id">
                        <UIStatusMark
                          tone={outcomeTone(att.outcome)}
                          label={t('reliability.drawer.attemptLabel', { num: att.attempt }, `Attempt #${att.attempt}`)}
                        />
                        <UITag variant={att.outcome === 'success' ? 'success' : att.outcome === 'failure' || att.outcome === 'timed_out' ? 'error' : 'default'}>
                          {outcomeLabel(att.outcome)}
                        </UITag>
                        {att.failureClass && (
                          <UITag variant={failureClassTagVariant(att.failureClass)}>
                            {failureClassLabel(att.failureClass)}
                          </UITag>
                        )}
                      </div>
                      <span className="kb-rel-attempt-meta">
                        {formatReleaseDuration(att.durationMs, locale)}
                      </span>
                    </div>
                    {att.failureSummary && (
                      <div className="kb-rel-attempt-summary">{att.failureSummary}</div>
                    )}
                    <div className="kb-rel-attempt-foot">
                      <UITimestamp value={att.startedAt} mode="datetime" />
                      {(() => {
                        const attUrl = formatAttemptRunUrl(att);
                        return attUrl ? (
                          <a href={attUrl} target="_blank" rel="noreferrer" className="kb-rel-link">
                            <UIIcon name="external-link" size="xs" />
                            <span>{t('drawer.openRun', undefined, 'Open in GitHub Actions')}</span>
                          </a>
                        ) : null;
                      })()}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {execution.events.length > 0 && (
            <section className="kb-rel-drawer-section">
              <span className="kb-rel-changelog-heading">
                {t('reliability.drawer.eventsTitle', undefined, 'Events')}
              </span>
              <ul className="kb-rel-event-list">
                {execution.events.map((evt) => (
                  <li key={evt.eventId} className="kb-rel-event-row">
                    <span className="kb-rel-event-time">
                      <UITimestamp value={evt.occurredAt} mode="relative" />
                    </span>
                    <span className="kb-rel-event-summary">{localizeReliabilityEvent(evt, t)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {execution.runUrl && (
            <div className="kb-rel-drawer-actions">
              <a href={execution.runUrl} target="_blank" rel="noreferrer" className="kb-rel-link">
                <UIIcon name="external-link" size="xs" />
                <span>{t('drawer.openRun', undefined, 'Workflow run')}</span>
              </a>
            </div>
          )}

          {/* Tier 4: Technical details */}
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
                      <UIKeyValueList columns={2} items={techItems} />
                      <UICodeBlock
                        title={t('drawer.tech.cliTitle', undefined, 'CLI command')}
                        language="bash"
                        code={buildReliabilityCliCommand(execution)}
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
