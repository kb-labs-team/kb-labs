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
  UISpin,
  UISkeleton,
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
} from '@kb-labs/sdk/studio';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';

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
  sessionId?: string | null;
  onBranch?: (id: string) => void;
}

export function ConversationView({ turns, isLoading, isError, onRetry, sessionId, onBranch }: ConversationViewProps) {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');

  if (isLoading) {
    return (
      <UISkeleton active lines={5} style={{ minHeight: 240 }} />
    );
  }

  if (isError) {
    return (
      <div style={{ minHeight: 240, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
        <UIIcon name="DisconnectOutlined" style={{ fontSize: 24, color: token.colorTextTertiary }} />
        <UITypographyText type="secondary">{t('conversation.loadError', undefined, 'Failed to load history')}</UITypographyText>
        {onRetry && <UIButton size="small" onClick={onRetry}>{t('common.retry', undefined, 'Retry')}</UIButton>}
      </div>
    );
  }

  if (turns.length === 0) {
    return <div style={{ padding: '24px 20px' }}>
      <UITypographyText type="secondary">{t('conversation.empty', undefined, 'No messages in this chat yet.')}</UITypographyText>
    </div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', padding: '12px 20px 24px', gap: 24 }}>
      {turns.map((turn) => (
        <TurnView key={turn.id} turn={turn} sessionId={sessionId} token={token} t={t} locale={locale} onBranch={onBranch} />
      ))}
    </div>
  );
}

// ---------- TurnView ----------

const TurnView = React.memo(function TurnView({ turn, sessionId, token, t, locale, onBranch }: {
  turn: Turn; sessionId?: string | null; token: Token; t: TranslateFn; locale: string; onBranch?: (id: string) => void;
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
  const runId = turn.metadata?.runId;
  const showFileChanges = !isStreaming && fileChanges && fileChanges.length > 0 && !!sessionId && !!runId;
  const sectionStyle: React.CSSProperties = {
    display: 'flex', flexDirection: 'column', minWidth: 0,
    color: token.colorText, fontSize: 14, lineHeight: 1.65,
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: isUser ? 'flex-end' : 'stretch', gap: 5, minWidth: 0 }}>
      {isUser ? (
        <div style={{
          maxWidth: 'min(85%, 640px)', background: token.colorFill,
          border: `1px solid ${token.colorBorderSecondary}`,
          borderRadius: token.borderRadiusLG, padding: '8px 13px',
          fontSize: 14, lineHeight: 1.55, color: token.colorText,
          whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        }}>{message}</div>
      ) : (
        <>
          {actionSteps.length > 0 && <ToolGroup steps={actionSteps} isStreaming={isStreaming} token={token} t={t} />}
          {showFailure && <div role="alert" style={{
            display: 'flex', alignItems: 'flex-start', gap: 8, padding: '10px 12px',
            color: token.colorText, background: token.colorErrorBg,
            border: `1px solid ${token.colorErrorBorder}`, borderRadius: token.borderRadius,
          }}>
            <UIIcon name="ExclamationCircleOutlined" style={{ fontSize: 15, marginTop: 3, color: token.colorError }} />
            <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              <strong>{t('conversation.responseFailed', undefined, 'Response failed')}</strong>
              {failureMessage && <div>{failureMessage}</div>}
            </div>
          </div>}
          {visibleTextSteps.map((step) => (
            <div key={step.id} style={sectionStyle}>
              <LiveMarkdown content={step.content} streaming={isStreaming} />
            </div>
          ))}
          {answer && <div style={sectionStyle}><LiveMarkdown content={answer} streaming={isStreaming} /></div>}
          {isStreaming && !turn.metadata?.toolConfirmations?.length && <ThinkingRow token={token} t={t} activity={textActivity} startedAt={turn.startedAt}
            lastActivity={lastActivity} pendingActivity={pendingActivity} completedActions={completedActions} />}
          {showFileChanges && <FileChangesBlock sessionId={sessionId!} runId={runId!}
            turnId={turn.id} fileChanges={fileChanges!} token={token} t={t} />}
        </>
      )}
      {!isStreaming && (message || (!isUser && turn.metadata?.model) || (sessionId && onBranch)) && (
        <div role="group" aria-label={t('conversation.messageActionsAria', undefined, 'Message actions')} style={{ display: 'flex', alignItems: 'center', gap: 2, color: token.colorTextSecondary }}>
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
    <span role="status" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }}>{feedback === 'copied' ? t('conversation.copied', undefined, 'Copied') : feedback === 'failed' ? t('conversation.copyFailed', undefined, 'Could not copy') : ''}</span>
  </>;
}

function ResponseDetails({ turn, t, locale }: { turn: Turn; t: TranslateFn; locale: string }) {
  const [open, setOpen] = useState(false);
  const model = turn.metadata.model;
  if (!model) { return null; }
  const date = new Date(turn.startedAt);
  const title = t('conversation.responseDetails', undefined, 'Response details');
  return <UIPopover trigger="click" placement="topLeft" title={title} destroyTooltipOnHide open={open} onOpenChange={setOpen}
    content={<dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 12px', margin: 0, fontSize: 13 }}>
      <dt>{t('conversation.model', undefined, 'Model')}</dt><dd style={{ margin: 0 }}>{model.model ?? model.tier}</dd>
      <dt>{t('conversation.effort', undefined, 'Effort')}</dt><dd style={{ margin: 0 }}>{model.effort}</dd>
      <dt>{t('conversation.routingReason', undefined, 'Routing reason')}</dt><dd style={{ margin: 0 }}>{model.reason}</dd>
      {!Number.isNaN(date.getTime()) && <><dt>{t('conversation.started', undefined, 'Started')}</dt><dd style={{ margin: 0 }}>{date.toLocaleString(locale)}</dd></>}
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
  return <div style={{ minWidth: 0 }}>
    <UIButton size="small" variant="text" aria-expanded={expanded}
      onClick={() => setOpen(value => !value)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: token.colorTextSecondary, paddingInline: 4, height: 'auto', minHeight: 28, whiteSpace: 'normal', textAlign: 'left' }}>
      <UIIcon name={expanded ? 'DownOutlined' : 'RightOutlined'} style={{ fontSize: 10 }} />
      <span>{actions.length ? t('conversation.actionsCount', { count: actions.length }, '{count, plural, one {# action} other {# actions}}') : t('conversation.activity', undefined, 'Activity')}</span>
      {!compact && !expanded && summaryParts.length > 0 && <span style={{ color: token.colorTextTertiary }}>· {summaryParts.join(' · ')}</span>}
      {!compact && !expanded && totalDurationMs > 0 && <span style={{ color: token.colorTextTertiary }}>· {t('conversation.durationSeconds', { seconds: (totalDurationMs / 1000).toFixed(1) }, `${(totalDurationMs / 1000).toFixed(1)}s`)}</span>}
      {!compact && (runningCount > 0 || failedCount > 0) && <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
        <span aria-hidden="true">·</span>
        {runningCount > 0 && <span>{t('conversation.runningCount', { count: runningCount }, `${runningCount} running`)}</span>}
        {runningCount > 0 && failedCount > 0 && <span>·</span>}
        {failedCount > 0 && <span style={{ color: token.colorError }}>{t('conversation.failedCount', { count: failedCount }, `${failedCount} failed`)}</span>}
      </span>}
    </UIButton>
    {!expanded && errors.map((error, index) => <div key={index} style={{ color: token.colorError, fontSize: 13, paddingLeft: 8, overflowWrap: 'anywhere', maxHeight: 80, overflow: 'auto' }}>{error}</div>)}
    {expanded && <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '4px 0 4px 8px', paddingLeft: 12, borderLeft: `1px solid ${token.colorBorderSecondary}` }}>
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
  return <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: token.colorTextSecondary }}>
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
        <WorkspaceMarkdown content={content} style={{ fontSize: 13, color: token.colorTextSecondary, padding: 0 }} />
      );
    }

    case 'tool_use':
      return <ToolRow step={step} isStreaming={isStreaming} token={token} t={t} />;

    case 'tool_result':
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <UIIcon
            name={step.success ? 'CheckCircleOutlined' : 'CloseCircleOutlined'}
            style={{ fontSize: 13, marginTop: 2, color: step.success ? token.colorSuccess : token.colorError }}
          />
          <div style={{ flex: 1 }}>
            <span style={{ fontSize: 13, color: token.colorTextSecondary }}>
              <span style={{ fontWeight: 500, color: token.colorText }}>{formatToolName(step.toolName, t)}</span>
              {typeof step.durationMs === 'number' && (
                <span style={{ marginLeft: 6, fontSize: 11, color: token.colorTextTertiary }}>{step.durationMs}ms</span>
              )}
            </span>
            {!step.success && step.error && (
              <p style={{ margin: '4px 0 0', fontSize: 12, color: token.colorError }}>{step.error}</p>
            )}
          </div>
        </div>
      );

    case 'subagent':
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <UIIcon name="RobotOutlined" style={{ fontSize: 13, marginTop: 2, color: token.colorPrimary }} />
          <span style={{ fontSize: 13, color: token.colorTextSecondary }}>
            <span style={{ fontWeight: 500, color: token.colorText }}>{t('conversation.agentLabel', { name: step.agentName }, `Agent: ${step.agentName}`)}</span>
            <span style={{ marginLeft: 6 }}>— {step.task?.slice(0, 60)}{(step.task?.length ?? 0) > 60 ? '...' : ''}</span>
          </span>
        </div>
      );

    case 'error':
      return (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <UIIcon name="ExclamationCircleOutlined" style={{ fontSize: 13, marginTop: 2, color: token.colorError }} />
          <div style={{ flex: 1 }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: token.colorError }}>{step.code}</span>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: token.colorError }}>{step.message}</p>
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
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <UIIcon
        name={mcp ? (mcp.kind === 'call' ? 'ApiOutlined' : 'SearchOutlined') : toolIconName(step.toolName)}
        style={{ fontSize: 13, marginTop: 2, color: iconColor, flexShrink: 0 }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        <UIButton variant="text" size="small" aria-expanded={canExpand ? open : undefined}
          onClick={() => canExpand && setOpen((v) => !v)}
          disabled={!canExpand}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: 0,
            fontSize: 13,
            color: token.colorText,
            flexWrap: 'wrap', maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere',
            height: 'auto',
          }}
        >
          <span style={{ fontWeight: 500 }}>{mcp ? localizeMcpLabel(t, mcp.action) : formatToolName(step.toolName, t)}</span>
          {mcp?.server && <UITag>{mcp.server}</UITag>}
          {meta.badge && (
            <span style={{ fontSize: 11, color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM, padding: '0 5px' }}>
              {meta.badge}
            </span>
          )}
          {isDone && typeof m?.resultCount === 'number' && Number.isFinite(m.resultCount) && (
            <span style={{ fontSize: 11, color: token.colorTextSecondary, background: token.colorFillSecondary, borderRadius: token.borderRadiusSM, padding: '0 5px' }}>
              {t('conversation.resultCount', { count: m.resultCount }, '{count, plural, one {# result} other {# results}}')}
            </span>
          )}
          {isDone && typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0 && (
            <span style={{ fontSize: 11, color: token.colorError, background: token.colorErrorBg, borderRadius: token.borderRadiusSM, padding: '0 5px' }}>
              {t('conversation.exitCode', { code: exitCode }, `exit ${exitCode}`)}
            </span>
          )}
          {isDone && ((m?.linesAdded ?? 0) > 0 || (m?.linesRemoved ?? 0) > 0) && (
            <span style={{ fontSize: 11, color: token.colorSuccess, background: token.colorSuccessBg, borderRadius: token.borderRadiusSM, padding: '0 5px' }}>
              {m?.linesAdded != null && m.linesAdded > 0 ? `+${m.linesAdded}` : ''}
              {m?.linesRemoved != null && m.linesRemoved > 0 ? ` -${m.linesRemoved}` : ''}
            </span>
          )}
          {isPending && <span style={{ fontSize: 11, color: token.colorTextSecondary }}>{isStreaming ? t('conversation.running', undefined, 'Running') : t('conversation.pending', undefined, 'Pending')}</span>}
          {!isPending && typeof step.durationMs === 'number' && (
            <span style={{ fontSize: 11, color: token.colorTextTertiary }}>{step.durationMs}ms</span>
          )}
          {canExpand && (
            <UIIcon name={open ? 'UpOutlined' : 'DownOutlined'} style={{ fontSize: 9, color: token.colorTextTertiary }} />
          )}
        </UIButton>

        {meta.summary && (
          <p style={{ margin: '2px 0 0', fontSize: 12, color: token.colorTextSecondary }}>
            {meta.filePath
              ? <CopyPath path={meta.filePath} label={meta.summary} token={token} t={t} />
              : meta.summary}
          </p>
        )}

        {todoList != null && <TodoView todoList={todoList} token={token} />}

        {isError && step.error && (
          <p style={{ margin: '4px 0 0', fontSize: 12, color: token.colorError }}>{step.error}</p>
        )}
        {isFailed && (!open || mcp) && hasOutput && (
          <p style={{ margin: '4px 0 0', fontSize: 12, color: token.colorError, overflowWrap: 'anywhere' }}>{preview ? localizeMcpLabel(t, preview.failure) : failure?.summary ?? String(step.output)}</p>
        )}

        {open && preview ? (
          <UIStack spacing={1} style={{ marginTop: 4, overflowWrap: 'anywhere' }}>
            {mcp?.query && preview.rows[0]?.name !== mcp.query &&
              <UITypographyText type="secondary">{mcp.query}</UITypographyText>}
            {!isFailed && preview.text && <UITypographyText>{localizeMcpLabel(t, preview.text)}</UITypographyText>}
            {!isFailed && !!preview.rows.length && <UIList size="small" split={false} dataSource={preview.rows} renderItem={item => (
              <UIListItem style={{ padding: '2px 0' }}>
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
              children: <UIJsonViewer data={preview.details} wrapLines style={{ maxHeight: 280 }} /> }]} />
          </UIStack>
        ) : open && (
          <div style={{ marginTop: 6 }}>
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
    margin: 0,
    padding: '8px 10px',
    fontSize: 12,
    lineHeight: 1.5,
    borderRadius: token.borderRadius,
    overflow: 'auto',
    maxHeight: 300,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
  };

  if (hasOutput && step.success === false) {
    return <pre style={{ ...codePreStyle, background: token.colorErrorBg, color: token.colorText,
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
            <div style={{ fontSize: 11, color: token.colorTextTertiary, padding: '3px 8px', background: token.colorFillSecondary, borderRadius: `${token.borderRadius}px ${token.borderRadius}px 0 0` }}>
              {filePath}
            </div>
          )}
          <pre
            style={{ ...codePreStyle, background: token.colorFillSecondary, borderRadius: filePath ? `0 0 ${token.borderRadius}px ${token.borderRadius}px` : token.borderRadius }}
            className={ext ? `lang-${ext}` : undefined}
          >{String(content)}</pre>
        </div>
      );
    }
    return null;
  }

  if (isRead && hasOutput) {
    return <pre style={{ ...codePreStyle, background: token.colorFillSecondary }}>{formatOutput(step.output)}</pre>;
  }
  if (isShell && hasOutput) {
    return <pre style={{ ...codePreStyle, background: token.colorFillSecondary, color: token.colorText }}>{formatOutput(step.output)}</pre>;
  }
  if (isSearch && hasOutput) {
    return <pre style={{ ...codePreStyle, background: token.colorFillSecondary }}>{formatOutput(step.output)}</pre>;
  }

  if (hasDiff) { return <DiffView diff={step.metadata!.diff!} token={token} />; }
  if (hasOutput) {
    const outputStr = formatOutput(step.output);
    return <WorkspaceMarkdown content={outputStr} style={{ fontSize: 12, padding: 0 }} />;
  }
  return null;
}

