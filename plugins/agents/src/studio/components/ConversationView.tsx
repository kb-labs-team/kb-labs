import React, { useState, useEffect, useRef } from 'react';
import { shellFailure } from '../../contracts/shell-diagnostics.js';
import { BranchTurn } from './ContextInspector';
import { mcpInlineSummary, mcpPresentation, mcpPreview } from '../mcp-presentation.js';
import {
  AdapterSetupCard,
  LogSummaryCard,
  WorkflowDraftCard,
  WorkflowRunCard,
} from './OutcomeCards';
import {
  extractOutcomeCard,
  extractRunPlanSteps,
  formatOutputWithTruncation,
  formatPolicyDenialMessage,
  formatToolName,
  getToolMeta,
  getToolVisibility,
  groupDisplaySteps,
  isPolicyDenial,
  isVerificationTool,
  isWriteLikeTool,
  normalizeToolName,
  summarizeToolLabels,
  toolIconName,
  type AskUserItem,
  type ExplorationClusterItem,
  type InternalGroupItem,
  type OutcomeCardDescriptor,
  type RunPlanStep,
  type TaskLifecycleItem,
  type ToolMeta,
  type TranslateFn,
} from '../tool-presentation.js';
import type {
  AgentContextRef,
  GetAttachmentResponse,
  Turn,
  TurnAttachmentRef,
  TurnStep,
  FileChangeSummary,
  SubAgentStep,
  ToolUseStep,
} from '../../contracts/index.js';
import { publicAssistantText, publicAssistantTextSteps, unstreamedReportAnswer } from '../../contracts/turn.js';
import { formatBytes } from '../chat-workspace';
import {
  useUITheme,
  useMutateData,
  useData,
  usePluginI18n,
  UISkeletonDetail,
  UISkeletonList,
  UIModal,
  UIModalConfirm,
  UIInputTextArea,
  UIPopover,
  UITooltip,
  UITag,
  UITypographyText,
  UIFlex,
  UIStack, UIJsonViewer, UIBadge,
  UIList,
  UIListItem,
  UIIcon,
  UIButton,
  UIShimmerText,
  UISurfaceSlot,
  type StudioSurfaceAttention,
  type StudioSurfaceDescriptor,
  type StudioSurfaceLifecycleState,
  type StudioSurfacePinnedContext,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown, useWorkspaceFileOpener } from './WorkspaceMarkdown';
import { extractWorkspaceFileReferences } from '../workspace-link';
import { QuotaRecoveryCard } from './QuotaRecoveryCard';
import { extractQuotaExceededInfo } from '../quota-display.js';
import styles from './ConversationView.module.css';

type Token = ReturnType<typeof useUITheme>['token'];

function localizeMcpLabel(t: TranslateFn, text: string): string {
  switch (text) {
    case 'Tool Search': return t('conversation.mcpToolSearch', undefined, 'Tool Search');
    case 'Search tools': return t('conversation.mcpSearchTools', undefined, 'Search tools');
    case 'Call tool': return t('conversation.mcpCallTool', undefined, 'Call tool');
    case 'Create draft': return t('conversation.mcpCreateDraft', undefined, 'Workflow draft');
    case 'Inspect run': return t('conversation.mcpInspectRun', undefined, 'Inspect run');
    case 'Logs summary': return t('conversation.mcpLogsSummary', undefined, 'Logs summary');
    case 'Stage': return t('conversation.mcpStage', undefined, 'Stage adapter');
    case 'List workflow runs': return t('conversation.mcpListWorkflowRuns', undefined, 'List workflow runs');
    case 'List files': return t('conversation.mcpListFiles', undefined, 'List files');
    case 'List documents': return t('conversation.mcpListDocuments', undefined, 'List documents');
    case 'Operation failed': return t('conversation.mcpOperationFailed', undefined, 'Operation failed');
    case 'No results': return t('conversation.mcpNoResults', undefined, 'No results');
    case 'No matching tools': return t('conversation.mcpNoMatchingTools', undefined, 'No matching tools');
    default: return text;
  }
}

function formatDurationMs(ms: number, t: TranslateFn): string {
  if (ms >= 1000) {
    return t('conversation.durationSeconds', { seconds: (ms / 1000).toFixed(1) }, `${(ms / 1000).toFixed(1)}s`);
  }
  return t('conversation.durationMs', { ms }, `${ms}ms`);
}

interface ConversationViewProps {
  turns: Turn[];
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
  onRetryTurn?: (turn: Turn) => void;
  onEditRerunTurn?: (turn: Turn, nextTask: string) => Promise<void> | void;
  canEditTurns?: boolean;
  onInsertDraft?: (text: string) => void;
  onOpenSurface?: (descriptor: StudioSurfaceDescriptor) => void;
  onPinSurfaceContext?: (descriptor: StudioSurfaceDescriptor, item: StudioSurfacePinnedContext) => void;
  onSurfaceAttentionChange?: (instanceId: string, state: StudioSurfaceAttention) => void;
  onSurfaceLifecycleChange?: (instanceId: string, state: StudioSurfaceLifecycleState) => void;
  onInspectRun?: (runId: string) => void;
  sessionId?: string | null;
  projectId?: string | null;
  onBranch?: (id: string) => void;
  onResumeQuota?: () => void;
  onQuotaRefresh?: () => void;
}

export function ConversationView({
  turns,
  isLoading,
  isError,
  onRetry,
  sessionId,
  projectId,
  onBranch,
  onResumeQuota,
  onQuotaRefresh,
  onRetryTurn,
  onEditRerunTurn,
  canEditTurns,
  onInsertDraft,
  onOpenSurface,
  onPinSurfaceContext,
  onSurfaceAttentionChange,
  onSurfaceLifecycleChange,
  onInspectRun,
}: ConversationViewProps) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');

  if (isLoading) {
    return (
      <UISkeletonList rows={4} avatar="circle" trailing="none" bordered={false} className={styles.loadingSkeleton} />
    );
  }

  if (isError) {
    return (
      <div className={styles.errorState}>
        <UIIcon name="x-circle" className={styles.errorIcon} style={{ color: token.colorTextTertiary }} />
        <UITypographyText type="secondary">{t('conversation.loadError', undefined, 'Failed to load history')}</UITypographyText>
        {onRetry && <UIButton size="small" onClick={onRetry}>{t('common.retry', undefined, 'Retry')}</UIButton>}
      </div>
    );
  }

  if (turns.length === 0) {
    return <div className={styles.emptyState}>
      <UITypographyText type="secondary">{t('conversation.empty', undefined, 'No messages in this chat yet.')}</UITypographyText>
    </div>;
  }

  return (
    <div className={styles.turnsList}>
      {turns.map((turn) => (
        <TurnView
          key={turn.id}
          turn={turn}
          sessionId={sessionId}
          projectId={projectId}
          token={token}
          t={t}
          locale={locale}
          onBranch={onBranch}
          onResumeQuota={onResumeQuota}
          onQuotaRefresh={onQuotaRefresh}
          onRetryTurn={onRetryTurn}
          onEditRerunTurn={onEditRerunTurn}
          canEditTurns={canEditTurns}
          onInsertDraft={onInsertDraft}
          onOpenSurface={onOpenSurface}
          onPinSurfaceContext={onPinSurfaceContext}
          onSurfaceAttentionChange={onSurfaceAttentionChange}
          onSurfaceLifecycleChange={onSurfaceLifecycleChange}
          onInspectRun={onInspectRun}
        />
      ))}
    </div>
  );
}

// ---------- TurnView ----------

