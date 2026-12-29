import * as React from 'react';
import {
  MEDIA_QUERIES,
  StudioApiError,
  UIAlert,
  UIButton,
  UICard,
  UIChoiceGroup,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIInput,
  UIMessage,
  UISegmented,
  UISkeletonList,
  UIStatusBadge,
  UIStatusMark,
  UITag,
  UITimestamp,
  containerBreakpoints,
  formatErrorMessage,
  formatShortSha,
  studioFetch,
  useContainerSize,
  useData,
  useKeyboardList,
  useMediaQuery,
  usePermissions,
  usePluginI18n,
  usePluginScope,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import type {
  QADecideProposalInput,
  QADecideProposalResponse,
  QAProposal,
  QAProposalsResponse,
} from '../../contracts/index.js';
import {
  formatSurfaceTargetLabel,
  isProposalReasonRedundantWithTitle,
  resolveDefaultProposalOption,
  resolveLocalizedModuleLabel,
  resolveProposalStatusPresentation,
  resolveQaRestEndpoint,
  resolveTriggerPresentation,
  stripRedundantTargetPrefix,
} from '../utils/qa-presentation.js';
import type { QAUrlPatch } from '../utils/url-state.js';
import styles from './ReviewView.module.css';

export interface ReviewViewProps {
  selectedProposalId: string;
  refreshNonce: number;
  onNavigateUrl: (patch: QAUrlPatch) => void;
  onProposalDecided?: () => void;
}

type QueueFilter = 'pending' | 'decided';

export function ReviewView({
  selectedProposalId,
  refreshNonce,
  onNavigateUrl,
  onProposalDecided,
}: ReviewViewProps) {
  const { t, formatError } = usePluginI18n('@kb-labs/qa');
  const { hasPermission } = usePermissions();
  const projectScope = useProjectScope();
  const pluginScope = usePluginScope();
  const projectId = projectScope ?? pluginScope?.projectId ?? null;
  const canDecide = hasPermission('decide');

  const { ref: containerRef, width: containerWidth } = useContainerSize<HTMLDivElement>();
  const isMobileMedia = useMediaQuery(MEDIA_QUERIES.mobile, false);
  const isInlineMasterDetail =
    containerWidth > 0 ? containerWidth >= containerBreakpoints.sm : !isMobileMedia;

  const [queueFilter, setQueueFilter] = React.useState<QueueFilter>('pending');
  const [selectedOption, setSelectedOption] = React.useState('');
  const [decisionNote, setDecisionNote] = React.useState('');
  const [diffExpanded, setDiffExpanded] = React.useState(true);
  const [decidingAction, setDecidingAction] = React.useState<'accept' | 'defer' | null>(null);
  const [decisionError, setDecisionError] = React.useState<string | null>(null);

  const proposalsQuery = useData<QAProposalsResponse>('/v1/plugins/qa/proposals');

  const refetchProposalsRef = React.useRef(proposalsQuery.refetch);
  refetchProposalsRef.current = proposalsQuery.refetch;

  React.useEffect(() => {
    if (refreshNonce > 0) {
      void refetchProposalsRef.current();
    }
  }, [refreshNonce]);

  const allProposals = proposalsQuery.data?.items ?? [];
  const pendingItems = React.useMemo(
    () => allProposals.filter((p) => p.status === 'pending'),
    [allProposals],
  );
  const decidedItems = React.useMemo(
    () => allProposals.filter((p) => p.status !== 'pending'),
    [allProposals],
  );

  // If deep-linking directly to a decided proposal, switch queue filter automatically
  React.useEffect(() => {
    if (!selectedProposalId || allProposals.length === 0) {
      return;
    }
    const target = allProposals.find((p) => p.id === selectedProposalId);
    if (target) {
      setQueueFilter(target.status === 'pending' ? 'pending' : 'decided');
    }
  }, [selectedProposalId, allProposals]);

  const queueItems = queueFilter === 'pending' ? pendingItems : decidedItems;

  const activeProposal = React.useMemo<QAProposal | null>(() => {
    if (selectedProposalId) {
      const match = allProposals.find((p) => p.id === selectedProposalId);
      if (match) {
        return match;
      }
    }
    if (isInlineMasterDetail && queueItems.length > 0) {
      return queueItems[0] ?? null;
    }
    return null;
  }, [selectedProposalId, allProposals, isInlineMasterDetail, queueItems]);

  React.useEffect(() => {
    if (!activeProposal) {
      setSelectedOption('');
      setDecisionNote('');
      setDecisionError(null);
      return;
    }
    setSelectedOption(resolveDefaultProposalOption(activeProposal));
    setDecisionNote(activeProposal.decisionNote ?? '');
    setDiffExpanded(activeProposal.status === 'pending');
    setDecisionError(null);
  }, [activeProposal?.id, activeProposal?.revision]);

  const activeQueueIndex = React.useMemo(() => {
    if (!activeProposal) {
      return -1;
    }
    return queueItems.findIndex((item) => item.id === activeProposal.id);
  }, [activeProposal, queueItems]);

  const { onKeyDown, getItemProps } = useKeyboardList({
    count: queueItems.length,
    initialIndex: activeQueueIndex,
    vimKeys: true,
    onSelect: (index) => {
      const chosen = queueItems[index];
      if (chosen) {
        onNavigateUrl({ proposal: chosen.id });
      }
    },
  });

  const handleDecide = async (action: 'accept' | 'defer') => {
    if (!activeProposal || decidingAction !== null) {
      return;
    }
    setDecidingAction(action);
    setDecisionError(null);
    try {
      const payload: QADecideProposalInput = {
        action,
        ...(selectedOption ? { selectedOption } : {}),
        ...(decisionNote.trim() ? { note: decisionNote.trim() } : {}),
        expectedRevision: activeProposal.revision,
      };
      const endpoint = resolveQaRestEndpoint(
        projectId,
        `/v1/plugins/qa/proposals/${encodeURIComponent(activeProposal.id)}/decide`,
      );
      await studioFetch<QADecideProposalResponse>(endpoint, {
        method: 'POST',
        headers: {
          'x-kb-studio-browser': '1',
        },
        body: JSON.stringify(payload),
      });

      void UIMessage.success(
        action === 'accept'
          ? t('review.acceptedToast', undefined, 'Proposal accepted and receipt recorded.')
          : t('review.deferredToast', undefined, 'Proposal deferred.'),
      );
      await proposalsQuery.refetch();
      onProposalDecided?.();
      if (!isInlineMasterDetail) {
        onNavigateUrl({ proposal: null });
      }
    } catch (err) {
      if (err instanceof StudioApiError && err.code) {
        const localized = formatError(err.code, undefined, {
          message: err.message,
          hint: err.hint,
        });
        setDecisionError(
          [localized.message ?? err.message, localized.hint ?? err.hint]
            .filter(Boolean)
            .join(' '),
        );
      } else {
        setDecisionError(
          formatErrorMessage(
            err,
            t('review.decideErrorFallback', undefined, 'Could not record decision.'),
          ),
        );
      }
    } finally {
      setDecidingAction(null);
    }
  };

  if (proposalsQuery.isLoading && !proposalsQuery.data) {
    return (
      <div ref={containerRef}>
        <UISkeletonList rows={4} />
      </div>
    );
  }

  if (proposalsQuery.isError && !proposalsQuery.data) {
    return (
      <div ref={containerRef}>
        <UIErrorState
          layout="panel"
          title={t('review.error.title', undefined, 'Could not load review queue')}
          description={formatErrorMessage(
            proposalsQuery.error,
            t('review.error.description', undefined, 'The QA proposals endpoint did not respond.'),
          )}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void proposalsQuery.refetch()}
        />
      </div>
    );
  }

  const pendingCount = proposalsQuery.data?.pendingCount ?? pendingItems.length;
  const decidedCount = proposalsQuery.data?.decidedCount ?? decidedItems.length;

  const renderDecisionSurface = (proposal: QAProposal) => {
    const statusPres = resolveProposalStatusPresentation(proposal.status, t);
    const triggerPres = resolveTriggerPresentation(proposal.trigger, t);
    const isPending = proposal.status === 'pending';
    const recommendedSuffix = t('review.recommendedSuffix', undefined, 'Recommended');

    const choiceOptions = proposal.options.map((opt) => {
      const localizedLabel = t(`review.option.${opt.value}.label`, undefined, opt.label);
      const localizedDesc = opt.description
        ? t(`review.option.${opt.value}.description`, undefined, opt.description)
        : undefined;
      return {
        value: opt.value,
        label: opt.recommended ? `${localizedLabel} · ${recommendedSuffix}` : localizedLabel,
        description: localizedDesc,
        disabled: !isPending || !canDecide,
      };
    });

    const displayTitle = stripRedundantTargetPrefix(
      proposal.title,
      proposal.stepId,
      proposal.caseId,
      proposal.surfaceId,
    );
    const showSeparateReason = !isProposalReasonRedundantWithTitle(displayTitle, proposal.reason);

    return (
      <div className={styles.detailStack}>
        <div className={styles.detailHeader}>
          <div className={styles.detailMetaLine}>
            <div className={styles.detailContext}>
              <span>{resolveLocalizedModuleLabel(proposal.module, t)}</span>
              {proposal.caseId && (
                <>
                  <span className={styles.dot} aria-hidden="true">·</span>
                  <UIButton
                    variant="link"
                    size="sm"
                    onClick={() =>
                      onNavigateUrl({ tab: 'cases', case: proposal.caseId ?? null })
                    }
                  >
                    {proposal.stepId ?? proposal.caseId}
                  </UIButton>
                </>
              )}
              {proposal.surfaceId && !proposal.caseId && (
                <>
                  <span className={styles.dot} aria-hidden="true">·</span>
                  <span>{formatSurfaceTargetLabel(proposal.surfaceId)}</span>
                </>
              )}
              <UITag variant={triggerPres.variant}>{triggerPres.label}</UITag>
            </div>
            <UIStatusBadge
              status={proposal.status}
              variant={statusPres.variant}
              label={statusPres.label}
            />
          </div>

          <h2 className={styles.detailTitle}>
            {displayTitle}
          </h2>

          <div className={styles.detailContext}>
            <span>
              {t('review.createdLabel', undefined, 'Opened')}
              {' '}
              <UITimestamp value={proposal.createdAt} mode="relative" />
            </span>
            {proposal.baseSha && (
              <>
                <span className={styles.dot} aria-hidden="true">·</span>
                <span>{formatShortSha(proposal.baseSha)}</span>
              </>
            )}
          </div>
        </div>

        {showSeparateReason && (
          <div className={styles.reasonBlock}>
            <span className={styles.sectionLabel}>
              {t('review.reasonHeading', undefined, 'Rationale')}
            </span>
            <p className={styles.reasonText}>{proposal.reason}</p>
          </div>
        )}

        {proposal.proposedDiff && (
          <div className={styles.diffBlock}>
            <div className={styles.diffHeader}>
              <span className={styles.sectionLabel}>
                {t('review.diffHeading', undefined, 'Proposed contract diff')}
              </span>
              <UIButton
                variant="text"
                size="sm"
                onClick={() => setDiffExpanded((prev) => !prev)}
              >
                {diffExpanded
                  ? t('review.hideDiff', undefined, 'Hide diff')
                  : t('review.showDiff', undefined, 'Show diff')}
              </UIButton>
            </div>
            {diffExpanded && (
              <UICodeBlock
                code={proposal.proposedDiff}
                language="diff"
                maxHeight={220}
              />
            )}
          </div>
        )}

        {choiceOptions.length > 0 && (
          <div className={styles.choiceBlock}>
            <span className={styles.sectionLabel}>
              {t('review.optionsHeading', undefined, 'Decision option')}
            </span>
            <UIChoiceGroup
              layout="cards"
              label={t('review.optionsHeading', undefined, 'Decision option')}
              value={selectedOption}
              onChange={setSelectedOption}
              options={choiceOptions}
            />
          </div>
        )}

        {isPending && canDecide && (
          <UIField
            label={t('review.decisionNoteLabel', undefined, 'Decision note')}
            htmlFor={`qa-decision-note-${proposal.id}`}
            hint={t(
              'review.decisionNoteHint',
              undefined,
              'Optional context stored alongside the decision record.',
            )}
          >
            <UIInput
              id={`qa-decision-note-${proposal.id}`}
              value={decisionNote}
              onChange={setDecisionNote}
              placeholder={t(
                'review.decisionNotePlaceholder',
                undefined,
                'Optional note for release audit history…',
              )}
            />
          </UIField>
        )}

        {!isPending && (
          <div className={styles.decidedMeta}>
            <div>
              {proposal.decidedAt && (
                <span>
                  {t('review.decidedAtLabel', undefined, 'Decided')}
                  {' '}
                  <UITimestamp value={proposal.decidedAt} mode="datetime" />
                </span>
              )}
              {proposal.decisionNote && <p className={styles.reasonText}>{proposal.decisionNote}</p>}
            </div>
            {proposal.approvalReceipt && (
              <div className={styles.receiptRow}>
                <span>
                  {`${t('review.receiptLabel', undefined, 'Approval receipt')}: ${formatShortSha(proposal.approvalReceipt.receiptDigest, 12)}`}
                </span>
                <UICopyButton
                  value={proposal.approvalReceipt.receiptDigest}
                  aria-label={t('review.copyReceiptAria', undefined, 'Copy receipt digest')}
                />
              </div>
            )}
          </div>
        )}

        {decisionError && (
          <UIAlert
            variant="error"
            showIcon
            message={decisionError}
          />
        )}

        {isPending && (
          <div className={styles.footerRow}>
            {canDecide ? (
              <div className={styles.footerActions}>
                <UIButton
                  variant="default"
                  loading={decidingAction === 'defer'}
                  disabled={decidingAction !== null}
                  onClick={() => void handleDecide('defer')}
                >
                  {t('review.defer', undefined, 'Defer')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={decidingAction === 'accept'}
                  disabled={decidingAction !== null}
                  onClick={() => void handleDecide('accept')}
                >
                  {t('review.accept', undefined, 'Accept')}
                </UIButton>
              </div>
            ) : (
              <div className={styles.readOnlyNotice}>
                <UIStatusMark
                  tone="warning"
                  label={t(
                    'review.awaitingAdmin',
                    undefined,
                    'Awaiting project administrator decision',
                  )}
                />
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const drawerOpen = !isInlineMasterDetail && Boolean(selectedProposalId && activeProposal);

  return (
    <div ref={containerRef} className={styles.layout}>
      <UICard>
        <div className={styles.queueHeader}>
          <UISegmented
            size="sm"
            value={queueFilter}
            onChange={(val) => {
              const nextFilter = val as QueueFilter;
              setQueueFilter(nextFilter);
              onNavigateUrl({ proposal: null });
            }}
            options={[
              {
                label: t('review.queue.pending', { count: pendingCount }, 'Pending ({count})'),
                value: 'pending',
              },
              {
                label: t('review.queue.decided', { count: decidedCount }, 'Decided ({count})'),
                value: 'decided',
              },
            ]}
          />
        </div>

        {queueItems.length === 0 ? (
          <UIEmptyState
            compact
            title={
              queueFilter === 'pending'
                ? t('review.emptyPending.title', undefined, 'No proposals awaiting review')
                : t('review.emptyDecided.title', undefined, 'No decided proposals yet')
            }
            description={
              queueFilter === 'pending'
                ? t(
                    'review.emptyPending.description',
                    undefined,
                    'Protected product-case changes and unmapped surface proposals will appear here.',
                  )
                : t(
                    'review.emptyDecided.description',
                    undefined,
                    'Accepted and deferred proposals are recorded here for audit traceability.',
                  )
            }
          />
        ) : (
          <div
            className={styles.queueList}
            role="listbox"
            aria-label={t('review.queue.aria', undefined, 'Case review proposals')}
            onKeyDown={onKeyDown}
          >
            {queueItems.map((item, index) => {
              const isSelected = activeProposal?.id === item.id;
              const triggerPres = resolveTriggerPresentation(item.trigger, t);
              const itemKeyProps = getItemProps(index);
              const moduleLabel = resolveLocalizedModuleLabel(item.module, t);
              const targetId =
                item.stepId ??
                item.caseId ??
                (item.surfaceId ? formatSurfaceTargetLabel(item.surfaceId) : moduleLabel);
              const strippedTitle = stripRedundantTargetPrefix(
                item.title,
                item.stepId,
                item.caseId,
                item.surfaceId,
              );
              const queueHeadline = isProposalReasonRedundantWithTitle(strippedTitle, targetId)
                ? item.reason
                : strippedTitle;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  {...itemKeyProps}
                  aria-selected={isSelected}
                  className={[
                    styles.queueRow,
                    isSelected && styles.queueRowSelected,
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onNavigateUrl({ proposal: item.id })}
                >
                  <div className={styles.queueRowTop}>
                    <span className={styles.queueTarget}>{targetId}</span>
                    <UITag variant={triggerPres.variant}>{triggerPres.label}</UITag>
                  </div>
                  <span className={styles.queueTitle}>
                    {queueHeadline}
                  </span>
                  <div className={styles.queueSub}>
                    <span>{moduleLabel}</span>
                    <span className={styles.dot} aria-hidden="true">·</span>
                    <UITimestamp value={item.createdAt} mode="relative" />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </UICard>

      {isInlineMasterDetail && (
        <UICard>
          {activeProposal ? (
            renderDecisionSurface(activeProposal)
          ) : (
            <UIEmptyState
              title={t('review.detailEmpty.title', undefined, 'No proposal selected')}
              description={t(
                'review.detailEmpty.description',
                undefined,
                'Choose a proposal from the review queue to inspect its diff and decision options.',
              )}
            />
          )}
        </UICard>
      )}

      <UIDrawer
        open={drawerOpen}
        onClose={() => onNavigateUrl({ proposal: null })}
        title={
          activeProposal
            ? activeProposal.caseId ?? activeProposal.title
            : t('tabs.review', undefined, 'Review')
        }
        placement="right"
        width={560}
        mobileBottomSheet
        snapPoints={[0.68, 0.94]}
      >
        {activeProposal ? renderDecisionSurface(activeProposal) : null}
      </UIDrawer>
    </div>
  );
}