// ---------- DiffView ----------

function DiffView({ diff, token }: { diff: string; token: Token }) {
  const lines = diff.split('\n');
  return (
    <pre style={{
      margin: 0, padding: '8px 10px', fontSize: 12, lineHeight: 1.5,
      borderRadius: token.borderRadius, overflow: 'auto', maxHeight: 300,
      background: token.colorFillSecondary, whiteSpace: 'pre',
    }}>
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
      style={{ fontFamily: token.fontFamilyCode, color: token.colorTextSecondary, paddingInline: 0 }}
      onClick={async () => {
        try { await navigator.clipboard.writeText(path); setFeedback('copied'); }
        catch { setFeedback('failed'); }
      }}>{path || label}</UIButton>
    <span role="status" style={{ fontSize: 12 }}>{feedback === 'copied' ? t('conversation.copied', undefined, 'Copied') : feedback === 'failed' ? t('conversation.copyFailed', undefined, 'Could not copy') : ''}</span>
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
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <UIIcon name="FileOutlined" style={{ fontSize: 13, marginTop: 2, color: token.colorSuccess }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
          <UITypographyText style={{ fontSize: 13, fontWeight: 500 }}>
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
    <UIListItem style={{ display: 'flex', flexDirection: 'column', alignItems: 'stretch', padding: '2px 0' }}>
      <div
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          fontSize: 12, cursor: 'pointer', padding: '2px 4px',
          borderRadius: token.borderRadiusSM,
          background: open ? token.colorFillSecondary : 'transparent',
        }}
      >
        <UIButton variant="text" size="small" aria-expanded={open} aria-label={t('conversation.viewDiffAria', { path: change.filePath }, `View diff for ${change.filePath}`)}
          onClick={() => setOpen(value => !value)}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0, paddingInline: 0, textAlign: 'left', height: 'auto' }}>
        {opTag}
        <span style={{ flex: 1, fontFamily: 'monospace', color: token.colorTextSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {change.filePath.split('/').pop() ?? change.filePath}
        </span>
        <span style={{ color: token.colorTextTertiary, fontFamily: 'monospace', fontSize: 11 }}>
          {change.filePath.includes('/') ? change.filePath.slice(0, change.filePath.lastIndexOf('/')) : ''}
        </span>
        </UIButton>
        {!change.approved && (
          <div style={{ display: 'flex', gap: 4 }} onClick={(e: React.MouseEvent) => e.stopPropagation()}>
            <UIButton size="small" variant="text" onClick={handleApprove} disabled={approve.isLoading}
              aria-label={approveLabel} title={approveLabel} icon={<UIIcon name="CheckOutlined" color="success" />} />
            <UIButton size="small" variant="text" danger onClick={handleRollback} disabled={rollback.isLoading}
              aria-label={rollbackLabel} title={rollbackLabel} icon={<UIIcon name="CloseOutlined" />} />
          </div>
        )}
      </div>
      {open && (
        <div style={{ marginTop: 4, marginLeft: 4 }}>
          {diffLoading && <UISpin size="small" />}
          {diffData?.diff && <DiffView diff={diffData.diff} token={token} />}
          {diffError && <span style={{ color: token.colorError, fontSize: 12 }}>{t('conversation.diffLoadError', undefined, 'Failed to load diff')} <UIButton size="small" onClick={() => void refetchDiff()}>{t('conversation.retryDiff', undefined, 'Retry diff')}</UIButton></span>}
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

const TODO_STATUS_ICON: Record<string, string> = {
  completed: '✓',
  'in-progress': '●',
  blocked: '✕',
  pending: '○',
};

function TodoView({ todoList, token }: { todoList?: TodoListData; token: Token }) {
  if (!todoList?.items?.length) { return null; }
  const completed = todoList.items.filter((i) => i.status === 'completed').length;
  return (
    <div style={{ marginTop: 6, background: token.colorFillTertiary, borderRadius: token.borderRadius, padding: '8px 10px' }}>
      <div style={{ fontSize: 11, color: token.colorTextTertiary, marginBottom: 6, fontWeight: 500 }}>
        {completed}/{todoList.items.length}
      </div>
      <UIList size="small" split={false} dataSource={todoList.items} rowKey="id" renderItem={(item) => (
          <UIListItem style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, lineHeight: 1.5, padding: '2px 0' }}>
            <span style={{ fontSize: 12, flexShrink: 0, width: 14, textAlign: 'center', lineHeight: 1 }}>
              {TODO_STATUS_ICON[item.status] ?? '○'}
            </span>
            {item.status === 'completed' ? (
              <UITypographyText type="success" style={{ flex: 1, minWidth: 0, textDecoration: 'line-through' }}>{item.description}</UITypographyText>
            ) : item.status === 'pending' || item.status === 'blocked' ? (
              <UITypographyText type="secondary" style={{ flex: 1, minWidth: 0 }}>{item.description}</UITypographyText>
            ) : (
              <UITypographyText style={{ flex: 1, minWidth: 0 }}>{item.description}</UITypographyText>
            )}
            {item.priority !== 'medium' && (
              <UITypographyText type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>{item.priority}</UITypographyText>
            )}
          </UIListItem>
        )} />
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
  if (/todo/.test(n)) { return 'CheckSquareOutlined'; }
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