const TurnView = React.memo(function TurnView({
  turn,
  sessionId,
  projectId,
  token,
  t,
  locale,
  onBranch,
  onResumeQuota,
  onQuotaRefresh,
  onRetryTurn,
  onEditRerunTurn,
  canEditTurns,
  onInsertDraft,
  onOpenSurface,
  onPinSurfaceContext,
  onSurfaceAttentionChange,
  onSurfaceLifecycleChange,
  onInspectRun,
}: {
  turn: Turn;
  sessionId?: string | null;
  projectId?: string | null;
  token: Token;
  t: TranslateFn;
  locale: string;
  onBranch?: (id: string) => void;
  onResumeQuota?: () => void;
  onQuotaRefresh?: () => void;
  onRetryTurn?: (turn: Turn) => void;
  onEditRerunTurn?: (turn: Turn, nextTask: string) => Promise<void> | void;
  canEditTurns?: boolean;
  onInsertDraft?: (text: string) => void;
  onOpenSurface?: (descriptor: StudioSurfaceDescriptor) => void;
  onPinSurfaceContext?: (descriptor: StudioSurfaceDescriptor, item: StudioSurfacePinnedContext) => void;
  onSurfaceAttentionChange?: (instanceId: string, state: StudioSurfaceAttention) => void;
  onSurfaceLifecycleChange?: (instanceId: string, state: StudioSurfaceLifecycleState) => void;
  onInspectRun?: (runId: string) => void;
}) {
  const isUser = turn.type === 'user';
  const isStreaming = turn.status === 'streaming';
  const [editingTurn, setEditingTurn] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [submittingEdit, setSubmittingEdit] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<TurnAttachmentRef | null>(null);
  const attachmentPreviewQuery = useData<GetAttachmentResponse>(
    previewAttachment ? `/v1/plugins/agents/attachments/${previewAttachment.id}` : '',
    { enabled: Boolean(previewAttachment), staleTime: 60_000 },
  );
  const textSteps = isUser ? turn.steps.filter((s) => s.type === 'text') : publicAssistantTextSteps(turn);
  const visibleTextSteps = textSteps.filter(
    (s) => s.content?.trim() && (isUser || !isInternalProgressText(s.content)),
  );
  const answer = !isUser ? unstreamedReportAnswer(turn, visibleTextSteps.map(s => s.content.trim())) : undefined;
  const message = [...visibleTextSteps.map(s => s.content), ...(answer ? [answer] : [])].join('\n\n');
  const copyMessage = isUser ? message : publicAssistantText(turn);
  const quotaInfo = !isUser ? extractQuotaExceededInfo(turn) : null;
  const errorSteps = turn.steps.filter(s => s.type === 'error');
  const failureMessage = turn.error?.message ?? errorSteps[0]?.message;
  const showFailure = !quotaInfo && (turn.status === 'failed' || !!turn.error);
  const actionSteps = turn.steps.filter(
    (s) => s.type !== 'text' && s.type !== 'thinking' && !(s.type === 'tool_use' && s.toolName === 'report')
      && !(showFailure && s.type === 'error' && s.message === failureMessage)
      && !(turn.metadata?.toolConfirmations?.length && s.type === 'tool_use' && s.status === 'pending'),
  );
  const subagentSteps = actionSteps.filter((s): s is SubAgentStep => s.type === 'subagent');
  const toolSteps = actionSteps.filter((s) => s.type !== 'subagent');
  const completedActions = actionSteps.filter(step =>
    (step.type === 'tool_use' && step.status === 'done')
    || (step.type === 'subagent' && step.status === 'completed')).length;
  const lastActivity = [...turn.steps].reverse().find(step =>
    (step.type === 'text' && visibleTextSteps.includes(step))
    || (step.type === 'tool_use' && step.toolName !== 'report')
    || step.type === 'subagent');
  const pendingActivity = [...actionSteps].reverse().find(step =>
    (step.type === 'tool_use' && step.status === 'pending')
    || (step.type === 'subagent' && step.status === 'running'));
  const textActivity = lastActivity?.type === 'text' ? `${lastActivity.id}:${lastActivity.content.length}` : '';
  const fileChanges = turn.metadata?.fileChanges;
  const check = turn.metadata?.changeVerification;
  const runId = turn.metadata?.runId;
  const showFileChanges = !isStreaming && fileChanges && fileChanges.length > 0 && !!sessionId && !!runId;

  const surfaceMap = new Map<string, StudioSurfaceDescriptor>();
  const outcomeCards: OutcomeCardDescriptor[] = [];
  for (const step of toolSteps) {
    if (step.type === 'tool_use') {
      if (Array.isArray(step.metadata?.surfaces)) {
        for (const surface of step.metadata.surfaces) {
          if (surface && typeof surface.instanceId === 'string') {
            surfaceMap.set(surface.instanceId, surface);
          }
        }
      }
      const outcome = extractOutcomeCard(step);
      if (outcome) {
        outcomeCards.push(outcome);
      }
    }
  }
  const inlineSurfaces = Array.from(surfaceMap.values()).filter((s) => s.placement === 'inline');
  const sectionStyle: React.CSSProperties = {
    color: token.colorText,
  };

  const userAttachments = isUser ? (turn.metadata?.attachments ?? []) : [];
  const userContextRefs: AgentContextRef[] = isUser ? (turn.metadata?.contextRefs ?? []) : [];
  const allowTurnEdit = Boolean(
    isUser && !isStreaming && canEditTurns && sessionId && onEditRerunTurn && !turn.id.startsWith('optimistic-'),
  );
  const submitEditedTurn = async () => {
    const trimmed = editDraft.trim();
    if (!trimmed || !onEditRerunTurn || submittingEdit) { return; }
    setSubmittingEdit(true);
    try {
      await onEditRerunTurn(turn, trimmed);
      setEditingTurn(false);
    } finally {
      setSubmittingEdit(false);
    }
  };

  return (
    <div className={`${styles.turnWrap} ${isUser ? styles.turnUser : styles.turnAssistant}`}>
      {isUser ? (
        editingTurn ? (
          <div
            className={styles.userEditCard}
            style={{
              background: token.colorFill,
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadiusLG,
            }}
          >
            <UIInputTextArea
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              aria-label={t('conversation.editTurnAria', undefined, 'Edit message')}
              autoSize={{ minRows: 2, maxRows: 8 }}
              disabled={submittingEdit}
              autoFocus
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && editDraft.trim()) {
                  e.preventDefault();
                  void submitEditedTurn();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditingTurn(false);
                }
              }}
            />
            <UITypographyText type="secondary" className={styles.userEditHint}>
              {t(
                'conversation.editTurnHint',
                undefined,
                'Re-runs from this message and replaces later turns in this chat. Workspace files are preserved.',
              )}
            </UITypographyText>
            <div className={styles.userEditActions}>
              <UIButton size="small" disabled={submittingEdit} onClick={() => setEditingTurn(false)}>
                {t('common.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton
                size="small"
                variant="primary"
                disabled={!editDraft.trim() || submittingEdit}
                loading={submittingEdit}
                onClick={() => void submitEditedTurn()}
              >
                {t('conversation.saveAndRerun', undefined, 'Save & Rerun')}
              </UIButton>
            </div>
          </div>
        ) : (
          <div className={styles.userBubbleGroup}>
            {(userContextRefs.length > 0 || userAttachments.length > 0) && (
              <div className={styles.userMetaRow}>
                {userContextRefs.map((ref) => {
                  const tooltip = ref.kind === 'element'
                    ? [ref.selector, ref.sourceUrl, ref.bounds].filter(Boolean).join(' · ') || ref.value
                    : ref.value;
                  return (
                    <UITag
                      key={`${ref.kind}:${ref.surfaceInstanceId ?? ''}:${ref.value}`}
                      title={tooltip}
                      icon={
                        <UIIcon
                          name={ref.kind === 'element'
                            ? 'monitor'
                            : ref.kind === 'folder'
                              ? 'FolderOutlined'
                              : ref.kind === 'git'
                                ? 'BranchesOutlined'
                                : 'FileOutlined'}
                          size="xs"
                        />
                      }
                    >
                      @{ref.label ?? (ref.kind === 'git' ? `git:${ref.value}` : ref.value)}
                    </UITag>
                  );
                })}
                {userAttachments.map((att) => (
                  <button
                    key={att.id}
                    type="button"
                    className={styles.turnAttachmentChip}
                    onClick={() => setPreviewAttachment(att)}
                  >
                    <UIIcon
                      name={att.kind === 'image' ? 'PictureOutlined' : att.kind === 'pdf' ? 'FilePdfOutlined' : 'PaperClipOutlined'}
                      size="xs"
                    />
                    <span>{att.name}</span>
                    <span className={styles.turnAttachmentSize}>{formatBytes(att.sizeBytes)}</span>
                  </button>
                ))}
              </div>
            )}
            <div
              className={styles.userBubble}
              style={{
                background: token.colorFill,
                border: `1px solid ${token.colorBorderSecondary}`,
                borderRadius: token.borderRadiusLG,
                color: token.colorText,
              }}
            >{message}</div>
          </div>
        )
      ) : (
        <>
          {subagentSteps.length > 0 && (
            <SwarmRosterCard
              steps={subagentSteps}
              isStreaming={isStreaming}
              onInspectRun={onInspectRun}
              t={t}
            />
          )}
          {toolSteps.length > 0 && (
            <ToolGroup steps={toolSteps} isStreaming={isStreaming} token={token} t={t} />
          )}
          {quotaInfo && (
            <QuotaRecoveryCard
              projectId={projectId}
              info={quotaInfo}
              onResume={onResumeQuota}
              onQuotaRefresh={onQuotaRefresh}
            />
          )}
          {showFailure && <div
            role="alert"
            className={styles.failureAlert}
            style={{
              color: token.colorText,
              background: token.colorErrorBg,
              border: `1px solid ${token.colorErrorBorder}`,
              borderRadius: token.borderRadius,
            }}
          >
            <UIIcon name="ExclamationCircleOutlined" className={styles.failureIcon} style={{ color: token.colorError }} />
            <div className={styles.wrapAnywhere}>
              <strong>{t('conversation.responseFailed', undefined, 'Response failed')}</strong>
              {failureMessage && <div>{failureMessage}</div>}
              {(!isStreaming && (onRetryTurn || failureMessage)) && (
                <div className={styles.retryRow}>
                  {onRetryTurn && (
                    <UIButton size="small" onClick={() => onRetryTurn(turn)}>
                      {t('common.retry', undefined, 'Retry')}
                    </UIButton>
                  )}
                  {failureMessage && (
                    <CopyErrorButton text={failureMessage} t={t} />
                  )}
                </div>
              )}
            </div>
          </div>}
          {visibleTextSteps.map((step) => (
            <div key={step.id} className={styles.turnSection} style={sectionStyle}>
              <LiveMarkdown content={step.content} streaming={isStreaming} />
            </div>
          ))}
          {answer && <div className={styles.turnSection} style={sectionStyle}><LiveMarkdown content={answer} streaming={isStreaming} /></div>}
          {outcomeCards.length > 0 && (
            <div className={`${styles.turnSection} ${styles.outcomeCardsStack}`}>
              {outcomeCards.map((card) => (
                <OutcomeCardView key={card.id} card={card} />
              ))}
            </div>
          )}
          {inlineSurfaces.length > 0 && (
            <div className={`${styles.turnSection} ${styles.inlineSurfaceStack}`}>
              {inlineSurfaces.map((surface) => (
                <UISurfaceSlot
                  key={surface.instanceId}
                  descriptor={surface}
                  placement="inline"
                  bridge={{
                    insertDraft: onInsertDraft,
                    openInspector: onOpenSurface ? (desc) => onOpenSurface(desc ?? surface) : undefined,
                    pinContext: onPinSurfaceContext
                      ? (item) => onPinSurfaceContext(surface, item)
                      : undefined,
                    onAttentionChange: onSurfaceAttentionChange
                      ? (state) => onSurfaceAttentionChange(surface.instanceId, state)
                      : undefined,
                    onLifecycleChange: onSurfaceLifecycleChange
                      ? (state) => onSurfaceLifecycleChange(surface.instanceId, state)
                      : undefined,
                  }}
                />
              ))}
            </div>
          )}
          {isStreaming && !turn.metadata?.toolConfirmations?.length && <ThinkingRow token={token} t={t} activity={textActivity} startedAt={turn.startedAt}
            lastActivity={lastActivity} pendingActivity={pendingActivity} completedActions={completedActions} />}
          {!isStreaming && check && (
            <span className={styles.verificationNote}>
              <UIIcon
                name={check.status === 'passed' ? 'CheckCircleOutlined' : check.status === 'failed' ? 'CloseCircleOutlined' : 'InfoCircleOutlined'}
                size="xs"
                color={check.status === 'passed' ? 'success' : check.status === 'failed' ? 'error' : 'tertiary'}
              />
              <UITypographyText type={check.status === 'failed' ? 'danger' : 'secondary'}>
                {check.status === 'unverified'
                  ? t('conversation.changesUnverified', undefined, 'Changes saved without an independent check.')
                  : formatToolName(check.tool, t) + ' · ' + (check.status === 'passed'
                    ? t('conversation.checkPassed', undefined, 'Check passed')
                    : check.status === 'failed'
                      ? t('conversation.checkFailed', undefined, 'Check failed')
                      : t('conversation.checkPending', undefined, 'Final changes still need a check'))}
              </UITypographyText>
            </span>
          )}
          {showFileChanges && <FileChangesBlock sessionId={sessionId!} runId={runId!}
            turnId={turn.id} fileChanges={fileChanges!} token={token} t={t} />}
        </>
      )}
      {!isStreaming && !editingTurn && (message || (!isUser && turn.metadata?.model) || (sessionId && onBranch && (!showFailure || !!message)) || allowTurnEdit) && (
        <div role="group" aria-label={t('conversation.messageActionsAria', undefined, 'Message actions')} className={styles.messageActions} style={{ color: token.colorTextSecondary }}>
          {copyMessage && <CopyMessage message={copyMessage} t={t} />}
          {allowTurnEdit && (
            <UITooltip title={t('conversation.editTurn', undefined, 'Edit & Rerun')}>
              <UIButton
                size="small"
                variant="text"
                aria-label={t('conversation.editTurn', undefined, 'Edit & Rerun')}
                icon={<UIIcon name="EditOutlined" size="xs" />}
                onClick={() => {
                  setEditDraft(message);
                  setEditingTurn(true);
                }}
              />
            </UITooltip>
          )}
          {!isUser && turn.metadata?.model && <ResponseDetails turn={turn} t={t} locale={locale} />}
          {sessionId && onBranch && (!showFailure || !!message) && <BranchTurn sessionId={sessionId} turnId={turn.id} onBranch={onBranch} />}
        </div>
      )}
      {previewAttachment && (
        <UIModal
          open
          title={previewAttachment.name}
          width="large"
          footer={null}
          onCancel={() => setPreviewAttachment(null)}
        >
          {attachmentPreviewQuery.isLoading && <UISkeletonDetail variant="document" />}
          {attachmentPreviewQuery.isError && (
            <UITypographyText type="danger">
              {t('conversation.attachmentPreviewError', undefined, 'Could not load attachment preview.')}
            </UITypographyText>
          )}
          {!attachmentPreviewQuery.isLoading && !attachmentPreviewQuery.isError && attachmentPreviewQuery.data?.attachment && (
            previewAttachment.kind === 'image' ? (
              ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(
                attachmentPreviewQuery.data.attachment.mimeType.toLowerCase(),
              ) ? (
                <img
                  src={`data:${attachmentPreviewQuery.data.attachment.mimeType.toLowerCase()};base64,${attachmentPreviewQuery.data.attachment.contentBase64}`}
                  alt={previewAttachment.name}
                  className={styles.attachmentPreviewImg}
                />
              ) : (
                <UITypographyText type="danger">
                  {t('conversation.attachmentPreviewError', undefined, 'Could not load attachment preview.')}
                </UITypographyText>
              )
            ) : previewAttachment.kind === 'text' ? (
              <pre className={styles.attachmentPreviewText}>
                {(() => {
                  try {
                    const binary = atob(attachmentPreviewQuery.data.attachment.contentBase64);
                    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
                    return new TextDecoder('utf-8').decode(bytes);
                  } catch {
                    return t('conversation.attachmentDecodeError', undefined, 'Preview unavailable.');
                  }
                })()}
              </pre>
            ) : (
              <UITypographyText type="secondary">
                {t('conversation.pdfAttachmentInfo', { size: formatBytes(previewAttachment.sizeBytes) }, `PDF document (${formatBytes(previewAttachment.sizeBytes)})`)}
              </UITypographyText>
            )
          )}
        </UIModal>
      )}
    </div>
  );
});

