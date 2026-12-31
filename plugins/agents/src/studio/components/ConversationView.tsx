import React, { useState, useEffect, useRef } from 'react';
import { cleanShellText, shellFailure } from '../../contracts/shell-diagnostics.js';
import { BranchTurn } from './ContextInspector';
import { mcpPresentation, mcpPreview } from '../mcp-presentation.js';
import type { Turn, TurnStep, FileChangeSummary, ToolUseStep } from '../../contracts/index.js';
import { unstreamedReportAnswer, publicAssistantText, publicAssistantTextSteps } from '../../contracts/turn.js';
import {
  useUITheme,
  useMutateData,
  useData,
  usePluginI18n,
  UISkeletonDetail,
  UISkeletonList,
  UIModalConfirm,
  UIPopover,
  UITooltip,
  UITag,
  UITypographyText,
  UIFlex,
  UIStack, UIAccordion, UIJsonViewer, UIBadge,
  UIList,
  UIListItem,
  UIIcon,
  UIButton,
  UIShimmerText,
  UISurfaceSlot,
  type StudioSurfaceDescriptor,
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import styles from './ConversationView.module.css';

type Token = ReturnType<typeof useUITheme>['token'];
type TranslateFn = ReturnType<typeof usePluginI18n>['t'];

function localizeMcpLabel(t: TranslateFn, text: string): string {
  switch (text) {
    case 'Tool Search': return t('conversation.mcpToolSearch', undefined, 'Tool Search');
    case 'Search tools': return t('conversation.mcpSearchTools', undefined, 'Search tools');
    case 'Call tool': return t('conversation.mcpCallTool', undefined, 'Call tool');
    case 'Operation failed': return t('conversation.mcpOperationFailed', undefined, 'Operation failed');
    case 'No results': return t('conversation.mcpNoResults', undefined, 'No results');
    case 'No matching tools': return t('conversation.mcpNoMatchingTools', undefined, 'No matching tools');
    default: return text;
  }
}

interface ConversationViewProps {
  turns: Turn[];
  isLoading?: boolean;
  isError?: boolean;
  onRetry?: () => void;
  onRetryTurn?: (turn: Turn) => void;
  onInsertDraft?: (text: string) => void;
  onOpenSurface?: (descriptor: StudioSurfaceDescriptor) => void;
  sessionId?: string | null;
  onBranch?: (id: string) => void;
}

export function ConversationView({ turns, isLoading, isError, onRetry, onRetryTurn, onInsertDraft, onOpenSurface, sessionId, onBranch }: ConversationViewProps) {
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
        <TurnView key={turn.id} turn={turn} sessionId={sessionId} token={token} t={t} locale={locale} onBranch={onBranch} onRetryTurn={onRetryTurn} onInsertDraft={onInsertDraft} onOpenSurface={onOpenSurface} />
      ))}
    </div>
  );
}

// ---------- TurnView ----------