function OutcomeCardView({ card }: { card: OutcomeCardDescriptor }) {
  switch (card.kind) {
    case 'workflow_draft':
      return (
        <WorkflowDraftCard
          title={card.title}
          destination={card.destination}
          baseDocumentHash={card.baseDocumentHash}
          finalDigest={card.finalDigest}
          approvedDigest={card.approvedDigest}
          steps={card.steps}
          validationErrors={card.validationErrors}
          addedPermissions={card.addedPermissions}
        />
      );
    case 'workflow_run':
      return (
        <WorkflowRunCard
          runId={card.runId}
          workflowName={card.workflowName}
          status={card.status}
          destination={card.destination}
          durationMs={card.durationMs}
          failedStep={card.failedStep}
        />
      );
    case 'log_summary':
      return (
        <LogSummaryCard
          denied={card.denied}
          windowStartUtc={card.windowStartUtc}
          windowEndUtc={card.windowEndUtc}
          counts={card.counts}
          topSources={card.topSources}
          truncated={card.truncated}
          logsHref={card.logsHref}
        />
      );
    case 'adapter_setup':
      return (
        <AdapterSetupCard
          adapterName={card.adapterName}
          stage={card.stage}
          consumerVerified={card.consumerVerified}
        />
      );
  }
}

// ---------- SwarmRosterCard ----------

function SwarmRosterCard({
  steps,
  isStreaming,
  onInspectRun,
  t,
}: {
  steps: SubAgentStep[];
  isStreaming: boolean;
  onInspectRun?: (runId: string) => void;
  t: TranslateFn;
}) {
  const [showAll, setShowAll] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const s of steps) {
      if (s.status === 'failed') { initial.add(s.id); }
    }
    return initial;
  });

  const normalized = steps.map((step) => {
    const effectiveStatus: 'running' | 'completed' | 'failed' | 'interrupted' =
      step.status === 'running' && !isStreaming ? 'interrupted' : step.status;
    return { step, status: effectiveStatus };
  });

  const runningCount = normalized.filter((item) => item.status === 'running').length;
  const completedCount = normalized.filter((item) => item.status === 'completed').length;
  const failedCount = normalized.filter((item) => item.status === 'failed').length;
  const interruptedCount = normalized.filter((item) => item.status === 'interrupted').length;

  const canCollapse = normalized.length > 4;
  const prioritized = canCollapse && !showAll
    ? [
      ...normalized.filter((item) => item.status === 'running' || item.status === 'failed' || item.status === 'interrupted'),
      ...normalized.filter((item) => item.status === 'completed'),
    ].slice(0, 4)
    : normalized;

  const toggleWorker = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) { next.delete(id); } else { next.add(id); }
      return next;
    });
  };

  const title = steps.length === 1
    ? t('conversation.swarmSingleTitle', undefined, 'Subagent')
    : t('conversation.swarmTitle', { count: steps.length }, `Orchestration · ${steps.length} agents`);

  return (
    <section className={styles.swarmCard} aria-label={title}>
      <header className={styles.swarmHeader}>
        <div className={styles.swarmTitleRow}>
          <UIIcon name="git-fork" size="xs" color="secondary" />
          <span className={styles.swarmTitle}>{title}</span>
        </div>
        <div className={styles.swarmPills}>
          {runningCount > 0 && (
            <span className={styles.swarmPill} data-tone="running">
              {t('conversation.swarmRunning', { count: runningCount }, `${runningCount} running`)}
            </span>
          )}
          {completedCount > 0 && (
            <span className={styles.swarmPill}>
              {t('conversation.swarmCompleted', { count: completedCount }, `${completedCount} done`)}
            </span>
          )}
          {interruptedCount > 0 && (
            <span className={styles.swarmPill} data-tone="interrupted">
              {t('conversation.swarmInterrupted', { count: interruptedCount }, `${interruptedCount} interrupted`)}
            </span>
          )}
          {failedCount > 0 && (
            <span className={styles.swarmPill} data-tone="failed">
              {t('conversation.swarmFailed', { count: failedCount }, `${failedCount} failed`)}
            </span>
          )}
        </div>
      </header>

      <div className={styles.swarmList}>
        {prioritized.map(({ step, status }) => {
          const isOpen = expandedIds.has(step.id);
          const iconName = status === 'failed'
            ? 'x-circle'
            : status === 'running'
              ? 'loader'
              : status === 'interrupted'
                ? 'alert-circle'
                : 'check-circle';
          const iconColor = status === 'failed'
            ? 'error'
            : status === 'running' || status === 'interrupted'
              ? 'warning'
              : 'success';
          const statusLabel = status === 'failed'
            ? t('conversation.subagentStatus.failed', undefined, 'Failed')
            : status === 'running'
              ? t('conversation.subagentStatus.running', undefined, 'Running')
              : status === 'interrupted'
                ? t('conversation.subagentStatus.interrupted', undefined, 'Interrupted')
                : t('conversation.subagentStatus.completed', undefined, 'Completed');

          return (
            <div key={step.id} className={styles.swarmRow}>
              <UIButton
                variant="text"
                size="small"
                aria-expanded={isOpen}
                onClick={() => toggleWorker(step.id)}
                className={styles.swarmRowButton}
              >
                <UIIcon name={iconName} size="xs" color={iconColor} spin={status === 'running'} />
                <span className={styles.swarmAgentName}>{step.agentName}</span>
                {step.task && <span className={styles.swarmTaskPreview}>{step.task}</span>}
                <span className={styles.subagentStatusBadge} data-status={status}>{statusLabel}</span>
                <UIIcon name={isOpen ? 'chevron-up' : 'chevron-down'} size="xs" color="tertiary" />
              </UIButton>
              {isOpen && (
                <div className={styles.swarmRowDetails}>
                  {step.task && <p className={styles.swarmTaskFull}>{step.task}</p>}
                  {step.summary && (
                    <p className={styles.swarmSummary} data-status={status}>{step.summary}</p>
                  )}
                  {onInspectRun && step.turnId && !step.external && (
                    <div className={styles.swarmRowActions}>
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => onInspectRun(step.turnId)}
                      >
                        {t('conversation.swarmInspectWorker', undefined, 'Inspect run')} →
                      </UIButton>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {canCollapse && (
        <div className={styles.swarmFooter}>
          <UIButton size="small" variant="text" onClick={() => setShowAll((v) => !v)}>
            {showAll
              ? t('conversation.swarmCollapse', undefined, 'Collapse')
              : t('conversation.swarmShowAll', { count: normalized.length }, `Show all agents (${normalized.length})`)}
          </UIButton>
        </div>
      )}
    </section>
  );
}

const LiveMarkdown = React.memo(function LiveMarkdown({ content }: { content: string; streaming: boolean }) {
  return <WorkspaceMarkdown content={content} style={{ padding: 0 }} />;
});

function CopyErrorButton({ text, t }: { text: string; t: TranslateFn }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) { return; }
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <UIButton
      size="small"
      variant="text"
      icon={<UIIcon name={copied ? 'check' : 'copy'} size="xs" />}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(true)).catch(() => {});
      }}
    >
      {copied ? t('conversation.copied', undefined, 'Copied') : t('conversation.copyError', undefined, 'Copy error')}
    </UIButton>
  );
}

function CopyMessage({ message, t }: { message: string; t: TranslateFn }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (!feedback) { return; }
    const timer = setTimeout(() => setFeedback(null), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setFeedback('copied');
    } catch { setFeedback('failed'); }
  };
  const label = t('conversation.copyMessage', undefined, 'Copy message');
  return <>
    <UITooltip title={label} trigger={['hover', 'focus']}>
      <UIButton size="small" variant="text" aria-label={label}
        icon={<UIIcon name={feedback === 'copied' ? 'CheckOutlined' : 'CopyOutlined'} />}
        onClick={() => void copy()} />
    </UITooltip>
    <span role="status" className={styles.srOnly}>{feedback === 'copied' ? t('conversation.copied', undefined, 'Copied') : feedback === 'failed' ? t('conversation.copyFailed', undefined, 'Could not copy') : ''}</span>
  </>;
}

function ResponseDetails({ turn, t, locale }: { turn: Turn; t: TranslateFn; locale: string }) {
  const [open, setOpen] = useState(false);
  const model = turn.metadata.model;
  if (!model) { return null; }
  const date = new Date(turn.startedAt);
  const title = t('conversation.responseDetails', undefined, 'Response details');
  return <UIPopover trigger="click" placement="topLeft" title={title} destroyOnHidden open={open} onOpenChange={setOpen}
    content={<dl className={styles.detailsList}>
      <dt>{t('conversation.model', undefined, 'Model')}</dt><dd className={styles.detailsValue}>{model.model ?? model.tier}</dd>
      <dt>{t('conversation.effort', undefined, 'Effort')}</dt><dd className={styles.detailsValue}>{model.effort}</dd>
      <dt>{t('conversation.routingReason', undefined, 'Routing reason')}</dt><dd className={styles.detailsValue}>{model.reason}</dd>
      {!Number.isNaN(date.getTime()) && <><dt>{t('conversation.started', undefined, 'Started')}</dt><dd className={styles.detailsValue}>{date.toLocaleString(locale)}</dd></>}
    </dl>}>
    <UIButton size="small" variant="text" aria-label={title} onKeyDown={event => { if (event.key === 'Escape') { setOpen(false); } }} icon={<UIIcon name="InfoCircleOutlined" />} />
  </UIPopover>;
}

// ---------- ToolGroup ----------