const TurnView = React.memo(function TurnView({ turn, sessionId, token, t, locale, onBranch, onRetryTurn, onInsertDraft, onOpenSurface }: {
  turn: Turn; sessionId?: string | null; token: Token; t: TranslateFn; locale: string; onBranch?: (id: string) => void; onRetryTurn?: (turn: Turn) => void; onInsertDraft?: (text: string) => void; onOpenSurface?: (descriptor: StudioSurfaceDescriptor) => void;
}) {
  const isUser = turn.type === 'user';
  const isStreaming = turn.status === 'streaming';
  const textSteps = isUser ? turn.steps.filter((s) => s.type === 'text') : publicAssistantTextSteps(turn);
  const visibleTextSteps = textSteps.filter(
    (s) => s.content?.trim() && (isUser || !isInternalProgressText(s.content)),
  );
  const answer = !isUser ? unstreamedReportAnswer(turn, visibleTextSteps.map(s => s.content.trim())) : undefined;
  const message = [...visibleTextSteps.map(s => s.content), ...(answer ? [answer] : [])].join('\n\n');
  const copyMessage = isUser ? message : publicAssistantText(turn);
  const errorSteps = turn.steps.filter(s => s.type === 'error');
  const failureMessage = turn.error?.message ?? errorSteps[0]?.message;
  const showFailure = turn.status === 'failed' || !!turn.error;
  const actionSteps = turn.steps.filter(
    (s) => s.type !== 'text' && s.type !== 'thinking' && !(s.type === 'tool_use' && s.toolName === 'report')
      && !(showFailure && s.type === 'error' && s.message === failureMessage)
      && !(turn.metadata?.toolConfirmations?.length && s.type === 'tool_use' && s.status === 'pending'),
  );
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
  for (const step of actionSteps) {
    if (step.type === 'tool_use' && Array.isArray(step.metadata?.surfaces)) {
      for (const surface of step.metadata.surfaces) {
        if (surface && typeof surface.instanceId === 'string') {
          surfaceMap.set(surface.instanceId, surface);
        }
      }
    }
  }
  const inlineSurfaces = Array.from(surfaceMap.values()).filter((s) => s.placement === 'inline');
  const sectionStyle: React.CSSProperties = {
    color: token.colorText,
  };

  return (
    <div className={`${styles.turnWrap} ${isUser ? styles.turnUser : styles.turnAssistant}`}>
      {isUser ? (
        <div
          className={styles.userBubble}
          style={{
            background: token.colorFill,
            border: `1px solid ${token.colorBorderSecondary}`,
            borderRadius: token.borderRadiusLG,
            color: token.colorText,
          }}
        >{message}</div>
      ) : (
        <>
          {actionSteps.length > 0 && <ToolGroup steps={actionSteps} isStreaming={isStreaming} token={token} t={t} />}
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
              {onRetryTurn && !isStreaming && (
                <div className={styles.retryRow}>
                  <UIButton size="small" onClick={() => onRetryTurn(turn)}>
                    {t('common.retry', undefined, 'Retry')}
                  </UIButton>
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
          {inlineSurfaces.length > 0 && (
            <div className={styles.turnSection} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {inlineSurfaces.map((surface) => (
                <UISurfaceSlot
                  key={surface.instanceId}
                  descriptor={surface}
                  placement="inline"
                  bridge={{
                    insertDraft: onInsertDraft,
                    openInspector: onOpenSurface ? (desc) => onOpenSurface(desc ?? surface) : undefined,
                  }}
                />
              ))}
            </div>
          )}
          {isStreaming && !turn.metadata?.toolConfirmations?.length && <ThinkingRow token={token} t={t} activity={textActivity} startedAt={turn.startedAt}
            lastActivity={lastActivity} pendingActivity={pendingActivity} completedActions={completedActions} />}
          {!isStreaming && check && (
            <UITypographyText type={check.status === 'failed' ? 'danger' : 'secondary'}>
              {check.status === 'unverified'
                ? t('conversation.changesUnverified', undefined, 'Changes saved without an independent check.')
                : check.tool + ' · ' + (check.status === 'passed'
                  ? t('conversation.checkPassed', undefined, 'Check passed')
                  : check.status === 'failed'
                    ? t('conversation.checkFailed', undefined, 'Check failed')
                    : t('conversation.checkPending', undefined, 'Final changes still need a check'))}
            </UITypographyText>
          )}
          {showFileChanges && <FileChangesBlock sessionId={sessionId!} runId={runId!}
            turnId={turn.id} fileChanges={fileChanges!} token={token} t={t} />}
        </>
      )}
      {!isStreaming && (message || (!isUser && turn.metadata?.model) || (sessionId && onBranch)) && (
        <div role="group" aria-label={t('conversation.messageActionsAria', undefined, 'Message actions')} className={styles.messageActions} style={{ color: token.colorTextSecondary }}>
          {copyMessage && <CopyMessage message={copyMessage} t={t} />}
          {!isUser && turn.metadata?.model && <ResponseDetails turn={turn} t={t} locale={locale} />}
          {sessionId && onBranch && <BranchTurn sessionId={sessionId} turnId={turn.id} onBranch={onBranch} />}
        </div>
      )}
    </div>
  );
});

const LiveMarkdown = React.memo(function LiveMarkdown({ content }: { content: string; streaming: boolean }) {
  return <WorkspaceMarkdown content={content} style={{ padding: 0 }} />;
});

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
  const counts: Record<string, number> = {};
  for (const s of steps) {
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
  const runningCount = visible.filter(step => (step.type === 'tool_use' && step.status === 'pending')
    || (step.type === 'subagent' && step.status === 'running')).length;
  const expanded = open;
  const errors = visible.flatMap(step => step.type === 'tool_use' && step.status === 'error' && step.error ? [step.error] : []);
  if (!visible.length) { return null; }
  const summaryParts = Object.entries(summarizeTools(visible, t)).map(([name, count]) => count > 1 ? `${name} ×${count}` : name);
  const totalDurationMs = visible.reduce(
    (sum, step) => sum + (step.type === 'tool_use' ? (step.durationMs ?? 0) : 0), 0,
  );
  const compact = isStreaming && actions.length === 1 && failedCount === 0;
  return <div className={styles.minWidth0}>
    <UIButton size="small" variant="text" aria-expanded={expanded}
      onClick={() => setOpen(value => !value)}
      className={styles.toolGroupButton}
      style={{ color: token.colorTextSecondary }}>
      <UIIcon name={expanded ? 'DownOutlined' : 'RightOutlined'} className={styles.chevronTiny} />
      <span>{actions.length ? t('conversation.actionsCount', { count: actions.length }, '{count, plural, one {# action} other {# actions}}') : t('conversation.activity', undefined, 'Activity')}</span>
      {!compact && !expanded && summaryParts.length > 0 && <span className={styles.toolGroupSummary} style={{ color: token.colorTextTertiary }}>· {summaryParts.join(' · ')}</span>}
      {!compact && !expanded && totalDurationMs > 0 && <span style={{ color: token.colorTextTertiary }}>· {t('conversation.durationSeconds', { seconds: (totalDurationMs / 1000).toFixed(1) }, `${(totalDurationMs / 1000).toFixed(1)}s`)}</span>}
      {!compact && (runningCount > 0 || failedCount > 0) && <span className={styles.groupStatusMeta}>
        <span aria-hidden="true">·</span>
        {runningCount > 0 && <span>{t('conversation.runningCount', { count: runningCount }, `${runningCount} running`)}</span>}
        {runningCount > 0 && failedCount > 0 && <span>·</span>}
        {failedCount > 0 && <span style={{ color: token.colorError }}>{t('conversation.failedCount', { count: failedCount }, `${failedCount} failed`)}</span>}
      </span>}
    </UIButton>
    {!expanded && errors.map((error, index) => <div key={index} className={styles.toolGroupError} style={{ color: token.colorError }}>{error}</div>)}
    {expanded && <div className={styles.toolGroupBody} style={{ borderLeft: `1px solid ${token.colorBorderSecondary}` }}>
      {visible.map((step, index) => <StepRow key={step.id} step={step} isLast={index === visible.length - 1}
        isStreaming={isStreaming && index === visible.length - 1} token={token} t={t} />)}
    </div>}
  </div>;
}

// ---------- ThinkingRow ----------

function safeFileBasename(step: ToolUseStep): string | undefined {
  const input = step.input as Record<string, unknown> | null | undefined;
  const path = input?.path ?? input?.filePath ?? input?.file_path ?? input?.file;
  const basename = typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined;
  // Only display ordinary filenames. Avoid paths, shell syntax and sensitive files.
  const safe = basename && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(basename)
    && !/secret|token|password|credential|private|key|env/i.test(basename);
  return safe ? basename : undefined;
}

function actionLabel(step: TurnStep, t: TranslateFn, completed = false): string {
  if (step.type === 'subagent') { return t('conversation.waitingAgent', undefined, 'Waiting for agent…'); }
  if (step.type !== 'tool_use') { return t('conversation.thinking', undefined, 'Thinking…'); }
  const mcp = mcpPresentation(step);
  if (mcp) {
    const label = [localizeMcpLabel(t, mcp.action), mcp.server].filter(Boolean).join(' · ');
    return completed ? label : label + '…';
  }
  const name = step.toolName.trim().toLowerCase().replace(/[: -]/g, '_');
  if (['fs_read', 'read_file'].includes(name)) {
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
  if (['grep_search', 'glob_search', 'fs_list', 'list_files'].includes(name)) {
    return completed
      ? t('conversation.searchedFiles', undefined, 'Searched files')
      : t('conversation.searchingFiles', undefined, 'Searching files…');
  }
  if (['bash', 'shell', 'shell_exec', 'exec_command', 'run_command'].includes(name)) {
    return completed
      ? t('conversation.ranCommand', undefined, 'Ran command')
      : t('conversation.runningCommand', undefined, 'Running command…');
  }
  if (['fs_write', 'fs_patch', 'fs_replace', 'edit_file', 'write_file'].includes(name)) {
    return completed
      ? t('conversation.editedFiles', undefined, 'Edited files')
      : t('conversation.editingFiles', undefined, 'Editing files…');
  }
  if (['thread_send', 'agent_wait', 'delegate'].includes(name)) {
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
            name={step.success ? 'CheckCircleOutlined' : 'CloseCircleOutlined'}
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

    case 'subagent':
      return (
        <div className={styles.stepRow}>
          <UIIcon name="RobotOutlined" className={styles.stepIcon} style={{ color: token.colorPrimary }} />
          <span className={styles.stepText} style={{ color: token.colorTextSecondary }}>
            <span className={styles.stepName} style={{ color: token.colorText }}>{t('conversation.agentLabel', { name: step.agentName }, `Agent: ${step.agentName}`)}</span>
            <span className={styles.subagentTask}>— {step.task?.slice(0, 60)}{(step.task?.length ?? 0) > 60 ? '...' : ''}</span>
          </span>
        </div>
      );

    case 'error':
      return (
        <div className={styles.stepRow}>
          <UIIcon name="ExclamationCircleOutlined" className={styles.stepIcon} style={{ color: token.colorError }} />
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
  const mcp = mcpPresentation(step);

  const isPending = step.status === 'pending';
  const isDone = step.status === 'done';
  const isError = step.status === 'error';
  const isFailed = isDone && step.success === false;

  const failure = isFailed && !mcp ? shellFailure(step.toolName, step.output, step.metadata) : undefined;
  const preview = mcp && (open || isFailed) ? mcpPreview(step, mcp) : undefined;
  const meta: ToolMeta = mcp ? {} : getToolMeta(step, t);
  const hasDiff = isDone && !!step.metadata?.diff;
  const hasOutput = isDone && (step.output != null || !!failure);
  const input = step.input as Record<string, unknown> | null | undefined;
  const isWriteTool = /write|patch|edit/i.test(step.toolName);
  const hasWriteInput = isWriteTool && isDone && !!(input?.content ?? input?.new_content);
  const canExpand = (!!mcp && !isPending) || hasOutput || hasDiff || hasWriteInput || isError;

  const iconColor = isPending
    ? (isStreaming ? token.colorTextTertiary : token.colorPrimary)
    : (isDone && !isFailed ? token.colorSuccess : token.colorError);

  const m = step.metadata;
  const exitCode = m?.exitCode ?? failure?.exitCode;
  const todoList = (isDone && m?.uiHint === 'todo' && m.structured != null)
    ? (m.structured as Record<string, unknown>).todoList as TodoListData | undefined
    : undefined;

  return (
    <div className={styles.stepRow}>
      <UIIcon
        name={mcp ? (mcp.kind === 'call' ? 'ApiOutlined' : 'SearchOutlined') : toolIconName(step.toolName)}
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
          {mcp?.server && <UITag>{mcp.server}</UITag>}
          {meta.badge && (
            <span className={styles.toolBadge} style={{ color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM }}>
              {meta.badge}
            </span>
          )}
          {isDone && typeof m?.resultCount === 'number' && Number.isFinite(m.resultCount) && (
            <span className={styles.toolBadge} style={{ color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM }}>
              {t('conversation.resultCount', { count: m.resultCount }, '{count, plural, one {# result} other {# results}}')}
            </span>
          )}
          {isDone && typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0 && (
            <span className={styles.toolBadge} style={{ color: token.colorError, background: token.colorErrorBg, borderRadius: token.borderRadiusSM }}>
              {t('conversation.exitCode', { code: exitCode }, `exit ${exitCode}`)}
            </span>
          )}
          {isDone && ((m?.linesAdded ?? 0) > 0 || (m?.linesRemoved ?? 0) > 0) && (
            <span className={styles.toolBadge} style={{ color: token.colorSuccess, background: token.colorSuccessBg, borderRadius: token.borderRadiusSM }}>
              {m?.linesAdded != null && m.linesAdded > 0 ? `+${m.linesAdded}` : ''}
              {m?.linesRemoved != null && m.linesRemoved > 0 ? ` -${m.linesRemoved}` : ''}
            </span>
          )}
          {isPending && <span className={styles.toolMetaText} style={{ color: token.colorTextSecondary }}>{isStreaming ? t('conversation.running', undefined, 'Running') : t('conversation.pending', undefined, 'Pending')}</span>}
          {!isPending && typeof step.durationMs === 'number' && (
            <span className={styles.toolMetaText} style={{ color: token.colorTextTertiary }}>{step.durationMs}ms</span>
          )}
          {canExpand && (
            <UIIcon name={open ? 'UpOutlined' : 'DownOutlined'} className={styles.expandChevron} style={{ color: token.colorTextTertiary }} />
          )}
        </UIButton>

        {meta.summary && (
          <p className={styles.toolSummary} style={{ color: token.colorTextSecondary }}>
            {meta.filePath
              ? <CopyPath path={meta.filePath} label={meta.summary} token={token} t={t} />
              : meta.summary}
          </p>
        )}

        {todoList != null && <TodoView todoList={todoList} token={token} t={t} />}

        {isError && step.error && (
          <p className={styles.stepError} style={{ color: token.colorError }}>{step.error}</p>
        )}
        {isFailed && (!open || mcp) && hasOutput && (
          <p className={styles.stepErrorWrap} style={{ color: token.colorError }}>{preview ? localizeMcpLabel(t, preview.failure) : failure?.summary ?? String(step.output)}</p>
        )}

        {open && preview ? (
          <UIStack spacing={1} className={styles.mcpPreviewStack}>
            {mcp?.query && preview.rows[0]?.name !== mcp.query &&
              <UITypographyText type="secondary">{mcp.query}</UITypographyText>}
            {!isFailed && preview.text && <UITypographyText>{localizeMcpLabel(t, preview.text)}</UITypographyText>}
            {!isFailed && !!preview.rows.length && <UIList size="small" split={false} dataSource={preview.rows} renderItem={item => (
              <UIListItem className={styles.mcpPreviewItem}>
                <UIStack spacing={0}>
                  <UIFlex gap={2} wrap="wrap" align="center">
                    <UITypographyText>{item.name}</UITypographyText>
                    {item.status && <UIBadge variant={item.status === 'failed' ? 'error' : item.status === 'success' ? 'success' : 'default'}>{item.status}</UIBadge>}
                  </UIFlex>
                  {item.description && <UITypographyText type="secondary">{item.description}</UITypographyText>}
                </UIStack>
              </UIListItem>
            )} />}
            {preview.more > 0 && <UITypographyText type="secondary">{t('conversation.moreResults', { count: preview.more }, '{count, plural, one {+# more result} other {+# more results}}')}</UITypographyText>}
            <UIAccordion size="small" ghost items={[{ key: 'details', label: t('conversation.technicalDetails', undefined, 'Technical details'),
              children: <UIJsonViewer data={preview.details} wrapLines className={styles.jsonPreview} /> }]} />
          </UIStack>
        ) : open && (
          <div className={styles.toolDetailsWrap}>
            <ToolDetails step={failure ? { ...step, output: failure.details } : step} hasDiff={hasDiff} hasOutput={hasOutput} token={token} />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- ToolDetails ----------

function ToolDetails({ step, hasDiff, hasOutput, token }: { step: ToolUseStep; hasDiff: boolean; hasOutput: boolean; token: Token }) {
  const input = step.input as Record<string, unknown> | null | undefined;
  const toolLower = step.toolName.toLowerCase();

  const isWrite = toolLower.includes('write') || toolLower.includes('patch') || toolLower.includes('edit');
  const isRead = toolLower.includes('read');
  const isShell = toolLower.includes('bash') || toolLower.includes('exec') || toolLower.includes('shell') || toolLower.includes('run');
  const isSearch = toolLower.includes('grep') || toolLower.includes('search') || toolLower.includes('glob') || toolLower.includes('list') || toolLower.includes('rag');

  const codePreStyle: React.CSSProperties = {
    borderRadius: token.borderRadius,
  };

  if (hasOutput && step.success === false) {
    return <pre className={styles.codePre} style={{ ...codePreStyle, background: token.colorErrorBg, color: token.colorText,
      borderInlineStart: '3px solid ' + token.colorError }}>{formatOutput(step.output)}</pre>;
  }

  if (isWrite) {
    if (hasDiff) { return <DiffView diff={step.metadata!.diff!} token={token} />; }
    const content = (input?.content ?? input?.new_content ?? input?.text) as string | undefined;
    if (content) {
      const filePath = (input?.path ?? input?.filePath ?? input?.file_path ?? input?.file) as string | undefined;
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
    return null;
  }

  if (isRead && hasOutput) {
    return <pre className={styles.codePre} style={{ ...codePreStyle, background: token.colorFillSecondary }}>{formatOutput(step.output)}</pre>;
  }
  if (isShell && hasOutput) {
    return <pre className={styles.codePre} style={{ ...codePreStyle, background: token.colorFillSecondary, color: token.colorText }}>{formatOutput(step.output)}</pre>;
  }
  if (isSearch && hasOutput) {
    return <pre className={styles.codePre} style={{ ...codePreStyle, background: token.colorFillSecondary }}>{formatOutput(step.output)}</pre>;
  }

  if (hasDiff) { return <DiffView diff={step.metadata!.diff!} token={token} />; }
  if (hasOutput) {
    const outputStr = formatOutput(step.output);
    return <WorkspaceMarkdown content={outputStr} className={styles.markdownOutput} />;
  }
  return null;
}

// ---------- DiffView ----------

function DiffView({ diff, token }: { diff: string; token: Token }) {
  const lines = diff.split('\n');
  return (
    <pre
      className={styles.diffPre}
      style={{
        borderRadius: token.borderRadius,
        background: token.colorFillSecondary,
      }}
    >
      {lines.map((line, i) => {
        const color =
          line.startsWith('+') && !line.startsWith('+++') ? token.colorSuccess :
          line.startsWith('-') && !line.startsWith('---') ? token.colorError :
          line.startsWith('@@') ? token.colorInfo :
          undefined;
        return <span key={i} style={color ? { color } : undefined}>{line}{'\n'}</span>;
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
  return <span>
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
    <div className={styles.stepRow}>
      <UIIcon name="FileOutlined" className={styles.stepIcon} style={{ color: token.colorSuccess }} />
      <div className={styles.flex1Min0}>
        <div className={styles.changesHeader}>
          <UITypographyText className={styles.changesTitle}>
            {t('conversation.filesChanged', { count: visible.length }, '{count, plural, one {# file changed} other {# files changed}}')}
          </UITypographyText>
          <UIFlex gap={4}>
            <UIButton size="small" variant="text" aria-label={approveAllLabel} title={approveAllLabel}
              onClick={() => void handleApprove()} disabled={approve.isLoading || rollback.isLoading}
              icon={<UIIcon name="CheckOutlined" color="success" />} />
            <UIButton size="small" variant="text" danger aria-label={rollbackAllLabel} title={rollbackAllLabel}
              onClick={handleRollback} disabled={rollback.isLoading || approve.isLoading}
              icon={<UIIcon name="CloseOutlined" />} />
          </UIFlex>
        </div>
        <UIList size="small" split={false} dataSource={visible} rowKey="changeId" renderItem={(change) => (
            <FileChangeRow
              key={change.changeId}
              change={change}
              sessionId={sessionId}
              turnId={turnId}
              onDismiss={() => setDismissed((prev) => new Set([...prev, change.changeId]))}
              token={token}
              t={t}
            />
          )} />
      </div>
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

  const opTag = change.isNew
    ? <UITag variant="success">{t('conversation.tagNew', undefined, 'new')}</UITag>
    : change.operation === 'delete'
    ? <UITag variant="error">{t('conversation.tagDel', undefined, 'del')}</UITag>
    : <UITag variant="info">{t('conversation.tagMod', undefined, 'mod')}</UITag>;

  const approveLabel = t('conversation.approve', undefined, 'Approve');
  const rollbackLabel = t('conversation.rollback', undefined, 'Rollback');

  return (
    <UIListItem className={styles.fileChangeItem}>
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
        <span className={styles.fileChangeName} style={{ color: token.colorTextSecondary }}>
          {change.filePath.split('/').pop() ?? change.filePath}
        </span>
        <span className={styles.fileChangeDir} style={{ color: token.colorTextTertiary }}>
          {change.filePath.includes('/') ? change.filePath.slice(0, change.filePath.lastIndexOf('/')) : ''}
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
    </UIListItem>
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

function TodoView({ todoList, token, t }: { todoList?: TodoListData; token: Token; t: TranslateFn }) {
  if (!todoList?.items?.length) { return null; }
  const completed = todoList.items.filter((i) => i.status === 'completed').length;
  const todoStatusLabels: Record<TodoItemData['status'], string> = {
    completed: t('todo.status.completed', undefined, 'Completed'),
    'in-progress': t('todo.status.inProgress', undefined, 'In progress'),
    blocked: t('todo.status.blocked', undefined, 'Blocked'),
    pending: t('todo.status.pending', undefined, 'Pending'),
  };
  return (
    <div className={styles.todoBox} style={{ background: token.colorFillTertiary, borderRadius: token.borderRadius }}>
      <div className={styles.todoCount} style={{ color: token.colorTextTertiary }}>
        {completed}/{todoList.items.length}
      </div>
      <UIList size="small" split={false} dataSource={todoList.items} rowKey="id" renderItem={(item) => {
          const spec = TODO_STATUS_ICON[item.status] ?? { name: 'circle', color: 'tertiary' as const };
          const statusLabel = todoStatusLabels[item.status] ?? item.status;
          return (
          <UIListItem className={styles.todoItem}>
            <span className={styles.todoBullet}>
              <UIIcon name={spec.name} size="xs" color={spec.color} spin={spec.spin} />
              <span className={styles.srOnly}>{statusLabel}: </span>
            </span>
            {item.status === 'completed' ? (
              <UITypographyText type="success" className={styles.todoTextDone}>{item.description}</UITypographyText>
            ) : item.status === 'pending' || item.status === 'blocked' ? (
              <UITypographyText type="secondary" className={styles.todoText}>{item.description}</UITypographyText>
            ) : (
              <UITypographyText className={styles.todoText}>{item.description}</UITypographyText>
            )}
            {item.priority !== 'medium' && (
              <UITypographyText type="secondary" className={styles.todoPriority}>{item.priority}</UITypographyText>
            )}
          </UIListItem>
          );
        }} />
    </div>
  );
}

// ---------- Helpers ----------

interface ToolMeta {
  summary?: string;
  filePath?: string;
  badge?: string;
}

function toolIconName(toolName: string): string {
  const n = toolName.toLowerCase();
  if (/read|open/.test(n)) { return 'FileTextOutlined'; }
  if (/write|patch|edit/.test(n)) { return 'EditOutlined'; }
  if (/bash|exec|shell|run/.test(n)) { return 'CodeOutlined'; }
  if (/grep|search|glob|find/.test(n)) { return 'SearchOutlined'; }
  if (/todo/.test(n)) { return 'clipboard-list'; }
  if (/rag|mind|embed/.test(n)) { return 'BulbOutlined'; }
  if (/agent|subagent/.test(n)) { return 'RobotOutlined'; }
  if (/delete|remove/.test(n)) { return 'DeleteOutlined'; }
  return 'ApiOutlined';
}

function getToolMeta(step: ToolUseStep, t: TranslateFn): ToolMeta {
  const input = step.input as Record<string, unknown> | null | undefined;
  if (!input) { return {}; }

  const toolLower = step.toolName.toLowerCase();
  const isRead = toolLower.includes('read');
  const isWrite = toolLower.includes('write') || toolLower.includes('patch') || toolLower.includes('edit');

  const path = (input.path ?? input.filePath ?? input.file_path ?? input.file) as string | undefined;
  if (path) {
    const fileName = String(path).split('/').pop() ?? String(path);
    let badge: string | undefined;
    if (isRead) {
      const offset = input.offset ?? input.startLine ?? input.start_line;
      const limit = input.limit ?? input.endLine ?? input.end_line;
      if (offset !== undefined && limit !== undefined) { badge = `${offset}-${Number(offset) + Number(limit)}`; }
      else if (limit !== undefined) { badge = t('conversation.linesBadge', { count: Number(limit) }, '{count, plural, one {# line} other {# lines}}'); }
    }
    return { summary: fileName, filePath: String(path), badge };
  }

  const query = (input.query ?? input.text ?? input.pattern ?? input.search) as string | undefined;
  if (query) { return { summary: String(query).slice(0, 100) }; }

  const command = (input.command ?? input.cmd) as string | undefined;
  if (command) { return { summary: cleanShellText(String(command)).slice(0, 100) }; }

  if (isWrite) { return {}; }

  const content = (input.content ?? input.message) as string | undefined;
  if (content) { return { summary: String(content).slice(0, 100) }; }

  return {};
}

function formatToolName(name: string, t: TranslateFn): string {
  const normalized = name.trim().toLowerCase().replace(/[_-]/g, ' ');
  if (normalized.includes('fs read') || normalized.includes('read file')) { return t('conversation.tool.read', undefined, 'Read'); }
  if (normalized.includes('fs write') || normalized.includes('write file')) { return t('conversation.tool.write', undefined, 'Write'); }
  if (normalized.includes('fs patch') || normalized.includes('patch file')) { return t('conversation.tool.edit', undefined, 'Edit'); }
  if (normalized.includes('fs edit') || normalized.includes('edit file')) { return t('conversation.tool.edit', undefined, 'Edit'); }
  if (normalized.includes('fs delete') || normalized.includes('delete file') || normalized.includes('remove file')) { return t('conversation.tool.delete', undefined, 'Delete'); }
  if (normalized.includes('fs list') || normalized.includes('list files') || normalized.includes('glob')) { return t('conversation.tool.glob', undefined, 'Glob'); }
  if (normalized.includes('grep') || normalized.includes('search content')) { return t('conversation.tool.grep', undefined, 'Grep'); }
  if (normalized.includes('bash') || normalized.includes('exec') || normalized.includes('shell') || normalized.includes('run command')) { return t('conversation.tool.bash', undefined, 'Bash'); }
  if (normalized.includes('rag') || normalized.includes('mind')) { return t('conversation.tool.mind', undefined, 'Mind'); }
  if (normalized.includes('todo')) { return t('conversation.tool.todo', undefined, 'TodoWrite'); }

  const colonIdx = name.indexOf(':');
  const base = colonIdx >= 0 ? name.slice(colonIdx + 1) : name;
  return base
    .replace(/[_-]/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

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

function formatOutput(output: unknown): string {
  if (typeof output === 'string') { return output.slice(0, 2000); }
  try { return JSON.stringify(output, null, 2).slice(0, 2000); }
  catch { return String(output).slice(0, 2000); }
}