function summarizeTools(steps: TurnStep[], t: TranslateFn): Record<string, number> {
  const primaryOnly = steps.filter((s) => s.type !== 'tool_use' || getToolVisibility(s.toolName) === 'primary');
  const source = primaryOnly.length > 0 ? primaryOnly : steps;
  const counts: Record<string, number> = {};
  for (const s of source) {
    if (s.type === 'tool_use') {
      const mcp = mcpPresentation(s);
      const mcpAction = mcp ? localizeMcpLabel(t, mcp.action) : undefined;
      const name = mcp?.server ? mcp.server + ' / ' + mcpAction : mcpAction ?? formatToolName(s.toolName, t);
      counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

function ToolGroup({ steps, isStreaming, token, t }: { steps: TurnStep[]; isStreaming: boolean; token: Token; t: TranslateFn }) {
  const [open, setOpen] = useState(false);
  const visible = steps.filter((step) => step.type !== 'thinking' || !isNoisyThinking(step.content));
  const actions = visible.filter((step) => step.type === 'tool_use' || step.type === 'subagent');
  const failedCount = visible.filter((step) => step.type === 'error'
    || (step.type === 'tool_use' && (step.status === 'error' || step.success === false))
    || (step.type === 'tool_result' && !step.success)
    || (step.type === 'subagent' && step.status === 'failed')).length;
  const pendingOrRunning = visible.filter(step => (step.type === 'tool_use' && step.status === 'pending')
    || (step.type === 'subagent' && step.status === 'running')).length;
  const runningCount = isStreaming ? pendingOrRunning : 0;
  const interruptedCount = isStreaming ? 0 : pendingOrRunning;
  const expanded = open;
  const errors = visible.flatMap(step => step.type === 'tool_use' && step.status === 'error' && step.error ? [step.error] : []);
  if (!visible.length) { return null; }

  const summaryText = summarizeToolLabels(summarizeTools(visible, t), t, 3);
  const totalDurationMs = visible.reduce(
    (sum, step) => sum + (step.type === 'tool_use' ? (step.durationMs ?? 0) : 0), 0,
  );
  const compact = isStreaming && actions.length === 1 && failedCount === 0;
  const displayItems = expanded ? groupDisplaySteps(visible, isStreaming) : [];

  return <div className={styles.minWidth0}>
    <UIButton size="small" variant="text" aria-expanded={expanded}
      onClick={() => setOpen(value => !value)}
      className={styles.toolGroupButton}
      style={{ color: token.colorTextSecondary }}>
      <UIIcon name={expanded ? 'chevron-down' : 'chevron-right'} className={styles.chevronTiny} />
      <span>{actions.length ? t('conversation.actionsCount', { count: actions.length }, '{count, plural, one {# action} other {# actions}}') : t('conversation.activity', undefined, 'Activity')}</span>
      {!compact && !expanded && summaryText && <span className={styles.toolGroupSummary} style={{ color: token.colorTextTertiary }}>· {summaryText}</span>}
      {!compact && !expanded && totalDurationMs > 0 && <span style={{ color: token.colorTextTertiary }}>· {formatDurationMs(totalDurationMs, t)}</span>}
      {!compact && (runningCount > 0 || interruptedCount > 0 || failedCount > 0) && <span className={styles.groupStatusMeta}>
        <span aria-hidden="true">·</span>
        {runningCount > 0 && <span>{t('conversation.runningCount', { count: runningCount }, `${runningCount} running`)}</span>}
        {interruptedCount > 0 && <span style={{ color: 'var(--warning-text)' }}>{t('conversation.interruptedCount', { count: interruptedCount }, `${interruptedCount} interrupted`)}</span>}
        {(runningCount > 0 || interruptedCount > 0) && failedCount > 0 && <span>·</span>}
        {failedCount > 0 && <span style={{ color: token.colorError }}>{t('conversation.failedCount', { count: failedCount }, `${failedCount} failed`)}</span>}
      </span>}
    </UIButton>
    {!expanded && errors.map((error, index) => <div key={index} className={styles.toolGroupError} style={{ color: token.colorError }}>{error}</div>)}
    {expanded && <div className={styles.toolGroupBody} style={{ borderLeft: `1px solid ${token.colorBorderSecondary}` }}>
      {displayItems.map((item, index) => {
        const isLast = index === displayItems.length - 1;
        switch (item.kind) {
          case 'exploration_cluster':
            return <ExplorationClusterRow key={item.id} item={item} token={token} t={t} />;
          case 'internal_group':
            return <InternalStepsRow key={item.id} item={item} isStreaming={isStreaming} token={token} t={t} />;
          case 'task_lifecycle':
            return <TaskLifecycleRow key={item.id} item={item} token={token} t={t} />;
          case 'ask_user':
            return <AskUserCard key={item.id} item={item} t={t} />;
          case 'step':
            return <StepRow key={item.id} step={item.step} isLast={isLast}
              isStreaming={isStreaming} token={token} t={t} />;
        }
      })}
    </div>}
  </div>;
}

// ---------- Grouped Step Renderers ----------

function ExplorationClusterRow({ item, token, t }: { item: ExplorationClusterItem; token: Token; t: TranslateFn }) {
  const [open, setOpen] = useState(false);
  const parts: string[] = [];
  if (item.searchCount > 0) {
    parts.push(t('conversation.exploreSearches', { count: item.searchCount }, `${item.searchCount} searches`));
  }
  if (item.fileCount > 0) {
    parts.push(t('conversation.exploreFiles', { count: item.fileCount }, `${item.fileCount} files`));
  }
  if (item.skillCount > 0) {
    parts.push(t('conversation.exploreSkills', { count: item.skillCount }, `${item.skillCount} skills`));
  }
  return (
    <div className={styles.clusterWrap}>
      <UIButton variant="text" size="small" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={styles.clusterButton}>
        <UIIcon name="search" size="xs" color="tertiary" />
        <span className={styles.stepName}>{t('conversation.exploredCodebase', undefined, 'Explored codebase')}</span>
        {parts.length > 0 && <span className={styles.clusterMeta}>· {parts.join(', ')}</span>}
        {item.durationMs > 0 && <span className={styles.clusterDuration}>{formatDurationMs(item.durationMs, t)}</span>}
        <UIIcon name={open ? 'chevron-up' : 'chevron-down'} className={styles.expandChevron} color="tertiary" />
      </UIButton>
      {open && (
        <div className={styles.clusterBody}>
          {item.steps.map((step) => (
            <ToolRow key={step.id} step={step} isStreaming={false} token={token} t={t} />
          ))}
        </div>
      )}
    </div>
  );
}

function InternalStepsRow({ item, isStreaming, token, t }: { item: InternalGroupItem; isStreaming: boolean; token: Token; t: TranslateFn }) {
  const [open, setOpen] = useState(item.failedCount > 0);
  return (
    <div className={styles.clusterWrap}>
      <UIButton
        variant="text"
        size="small"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`${styles.clusterButton} ${styles.clusterButtonQuiet}`}
      >
        <UIIcon name="database" size="xs" color={item.failedCount > 0 ? 'error' : 'tertiary'} />
        <span>{t('conversation.internalStepsCount', { count: item.steps.length }, `Internal steps · ${item.steps.length}`)}</span>
        {item.failedCount > 0 && (
          <span className={styles.errorBadge}>
            {t('conversation.failedCount', { count: item.failedCount }, `${item.failedCount} failed`)}
          </span>
        )}
        <span className={styles.clusterMeta} />
        {item.durationMs > 0 && <span className={styles.clusterDuration}>{formatDurationMs(item.durationMs, t)}</span>}
        <UIIcon name={open ? 'chevron-up' : 'chevron-down'} className={styles.expandChevron} color="tertiary" />
      </UIButton>
      {open && (
        <div className={styles.clusterBody}>
          {item.steps.map((step) => (
            <ToolRow key={step.id} step={step} isStreaming={isStreaming} token={token} t={t} />
          ))}
        </div>
      )}
    </div>
  );
}

function TaskLifecycleRow({ item, token, t }: { item: TaskLifecycleItem; token: Token; t: TranslateFn }) {
  const [open, setOpen] = useState(false);
  const statusLabel = item.status === 'queued'
    ? t('conversation.taskStatus.queued', undefined, 'Queued')
    : item.status === 'running'
      ? t('conversation.taskStatus.running', undefined, 'Running')
      : item.status === 'completed'
        ? t('conversation.taskStatus.completed', undefined, 'Completed')
        : item.status === 'interrupted'
          ? t('conversation.interrupted', undefined, 'Interrupted')
          : t('conversation.taskStatus.failed', undefined, 'Failed');
  const iconColor = item.status === 'failed'
    ? token.colorError
    : item.status === 'running' || item.status === 'interrupted'
      ? 'var(--warning-text)'
      : item.status === 'completed'
        ? 'var(--success-text)'
        : token.colorTextSecondary;
  const hasOutput = item.finalStep.output != null;

  return (
    <div className={styles.stepRow}>
      <UIIcon name="timer" className={styles.stepIconFixed} style={{ color: iconColor }} />
      <div className={styles.flex1Min0}>
        <UIButton
          variant="text"
          size="small"
          aria-expanded={hasOutput ? open : undefined}
          disabled={!hasOutput}
          onClick={() => hasOutput && setOpen((v) => !v)}
          className={styles.toolRowButton}
          style={{ color: token.colorText }}
        >
          <span className={styles.stepName}>{t('conversation.tool.taskSubmit', undefined, 'Background task')}</span>
        </UIButton>
        <p
          className={`${styles.toolSummary} ${hasOutput ? styles.toolSummaryClickable : ''}`}
          style={{ color: token.colorTextSecondary }}
          onClick={() => hasOutput && setOpen((v) => !v)}
        >
          {item.command}
        </p>
        <span className={styles.toolRowRight}>
          <span className={styles.subagentStatusBadge} data-status={item.status}>{statusLabel}</span>
          {item.durationMs > 0 && (
            <span className={styles.toolMetaText} style={{ color: token.colorTextTertiary }}>
              {formatDurationMs(item.durationMs, t)}
            </span>
          )}
          {hasOutput && (
            <span
              className={styles.chevronButton}
              aria-hidden="true"
              onClick={() => setOpen((v) => !v)}
            >
              <UIIcon name={open ? 'chevron-up' : 'chevron-down'} className={styles.expandChevron} color="tertiary" />
            </span>
          )}
        </span>
        {open && hasOutput && (
          <div className={styles.toolDetailsWrap}>
            <TruncatedPre output={item.finalStep.output} token={token} t={t} isError={item.status === 'failed'} />
          </div>
        )}
      </div>
    </div>
  );
}

function AskUserCard({ item, t }: { item: AskUserItem; t: TranslateFn }) {
  return (
    <div className={styles.askUserCard}>
      <div className={styles.askUserHeader}>
        <UIIcon name="message" size="xs" color="secondary" />
        <span>{t('conversation.askUserTitle', undefined, 'Agent question')}</span>
      </div>
      <p className={styles.askUserQuestion}>{item.question}</p>
      {item.answer && (
        <p className={styles.askUserAnswer}>
          <strong>{t('conversation.askUserAnswer', undefined, 'Answer')}:</strong> {item.answer}
        </p>
      )}
    </div>
  );
}

// ---------- ThinkingRow ----------

function safeFileBasename(step: ToolUseStep): string | undefined {
  const input = step.input as Record<string, unknown> | null | undefined;
  const path = input?.path ?? input?.Path ?? input?.filePath ?? input?.file_path ?? input?.file ?? input?.TargetFile;
  const basename = typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined;
  const safe = basename && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(basename)
    && !/secret|token|password|credential|private|key|env/i.test(basename);
  return safe ? basename : undefined;
}

export function actionLabel(step: TurnStep, t: TranslateFn, completed = false): string {
  if (step.type === 'subagent') { return t('conversation.waitingAgent', undefined, 'Waiting for agent…'); }
  if (step.type !== 'tool_use') { return t('conversation.thinking', undefined, 'Thinking…'); }
  const mcp = mcpPresentation(step);
  if (mcp) {
    const label = [localizeMcpLabel(t, mcp.action), mcp.server].filter(Boolean).join(' · ');
    return completed ? label : label + '…';
  }
  const name = normalizeToolName(step.toolName).replace(/ /g, '_');
  if (['fs_read', 'read_file', 'read'].includes(name)) {
    const basename = safeFileBasename(step);
    if (completed) {
      return basename
        ? t('conversation.readFile', { name: basename }, `Read ${basename}`)
        : t('conversation.readFiles', undefined, 'Read files');
    }
    return basename
      ? t('conversation.readingFile', { name: basename }, `Reading ${basename}`)
      : t('conversation.readingFiles', undefined, 'Reading files…');
  }
  if (['grep_search', 'glob_search', 'fs_list', 'list_files', 'list_dir', 'ls', 'find_by_name', 'glob', 'grep'].includes(name)) {
    return completed
      ? t('conversation.searchedFiles', undefined, 'Searched files')
      : t('conversation.searchingFiles', undefined, 'Searching files…');
  }
  if (['web_search', 'search_web'].includes(name)) {
    return completed
      ? t('conversation.searchedWeb', undefined, 'Searched web')
      : t('conversation.searchingWeb', undefined, 'Searching web…');
  }
  if (['web_fetch', 'read_url_content'].includes(name)) {
    return completed
      ? t('conversation.fetchedPage', undefined, 'Fetched page')
      : t('conversation.fetchingPage', undefined, 'Fetching page…');
  }
  if (name.startsWith('browser_') || ['open_browser_url', 'read_browser_page', 'capture_browser_screenshot', 'click_browser_pixel', 'execute_browser_javascript', 'list_browser_pages'].includes(name)) {
    return completed
      ? t('conversation.usedBrowser', undefined, 'Used browser')
      : t('conversation.usingBrowser', undefined, 'Using browser…');
  }
  if (['bash', 'shell', 'shell_exec', 'exec_command', 'run_command', 'command_status', 'send_command_input'].includes(name)) {
    return completed
      ? t('conversation.ranCommand', undefined, 'Ran command')
      : t('conversation.runningCommand', undefined, 'Running command…');
  }
  if (['fs_write', 'fs_patch', 'fs_replace', 'edit_file', 'write_file', 'write', 'edit', 'multi_edit', 'multi_replace_file_content', 'file_change', 'sed_file', 'notebook_edit'].includes(name)) {
    return completed
      ? t('conversation.editedFiles', undefined, 'Edited files')
      : t('conversation.editingFiles', undefined, 'Editing files…');
  }
  if (['thread_send', 'agent_wait', 'delegate', 'send_message', 'invoke_subagent'].includes(name)) {
    return t('conversation.waitingAgent', undefined, 'Waiting for agent…');
  }
  return completed
    ? t('conversation.ranTool', undefined, 'Ran tool')
    : t('conversation.runningTool', undefined, 'Running tool…');
}

function ThinkingRow({ token, t, activity, startedAt, lastActivity, pendingActivity, completedActions }: {
  token: Token; t: TranslateFn; activity: string; startedAt: string; lastActivity?: TurnStep; pendingActivity?: TurnStep; completedActions: number;
}) {
  const fallbackStart = useRef(Date.now());
  const parsedStart = Date.parse(startedAt);
  const start = Number.isFinite(parsedStart) ? parsedStart : fallbackStart.current;
  const [now, setNow] = useState(Date.now);
  const [pausedActivity, setPausedActivity] = useState('');
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!activity) { return; }
    const timer = setTimeout(() => setPausedActivity(activity), 1800);
    return () => clearTimeout(timer);
  }, [activity]);
  const elapsed = Math.max(0, Math.floor((now - start) / 1000));
  if (activity && pausedActivity !== activity) { return null; }
  const completedLabel = lastActivity?.type === 'tool_use' && lastActivity.status === 'done' && lastActivity.success !== false
    ? actionLabel(lastActivity, t, true)
    : undefined;
  const label = activity ? t('conversation.continuing', undefined, 'Continuing…')
    : pendingActivity ? actionLabel(pendingActivity, t)
    : lastActivity?.type === 'tool_use' && (lastActivity.status === 'error' || lastActivity.success === false)
      ? t('conversation.toolFailedContinuing', undefined, 'Tool failed · Continuing…')
    : completedLabel ? t('conversation.completedContinuing', { label: completedLabel }, `${completedLabel} · Continuing…`)
    : completedActions ? t('conversation.continuing', undefined, 'Continuing…')
    : t('conversation.thinking', undefined, 'Thinking…');
  return <div className={styles.thinkingRow} style={{ color: token.colorTextSecondary }}>
    <span role="status">
      <UIShimmerText color={token.colorTextSecondary} highlight={token.colorText}>{label}</UIShimmerText>
    </span>
    {elapsed >= 2 && <span aria-hidden="true" style={{ color: token.colorTextTertiary }}>· {elapsed < 60
      ? t('conversation.durationSeconds', { seconds: elapsed }, `${elapsed}s`)
      : t('conversation.durationMinutes', { minutes: Math.floor(elapsed / 60), seconds: String(elapsed % 60).padStart(2, '0') }, `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, '0')}s`)}</span>}
  </div>;
}

// ---------- StepRow ----------

function StepRow({ step, isStreaming, token, t }: { step: TurnStep; isLast: boolean; isStreaming: boolean; token: Token; t: TranslateFn }) {
  switch (step.type) {
    case 'thinking': {
      const content = step.content?.trim() ?? '';
      if (isNoisyThinking(content)) { return null; }
      return (
        <WorkspaceMarkdown content={content} className={styles.thinkingMarkdown} style={{ color: token.colorTextSecondary }} />
      );
    }

    case 'tool_use':
      return <ToolRow step={step} isStreaming={isStreaming} token={token} t={t} />;

    case 'tool_result':
      return (
        <div className={styles.stepRow}>
          <UIIcon
            name={step.success ? 'check-circle' : 'x-circle'}
            className={styles.stepIcon}
            style={{ color: step.success ? token.colorSuccess : token.colorError }}
          />
          <div className={styles.flex1}>
            <span className={styles.stepText} style={{ color: token.colorTextSecondary }}>
              <span className={styles.stepName} style={{ color: token.colorText }}>{formatToolName(step.toolName, t)}</span>
              {typeof step.durationMs === 'number' && (
                <span className={styles.stepDuration} style={{ color: token.colorTextTertiary }}>{step.durationMs}ms</span>
              )}
            </span>
            {!step.success && step.error && (
              <p className={styles.stepError} style={{ color: token.colorError }}>{step.error}</p>
            )}
          </div>
        </div>
      );

    case 'error':
      return (
        <div className={styles.stepRow}>
          <UIIcon name="alert-circle" className={styles.stepIcon} style={{ color: token.colorError }} />
          <div className={styles.flex1}>
            <span className={styles.errorCode} style={{ color: token.colorError }}>{step.code}</span>
            <p className={styles.stepError} style={{ color: token.colorError }}>{step.message}</p>
          </div>
        </div>
      );

    default:
      return null;
  }
}

// ---------- ToolRow ----------

function ToolRow({ step, isStreaming, token, t }: { step: ToolUseStep; isStreaming: boolean; token: Token; t: TranslateFn }) {
  const [open, setOpen] = useState(false);
  const [showRawDetails, setShowRawDetails] = useState(false);
  const mcp = mcpPresentation(step);

  const isPending = step.status === 'pending';
  const isDone = step.status === 'done';
  const isError = step.status === 'error';
  const isFailed = isDone && step.success === false;
  const isDenied = isPolicyDenial(step);

  const failure = isFailed && !mcp ? shellFailure(step.toolName, step.output, step.metadata) : undefined;
  const preview = mcp && (open || isFailed) ? mcpPreview(step, mcp) : undefined;
  const mcpSummary = mcp && isDone && !isFailed ? mcpInlineSummary(step, mcp) : undefined;
  const meta: ToolMeta = mcp ? (mcpSummary ? { summary: mcpSummary } : {}) : getToolMeta(step, t);
  const hasDiff = isDone && !!step.metadata?.diff;
  const hasOutput = isDone && ((typeof step.output === 'string' ? step.output.trim().length > 0 : step.output != null) || !!failure);
  const input = step.input as Record<string, unknown> | null | undefined;
  const isWriteTool = isWriteLikeTool(step.toolName);
  const hasWriteInput = isWriteTool && isDone && !!(input?.content ?? input?.new_content);
  const canExpand = (!!mcp && !isPending && (hasOutput || isError || Boolean(mcp.query))) || hasOutput || hasDiff || hasWriteInput || isError;

  const iconColor = isPending
    ? (isStreaming ? token.colorTextTertiary : 'var(--warning-text)')
    : isDenied
      ? 'var(--warning-text)'
      : (isError || isFailed)
        ? token.colorError
        : isVerificationTool(step.toolName)
          ? 'var(--success-text)'
          : token.colorTextSecondary;

  const m = step.metadata;
  const exitCode = m?.exitCode ?? failure?.exitCode;
  const showGenericFailBadge = isFailed && !isDenied && !mcp && !(typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0);
  const todoList = (isDone && m?.uiHint === 'todo' && m.structured != null)
    ? (m.structured as Record<string, unknown>).todoList as TodoListData | undefined
    : undefined;
  const planSteps = isDone ? extractRunPlanSteps(step) : [];

  return (
    <div className={styles.stepRow}>
      <UIIcon
        name={mcp ? (mcp.kind === 'call' ? 'plug' : 'search') : toolIconName(step.toolName)}
        className={styles.stepIconFixed}
        style={{ color: iconColor }}
      />
      <div className={styles.flex1Min0}>
        <UIButton variant="text" size="small" aria-expanded={canExpand ? open : undefined}
          onClick={() => canExpand && setOpen((v) => !v)}
          disabled={!canExpand}
          className={styles.toolRowButton}
          style={{ color: token.colorText }}
        >
          <span className={styles.stepName}>{mcp ? localizeMcpLabel(t, mcp.action) : formatToolName(step.toolName, t)}</span>
          {mcp?.server && (
            <span className={styles.mcpServerMuted}>{mcp.server}</span>
          )}
        </UIButton>

        {meta.summary && (
          <p
            className={`${styles.toolSummary} ${!meta.filePath && canExpand ? styles.toolSummaryClickable : ''}`}
            style={{ color: token.colorTextSecondary }}
            onClick={() => { if (!meta.filePath && canExpand) { setOpen((v) => !v); } }}
          >
            {meta.filePath
              ? <CopyPath path={meta.filePath} label={meta.summary} token={token} t={t} />
              : meta.summary}
          </p>
        )}

        <span className={styles.toolRowRight}>
          {isDenied && (
            <span className={styles.policyBadge}>
              {t('conversation.policyDenied', undefined, 'Blocked by policy')}
            </span>
          )}
          {showGenericFailBadge && (
            <span className={styles.errorBadge}>
              {t('conversation.checkFailedBadge', undefined, 'Failed')}
            </span>
          )}
          {meta.badge && (
            <span className={styles.toolBadge} style={{ color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM }}>
              {meta.badge}
            </span>
          )}
          {isDone && !meta.badge && typeof m?.resultCount === 'number' && Number.isFinite(m.resultCount) && (
            <span className={styles.toolBadge} style={{ color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM }}>
              {isWriteTool
                ? t('conversation.filesCount', { count: m.resultCount }, `${m.resultCount} files`)
                : t('conversation.resultCount', { count: m.resultCount }, '{count, plural, one {# result} other {# results}}')}
            </span>
          )}
          {isDone && typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0 && (
            <span className={styles.toolBadge} style={{ color: token.colorError, background: token.colorErrorBg, borderRadius: token.borderRadiusSM }}>
              {t('conversation.exitCode', { code: exitCode }, `exit ${exitCode}`)}
            </span>
          )}
          {isDone && ((m?.linesAdded ?? 0) > 0 || (m?.linesRemoved ?? 0) > 0) && (
            <span className={styles.diffStatsBadge}>
              {m?.linesAdded != null && m.linesAdded > 0 && (
                <span className={styles.diffAdded}>+{m.linesAdded}</span>
              )}
              {m?.linesRemoved != null && m.linesRemoved > 0 && (
                <span className={styles.diffRemoved}>-{m.linesRemoved}</span>
              )}
            </span>
          )}
          {isPending && (
            <span className={styles.toolMetaText} style={{ color: isStreaming ? token.colorTextSecondary : 'var(--warning-text)' }}>
              {isStreaming
                ? t('conversation.running', undefined, 'Running')
                : t('conversation.interrupted', undefined, 'Interrupted')}
            </span>
          )}
          {!isPending && typeof step.durationMs === 'number' && (
            <span className={styles.toolMetaText} style={{ color: token.colorTextTertiary }}>{formatDurationMs(step.durationMs, t)}</span>
          )}
          {canExpand && (
            <span
              className={styles.chevronButton}
              aria-hidden="true"
              onClick={() => setOpen((v) => !v)}
            >
              <UIIcon name={open ? 'chevron-up' : 'chevron-down'} className={styles.expandChevron} style={{ color: token.colorTextTertiary }} />
            </span>
          )}
        </span>

        {todoList != null && <TodoView todoList={todoList} token={token} t={t} />}
        {planSteps.length > 0 && <RunPlanView steps={planSteps} t={t} />}

        {isError && step.error && (
          <p className={styles.stepError} style={{ color: token.colorError }}>{step.error}</p>
        )}
        {isFailed && (!open || mcp) && hasOutput && (
          <p className={styles.stepErrorWrap} style={{ color: isDenied ? 'var(--warning-text)' : token.colorError }}>
            {isDenied
              ? formatPolicyDenialMessage(step.output, t)
              : preview
                ? localizeMcpLabel(t, preview.failure)
                : failure?.summary ?? String(step.output)}
          </p>
        )}

        {open && preview ? (() => {
          const hasQueryLine = Boolean(mcp?.query && preview.rows[0]?.name !== mcp.query && mcp.query !== meta.summary);
          const hasHumanPreview = Boolean(
            hasQueryLine
            || (!isFailed && preview.text)
            || (!isFailed && preview.rows.length > 0)
            || (!isFailed && preview.fields.length > 0),
          );
          return (
            <div className={styles.mcpExpandedPanel}>
              {hasQueryLine && (
                <UITypographyText type="secondary" className={styles.mcpQueryLine}>{mcp!.query}</UITypographyText>
              )}
              {!isFailed && preview.text && (
                <UITypographyText className={styles.mcpTextLine}>{localizeMcpLabel(t, preview.text)}</UITypographyText>
              )}
              {!isFailed && preview.rows.length > 0 && (
                <UIList size="small" split={false} dataSource={preview.rows} renderItem={item => (
                  <UIListItem className={styles.mcpPreviewItem}>
                    <UIStack spacing={0}>
                      <UIFlex gap={2} wrap="wrap" align="center">
                        <UITypographyText>{item.name}</UITypographyText>
                        {item.status && <UIBadge variant={item.status === 'failed' ? 'error' : item.status === 'success' ? 'success' : 'default'}>{item.status}</UIBadge>}
                      </UIFlex>
                      {item.description && <UITypographyText type="secondary">{item.description}</UITypographyText>}
                    </UIStack>
                  </UIListItem>
                )} />
              )}
              {!isFailed && preview.rows.length === 0 && preview.fields.length > 0 && (
                <dl className={styles.mcpFieldGrid}>
                  {preview.fields.map((field) => (
                    <React.Fragment key={field.label}>
                      <dt className={styles.mcpFieldLabel}>{field.label}</dt>
                      <dd className={styles.mcpFieldValue}>{field.value}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              )}
              {preview.more > 0 && (
                <UITypographyText type="secondary" className={styles.mcpMoreLine}>
                  {t('conversation.moreResults', { count: preview.more }, '{count, plural, one {+# more result} other {+# more results}}')}
                </UITypographyText>
              )}
              {hasHumanPreview ? (
                <>
                  <UIButton
                    size="small"
                    variant="text"
                    className={styles.rawDetailsToggle}
                    aria-expanded={showRawDetails}
                    onClick={() => setShowRawDetails((v) => !v)}
                  >
                    <UIIcon name={showRawDetails ? 'chevron-up' : 'code'} size="xs" color="tertiary" />
                    <span>{t('conversation.technicalDetails', undefined, 'Technical details')}</span>
                  </UIButton>
                  {showRawDetails && (
                    <UIJsonViewer data={preview.details} wrapLines className={styles.jsonPreview} />
                  )}
                </>
              ) : (
                <UIJsonViewer data={preview.details} wrapLines className={styles.jsonPreview} />
              )}
            </div>
          );
        })() : open && (
          <div className={styles.toolDetailsWrap}>
            <ToolDetails step={failure ? { ...step, output: failure.details } : step} hasDiff={hasDiff} hasOutput={hasOutput} token={token} t={t} />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- TruncatedPre ----------

function renderOutputWithFileLinks(
  text: string,
  openFile: ReturnType<typeof useWorkspaceFileOpener>,
): React.ReactNode {
  if (!openFile) { return text; }
  const refs = extractWorkspaceFileReferences(text);
  if (refs.length === 0) { return text; }
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  refs.forEach((ref, idx) => {
    if (ref.index > cursor) {
      nodes.push(text.slice(cursor, ref.index));
    }
    nodes.push(
      <button
        key={`${idx}-${ref.index}`}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          openFile(ref.path, ref.highlightLines);
        }}
        style={{
          border: 'none',
          background: 'transparent',
          padding: 0,
          margin: 0,
          color: 'inherit',
          font: 'inherit',
          textDecoration: 'underline',
          textDecorationStyle: 'dotted',
          textUnderlineOffset: '2px',
          cursor: 'pointer',
        }}
      >
        {ref.raw}
      </button>,
    );
    cursor = ref.index + ref.length;
  });
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function TruncatedPre({ output, token, t, isError }: { output: unknown; token: Token; t: TranslateFn; isError?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const openFile = useWorkspaceFileOpener();
  const limit = expanded ? 20_000 : 2_000;
  const formatted = formatOutputWithTruncation(output, limit);
  const fullInfo = formatOutputWithTruncation(output, Number.MAX_SAFE_INTEGER);
  const canToggle = fullInfo.totalChars > 2_000;

  return (
    <div style={{ borderRadius: token.borderRadius, overflow: 'hidden', background: isError ? token.colorErrorBg : token.colorFillSecondary }}>
      <pre
        className={styles.codePre}
        style={{
          color: token.colorText,
          ...(isError ? { borderInlineStart: '3px solid ' + token.colorError } : {}),
        }}
      >
        {renderOutputWithFileLinks(formatted.text, openFile)}
      </pre>
      {canToggle && (
        <div className={styles.truncationBar}>
          <span>
            {t(
              'conversation.outputTruncated',
              { shown: formatted.text.length, total: fullInfo.totalChars },
              `Showing ${formatted.text.length} of ${fullInfo.totalChars} chars`,
            )}
          </span>
          <UIButton size="small" variant="text" onClick={() => setExpanded(v => !v)}>
            {expanded
              ? t('conversation.showLessOutput', undefined, 'Collapse')
              : t('conversation.showFullOutput', undefined, 'Show full')}
          </UIButton>
        </div>
      )}
    </div>
  );
}

// ---------- ToolDetails ----------

function ToolDetails({ step, hasDiff, hasOutput, token, t }: { step: ToolUseStep; hasDiff: boolean; hasOutput: boolean; token: Token; t: TranslateFn }) {
  const input = step.input as Record<string, unknown> | null | undefined;
  const toolLower = step.toolName.toLowerCase();

  const isWrite = isWriteLikeTool(step.toolName);
  const isRead = toolLower.includes('read');
  const isShell = toolLower.includes('bash') || toolLower.includes('exec') || toolLower.includes('shell') || toolLower.includes('run');
  const isSearch = toolLower.includes('grep') || toolLower.includes('search') || toolLower.includes('glob') || toolLower.includes('list') || toolLower.includes('rag') || toolLower.includes('find') || toolLower.includes('web_fetch') || toolLower.includes('read_url') || toolLower === 'ls' || toolLower.includes('dir');

  const codePreStyle: React.CSSProperties = {
    borderRadius: token.borderRadius,
  };

  if (hasOutput && step.success === false) {
    return <TruncatedPre output={step.output} token={token} t={t} isError />;
  }

  if (isWrite) {
    if (hasDiff) { return <DiffView diff={step.metadata!.diff!} token={token} />; }
    const content = (input?.content ?? input?.new_content ?? input?.text) as string | undefined;
    if (content) {
      const filePath = (input?.path ?? input?.Path ?? input?.filePath ?? input?.file_path ?? input?.file ?? input?.TargetFile) as string | undefined;
      const ext = filePath ? filePath.split('.').pop() : undefined;
      return (
        <div>
          {filePath && (
            <div className={styles.fileHeader} style={{ color: token.colorTextTertiary, background: token.colorFillSecondary, borderRadius: `${token.borderRadius}px ${token.borderRadius}px 0 0` }}>
              {filePath}
            </div>
          )}
          <pre
            style={{ ...codePreStyle, background: token.colorFillSecondary, borderRadius: filePath ? `0 0 ${token.borderRadius}px ${token.borderRadius}px` : token.borderRadius }}
            className={[styles.codePre, ext ? `lang-${ext}` : undefined].filter(Boolean).join(' ')}
          >{String(content)}</pre>
        </div>
      );
    }
    if (hasOutput) {
      return <TruncatedPre output={step.output} token={token} t={t} />;
    }
    return null;
  }

  if ((isRead || isShell || isSearch) && hasOutput) {
    return <TruncatedPre output={step.output} token={token} t={t} />;
  }

  if (hasDiff) { return <DiffView diff={step.metadata!.diff!} token={token} />; }
  if (hasOutput) {
    const formatted = formatOutputWithTruncation(step.output, 2_000);
    return <WorkspaceMarkdown content={formatted.text} className={styles.markdownOutput} />;
  }
  return null;
}

// ---------- DiffView ----------

function stripGitDiffPreamble(diff: string): string[] {
  const lines = diff.split('\n');
  const hasBody = lines.some((l) => l.startsWith('@@') || (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---')));
  if (!hasBody) { return lines; }
  return lines.filter((line) =>
    !line.startsWith('diff --git ')
    && !line.startsWith('index ')
    && !line.startsWith('--- ')
    && !line.startsWith('+++ '),
  );
}

function DiffView({ diff, token }: { diff: string; token: Token }) {
  const lines = stripGitDiffPreamble(diff);
  return (
    <pre
      className={styles.diffPre}
      style={{
        borderRadius: token.borderRadius,
        background: token.colorFillSecondary,
      }}
    >
      {lines.map((line, i) => {
        const lineClass =
          line.startsWith('+')
            ? `${styles.diffLine} ${styles.diffLineAdd}`
            : line.startsWith('-')
              ? `${styles.diffLine} ${styles.diffLineDel}`
              : line.startsWith('@@')
                ? `${styles.diffLine} ${styles.diffLineHunk}`
                : styles.diffLine;
        return <span key={i} className={lineClass}>{line}{'\n'}</span>;
      })}
    </pre>
  );
}

// ---------- CopyPath ----------

function CopyPath({ path, label, token, t }: { path: string; label: string; token: Token; t: TranslateFn }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (!feedback) { return; }
    const timer = setTimeout(() => setFeedback(null), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  return <span className={styles.copyPathWrap}>
    <UIButton size="small" variant="text" aria-label={t('conversation.copyPathAria', { path }, `Copy path ${path}`)} title={path}
      className={styles.copyPathButton}
      style={{ fontFamily: token.fontFamilyCode, color: token.colorTextSecondary }}
      onClick={async () => {
        try { await navigator.clipboard.writeText(path); setFeedback('copied'); }
        catch { setFeedback('failed'); }
      }}>{path || label}</UIButton>
    <span role="status" className={styles.copyPathStatus}>{feedback === 'copied' ? t('conversation.copied', undefined, 'Copied') : feedback === 'failed' ? t('conversation.copyFailed', undefined, 'Could not copy') : ''}</span>
  </span>;
}

// ---------- FileChangesBlock ----------

interface FileChangesBlockProps {
  sessionId: string;
  runId: string;
  turnId: string;
  fileChanges: FileChangeSummary[];
  token: Token;
  t: TranslateFn;
}

function FileChangesBlock({ sessionId, runId, turnId, fileChanges, token, t }: FileChangesBlockProps) {
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const rollback = useMutateData<{ runId?: string; changeIds?: string[] }, { rolledBack: number; skipped: number; conflicts: unknown[] }>(
    `/v1/plugins/agents/sessions/${sessionId}/rollback`, 'POST',
  );
  const approve = useMutateData<{ runId?: string; changeIds?: string[] }, { approved: number }>(
    `/v1/plugins/agents/sessions/${sessionId}/approve`, 'POST',
  );

  const visible = fileChanges.filter((c) => !dismissed.has(c.changeId) && !c.approved);
  if (visible.length === 0) { return null; }

  const handleRollback = () => {
    UIModalConfirm({
      title: t('conversation.rollbackTitle', undefined, 'Rollback changes?'),
      content: t('conversation.rollbackContent', { count: visible.length }, '{count, plural, one {This will revert # file to the state before the agent run.} other {This will revert # files to the state before the agent run.}}'),
      okText: t('conversation.rollbackOk', undefined, 'Rollback'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel', undefined, 'Cancel'),
      onOk: async () => {
        try {
          const result = await rollback.mutateAsync({ runId });
          if (result.conflicts?.length) {
            console.warn(`Rolled back: ${result.rolledBack}, skipped: ${result.skipped}`);
          }
          setDismissed(new Set(visible.map((c) => c.changeId)));
        } catch {
          console.error('Failed to rollback changes');
        }
      },
    });
  };

  const handleApprove = async () => {
    try {
      await approve.mutateAsync({ runId });
      setDismissed(new Set(visible.map((c) => c.changeId)));
    } catch {
      console.error('Failed to approve changes');
    }
  };

  const approveAllLabel = t('conversation.approveAll', undefined, 'Approve all');
  const rollbackAllLabel = t('conversation.rollbackAll', undefined, 'Rollback all');

  return (
    <div className={styles.changesCard}>
      <div className={styles.changesHeader}>
        <span className={styles.changesTitleRow}>
          <UIIcon name="FileOutlined" size="xs" color="secondary" />
          <UITypographyText className={styles.changesTitle}>
            {t('conversation.filesChanged', { count: visible.length }, '{count, plural, one {# file changed} other {# files changed}}')}
          </UITypographyText>
        </span>
        <span className={styles.changesActionGroup}>
          <UIButton size="small" variant="text" aria-label={approveAllLabel}
            onClick={() => void handleApprove()} disabled={approve.isLoading || rollback.isLoading}
            icon={<UIIcon name="CheckOutlined" size="xs" />}>
            {approveAllLabel}
          </UIButton>
          <UIButton size="small" variant="text" danger aria-label={rollbackAllLabel}
            onClick={handleRollback} disabled={rollback.isLoading || approve.isLoading}
            icon={<UIIcon name="UndoOutlined" size="xs" />}>
            {rollbackAllLabel}
          </UIButton>
        </span>
      </div>
      <ul className={styles.fileChangeList}>
        {visible.map((change) => (
          <FileChangeRow
            key={change.changeId}
            change={change}
            sessionId={sessionId}
            turnId={turnId}
            onDismiss={() => setDismissed((prev) => new Set([...prev, change.changeId]))}
            token={token}
            t={t}
          />
        ))}
      </ul>
    </div>
  );
}

// ---------- FileChangeRow ----------

interface FileChangeRowProps {
  change: FileChangeSummary;
  sessionId: string;
  turnId: string;
  onDismiss: () => void;
  token: Token;
  t: TranslateFn;
}

function FileChangeRow({ change, sessionId, turnId, onDismiss, token, t }: FileChangeRowProps) {
  const [open, setOpen] = useState(false);
  const rollback = useMutateData<{ changeIds: string[] }, { rolledBack: number; skipped: number; conflicts: unknown[] }>(
    `/v1/plugins/agents/sessions/${sessionId}/rollback`, 'POST',
  );
  const approve = useMutateData<{ changeIds: string[] }, { approved: number }>(
    `/v1/plugins/agents/sessions/${sessionId}/approve`, 'POST',
  );

  const diffUrl = open ? `/v1/plugins/agents/sessions/${sessionId}/changes/${encodeURIComponent(change.changeId)}/diff?turnId=${encodeURIComponent(turnId)}` : '';
  const { data: diffData, isLoading: diffLoading, isError: diffError, refetch: refetchDiff } = useData<{ diff: string }>(diffUrl, { enabled: open });

  const handleRollback = (e: React.MouseEvent) => {
    e.stopPropagation();
    UIModalConfirm({
      title: t('conversation.rollbackFileTitle', undefined, 'Rollback file?'),
      content: change.filePath,
      okText: t('conversation.rollbackOk', undefined, 'Rollback'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel', undefined, 'Cancel'),
      onOk: async () => {
        try {
          await rollback.mutateAsync({ changeIds: [change.changeId] });
          onDismiss();
        } catch {
          console.error('Failed to rollback file');
        }
      },
    });
  };

  const handleApprove = (e: React.MouseEvent) => {
    e.stopPropagation();
    approve.mutateAsync({ changeIds: [change.changeId] }).then(onDismiss).catch(() => {
      console.error('Failed to approve file');
    });
  };

  const opLabel = change.isNew
    ? t('conversation.tagNew', undefined, 'new')
    : change.operation === 'delete'
      ? t('conversation.tagDel', undefined, 'del')
      : t('conversation.tagMod', undefined, 'mod');
  const opShort = change.isNew ? 'A' : change.operation === 'delete' ? 'D' : 'M';
  const opTag = change.isNew
    ? <UITag variant="success" className={styles.fileChangeTag}><span className={styles.tagFull}>{opLabel}</span><span className={styles.tagShort} aria-hidden="true">{opShort}</span></UITag>
    : change.operation === 'delete'
      ? <UITag variant="error" className={styles.fileChangeTag}><span className={styles.tagFull}>{opLabel}</span><span className={styles.tagShort} aria-hidden="true">{opShort}</span></UITag>
      : <UITag variant="info" className={styles.fileChangeTag}><span className={styles.tagFull}>{opLabel}</span><span className={styles.tagShort} aria-hidden="true">{opShort}</span></UITag>;

  const approveLabel = t('conversation.approve', undefined, 'Approve');
  const rollbackLabel = t('conversation.rollback', undefined, 'Rollback');

  return (
    <li className={styles.fileChangeItem}>
      <div
        className={styles.fileChangeRow}
        style={{
          borderRadius: token.borderRadiusSM,
          background: open ? token.colorFillSecondary : 'transparent',
        }}
      >
        <UIButton variant="text" size="small" aria-expanded={open} aria-label={t('conversation.viewDiffAria', { path: change.filePath }, `View diff for ${change.filePath}`)}
          onClick={() => setOpen(value => !value)}
          className={styles.fileChangeButton}>
          {opTag}
          <span className={styles.fileChangeTextStack}>
            <span className={styles.fileChangeName} style={{ color: token.colorText }}>
              {change.filePath.split('/').pop() ?? change.filePath}
            </span>
            {change.filePath.includes('/') && (
              <span className={styles.fileChangeDir} style={{ color: token.colorTextTertiary }}>
                {change.filePath.slice(0, change.filePath.lastIndexOf('/'))}
              </span>
            )}
          </span>
        </UIButton>
        {!change.approved && (
          <div className={styles.fileChangeActions} onClick={(e: React.MouseEvent) => e.stopPropagation()}>
            <UIButton size="small" variant="text" onClick={handleApprove} disabled={approve.isLoading}
              aria-label={approveLabel} title={approveLabel} icon={<UIIcon name="CheckOutlined" color="success" />} />
            <UIButton size="small" variant="text" danger onClick={handleRollback} disabled={rollback.isLoading}
              aria-label={rollbackLabel} title={rollbackLabel} icon={<UIIcon name="CloseOutlined" />} />
          </div>
        )}
      </div>
      {open && (
        <div className={styles.fileChangeDiff}>
          {diffLoading && <UISkeletonDetail variant="code" />}
          {diffData?.diff && <DiffView diff={diffData.diff} token={token} />}
          {diffError && <span className={styles.diffError} style={{ color: token.colorError }}>{t('conversation.diffLoadError', undefined, 'Failed to load diff')} <UIButton size="small" onClick={() => void refetchDiff()}>{t('conversation.retryDiff', undefined, 'Retry diff')}</UIButton></span>}
        </div>
      )}
    </li>
  );
}

// ---------- TodoView ----------

interface TodoItemData {
  id: string;
  description: string;
  status: 'pending' | 'in-progress' | 'completed' | 'blocked';
  priority: 'low' | 'medium' | 'high';
}

interface TodoListData {
  sessionId: string;
  items: TodoItemData[];
}

const TODO_STATUS_ICON: Record<string, { name: string; color: 'success' | 'error' | 'tertiary' | 'inherit'; spin?: boolean }> = {
  completed: { name: 'check-circle', color: 'success' },
  'in-progress': { name: 'loader', color: 'inherit', spin: true },
  blocked: { name: 'x-circle', color: 'error' },
  pending: { name: 'circle', color: 'tertiary' },
};

function TodoView({ todoList, t }: { todoList?: TodoListData; token: Token; t: TranslateFn }) {
  if (!todoList?.items?.length) { return null; }
  const completed = todoList.items.filter((i) => i.status === 'completed').length;
  const todoStatusLabels: Record<TodoItemData['status'], string> = {
    completed: t('todo.status.completed', undefined, 'Completed'),
    'in-progress': t('todo.status.inProgress', undefined, 'In progress'),
    blocked: t('todo.status.blocked', undefined, 'Blocked'),
    pending: t('todo.status.pending', undefined, 'Pending'),
  };
  return (
    <div className={styles.todoBox}>
      <div className={styles.todoHeader}>
        <span className={styles.todoCount}>
          {t('conversation.planHeader', { done: completed, total: todoList.items.length }, `Run plan · ${completed}/${todoList.items.length}`)}
        </span>
      </div>
      <ul className={styles.checklist}>
        {todoList.items.map((item) => {
          const spec = TODO_STATUS_ICON[item.status] ?? { name: 'circle', color: 'tertiary' as const };
          const statusLabel = todoStatusLabels[item.status] ?? item.status;
          const textClass = item.status === 'completed'
            ? styles.todoTextDone
            : item.status === 'pending' || item.status === 'blocked'
              ? styles.todoTextMuted
              : styles.todoText;
          return (
            <li key={item.id} className={styles.checklistItem}>
              <span className={styles.todoBullet}>
                <UIIcon name={spec.name} size="xs" color={spec.color} spin={spec.spin} />
                <span className={styles.srOnly}>{statusLabel}: </span>
              </span>
              <span className={textClass}>{item.description}</span>
              {item.priority !== 'medium' && (
                <span className={styles.todoPriority}>
                  {item.priority === 'high'
                    ? t('todo.priority.high', undefined, 'high')
                    : t('todo.priority.low', undefined, 'low')}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------- RunPlanView ----------

function RunPlanView({ steps, t }: { steps: RunPlanStep[]; t: TranslateFn }) {
  const completed = steps.filter((s) => s.status === 'completed').length;
  return (
    <div className={styles.todoBox}>
      <div className={styles.todoHeader}>
        <span className={styles.todoCount}>
          {t('conversation.planHeader', { done: completed, total: steps.length }, `Run plan · ${completed}/${steps.length}`)}
        </span>
      </div>
      <ul className={styles.checklist}>
        {steps.map((item, idx) => {
          const iconName = item.status === 'completed' ? 'check-circle' : item.status === 'in_progress' ? 'loader' : 'circle';
          const iconColor = item.status === 'completed' ? 'success' : item.status === 'in_progress' ? 'inherit' : 'tertiary';
          const statusLabel = item.status === 'completed'
            ? t('todo.status.completed', undefined, 'Completed')
            : item.status === 'in_progress'
              ? t('todo.status.inProgress', undefined, 'In progress')
              : t('todo.status.pending', undefined, 'Pending');
          const textClass = item.status === 'completed'
            ? styles.todoTextDone
            : item.status === 'pending'
              ? styles.todoTextMuted
              : styles.todoText;
          return (
            <li key={`${idx}-${item.label}`} className={styles.checklistItem}>
              <span className={styles.todoBullet}>
                <UIIcon name={iconName} size="xs" color={iconColor} spin={item.status === 'in_progress'} />
                <span className={styles.srOnly}>{statusLabel}: </span>
              </span>
              <span className={textClass}>{item.label}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------- Helpers ----------

function isNoisyThinking(content: string): boolean {
  const t = content.trim().toLowerCase();
  if (t === '[executing tools...]' || t === '[thinking...]' || t === '[planning...]' || t === '[analyzing...]') { return true; }
  if (t === 'analyzing context and choosing the next step.') { return true; }
  if (t.startsWith('checking facts with tool:') || t.startsWith('running step with tool:') || t.startsWith('running the next step')) { return true; }
  if (t === 'done.' || t === 'ok.' || t === 'done' || t === 'ok') { return true; }
  return false;
}

function isInternalProgressText(content: string): boolean {
  return isNoisyThinking(content);
}
