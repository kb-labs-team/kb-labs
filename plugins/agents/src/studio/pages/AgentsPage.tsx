import { changedPlugin } from '../built-plugin';
import { LocalPluginOffer } from '../components/LocalPluginOffer';
import React, { useState, useCallback, useEffect, useLayoutEffect, useRef, useReducer, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  useData, useMutateData, useWebSocket, usePluginI18n,
  UIInput, UIInputTextArea, UIDropzone, UIButton, UIDropdown, UIPopover, UIModal, useUIMessage, useProjectScope,
  UISegmented, UISwitch, UITag, UITypographyText, UIIcon, UITooltip, useUITheme,
  type StudioSurfaceAttention,
  type StudioSurfaceDescriptor,
  type StudioSurfaceLifecycleState,
  type StudioSurfacePinnedContext,
} from '@kb-labs/sdk/studio';
import type { WebSocketStatus } from '@kb-labs/sdk/studio';
import { initialQueue, updateQueue, updateCorrection, type CorrectionState } from '../control-state';
import { initialRunRecovery, reduceRunRecovery, type StopOutcome } from '../run-recovery';
import {
  MAX_ATTACHMENTS_PER_DRAFT,
  MAX_ATTACHMENT_BYTES,
  attachmentKind,
  draftKey,
  fileToBase64,
  formatBytes,
  inferAttachmentMime,
  readDraft,
  writeDraft,
  type DraftAttachment,
} from '../chat-workspace';
import { ContextInspector } from '../components/ContextInspector';
import { SLASH_COMMANDS, resolveSlashCommand, parseSlashCommand, type SlashCommandDescriptor } from '../../shared/slash-commands';
import { WorkspaceControls, WorkspaceChoice, type WorkspaceOptions, type ToolAccess, type ThreadAccessProfileOption } from '../components/WorkspaceControls';
import { ModelControls, type ModelSettings } from '../components/ModelControls';
import { ToolApprovals } from '../components/ToolApprovals';
import { ConversationView } from '../components/ConversationView';
import { QuotaComposerPill } from '../components/QuotaComposerPill';
import { extractQuotaExceededInfo } from '../quota-display';
import { AgentProjectSettings, useProjectSkills } from '../components/AgentProjectSettings';
import { McpProposals } from '../components/McpProposals';
import {
  createInitialState, loadProjection, setTurn, applyRunCompleted, applyDelta, reconcileOptimistic,
  type TurnReducerState,
} from '../turn-reducer';
import type { CallerQuotaStatus } from '@kb-labs/sdk';
import { useAgentHarness } from '../hooks/useAgentHarness';
import { formatResetRelative, useAgentLimits } from '../hooks/useAgentLimits';
import { useWorkspaceContext } from '../hooks/useWorkspaceContext';
import { useAgentPopoverMutex } from '../hooks/useAgentPopoverMutex';
import { useAgentHotkeys } from '../hooks/useAgentHotkeys';
import { useWorkspaceTabs, type AgentTabSnapshot, type CoreInspectorTabId } from '../hooks/useWorkspaceTabs';
import { WorkspaceFileOpenerProvider } from '../components/WorkspaceMarkdown';
import type { FileLineRange } from '../workspace-link';
import { ChatStatusBar } from '../components/ChatStatusBar';
import { ComposerDock, extractSwarmDockWave } from '../components/ComposerDock';
import { OnboardingCard } from '../components/OnboardingCard';
import { PlanApprovalCard } from '../components/PlanApprovalCard';
import { PlanReview } from '../components/PlanReview';
import { RightInspector } from '../components/RightInspector';
import { isSafeStudioRelativePath } from '../../mcp/client/surface-guard.js';
import type { SessionNetDiffResponse } from '../../rest/handlers/session-net-diff-handler.js';
import type {
  AgentContextRef,
  AgentSessionInfo,
  EditRerunTurnRequest,
  EditRerunTurnResponse,
  SessionRunsResponse,
  SessionToolApprovalsResponse,
  TaskPlan,
  Turn,
  AgentResponseMode,
  ServerMessage,
  CorrectionResponse,
  QueueMutationResult,
  UploadAttachmentRequest,
  UploadAttachmentResponse,
  WorkspaceMentionItem,
  WorkspaceMentionsResponse,
} from '../../contracts/index.js';
import styles from './AgentsPage.module.css';


type RunRequest = import('../../contracts/index.js').RunRequest;

interface RunResponse {
  runId: string;
  sessionId: string;
  userTurn: Turn;
}

interface StopRequest {
  reason?: string;
}

function compareTurns(a: Turn, b: Turn): number {
  if (a.sequence !== b.sequence) { return a.sequence - b.sequence; }
  if (a.type !== b.type) {
    if (a.type === 'user') { return -1; }
    if (b.type === 'user') { return 1; }
  }
  return a.startedAt.localeCompare(b.startedAt);
}

function buildAgentWsUrl(sessionId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host;
  return `${protocol}//${host}/api/v1/ws/plugins/agents/session/${sessionId}`;
}

const TOOL_ACCESS_STORAGE_PREFIX = 'kb.agents.toolAccess.v1';

function toolAccessStorageKey(projectId: string | null | undefined, backend: string): string {
  return `${TOOL_ACCESS_STORAGE_PREFIX}:${projectId || 'default'}:${backend}`;
}

function readSavedToolAccess(projectId: string | null | undefined, backend: string): ToolAccess | null {
  if (backend === 'native') { return null; }
  try {
    const raw = window.localStorage.getItem(toolAccessStorageKey(projectId, backend));
    return raw === 'ask' || raw === 'auto' || raw === 'full' ? raw : null;
  } catch {
    return null;
  }
}

function persistToolAccess(projectId: string | null | undefined, backend: string, next: ToolAccess): void {
  if (backend === 'native') { return; }
  try {
    window.localStorage.setItem(toolAccessStorageKey(projectId, backend), next);
  } catch {
    // Ignore storage errors (private browsing / quota).
  }
}

// ---------- ConnectionBadge ----------

function ConnectionBadge({
  status,
  sessionId,
  onReconnect,
}: {
  status: WebSocketStatus;
  sessionId: string | null;
  onReconnect: () => void;
}) {
  const { token } = useUITheme();
  const { t } = usePluginI18n('@kb-labs/agents');
  if (!sessionId) { return null; }
  if (status === 'connected') { return null; }

  if (status === 'connecting') {
    return (
      <span className={styles.connBadge}>
        <UIIcon name="LoadingOutlined" className={styles.connIcon} style={{ color: token.colorTextTertiary }} />
        <UITypographyText type="secondary" className={styles.connText}>{t('page.connecting', undefined, 'Connecting...')}</UITypographyText>
      </span>
    );
  }

  return (
    <span className={styles.connBadge}>
      <UIIcon name="x-circle" className={styles.connIcon} style={{ color: token.colorError }} />
      <UIButton
        variant="link"
        size="small"
        className={styles.connButton}
        onClick={onReconnect}
      >
        {t('page.reconnect', undefined, 'Reconnect')}
      </UIButton>
    </span>
  );
}

// ---------- ComposerSettings ----------

function ComposerSettings({
  responseMode,
  setResponseMode,
  enableEscalation,
  setEnableEscalation,
  disabled,
  isExternalRunner,
  token,
}: {
  responseMode: AgentResponseMode;
  setResponseMode: (v: AgentResponseMode) => void;
  enableEscalation: boolean;
  setEnableEscalation: (v: boolean) => void;
  disabled: boolean;
  isExternalRunner: boolean;
  token: ReturnType<typeof useUITheme>['token'];
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const [expanded, setExpanded] = useState(false);
  const responseLabel = t('page.responseLabel', undefined, 'Response');
  const autoEscalateLabel = t('page.autoEscalate', undefined, 'Auto escalate');
  const autoEscalateHint = t(
    'page.autoEscalateHint',
    undefined,
    'When a weaker model struggles with a task, KB Labs automatically escalates to a stronger model. Applies only to KB Labs Native (not external CLI harnesses).',
  );
  const hasNonDefault = responseMode !== 'auto' || (!isExternalRunner && !enableEscalation);
  return (
    <div className={styles.composerSettings} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={styles.moreToggle}
      >
        <span className={styles.moreToggleLabel}>
          <UITypographyText type="secondary" className={styles.composerSettingsLabel}>
            {t('page.moreOptions', undefined, 'More options')}
          </UITypographyText>
          {hasNonDefault && <span className={styles.moreDot} aria-hidden="true" />}
        </span>
        <UIIcon name={expanded ? 'DownOutlined' : 'RightOutlined'} size="xs" color="secondary" />
      </button>
      {expanded && (
        <div className={styles.moreBody}>
          <div>
            <UITypographyText type="secondary" className={styles.composerSettingsLabel}>{responseLabel}</UITypographyText>
            <UISegmented
              block
              size="small"
              name={responseLabel}
              aria-label={responseLabel}
              value={responseMode}
              onChange={(v) => setResponseMode(v as AgentResponseMode)}
              disabled={disabled}
              className={styles.composerSegmented}
              options={[
                { value: 'auto', label: t('page.responseAuto', undefined, 'Auto') },
                { value: 'brief', label: t('page.responseBrief', undefined, 'Brief') },
                { value: 'deep', label: t('page.responseDeep', undefined, 'Deep') },
              ]}
            />
          </div>
          <div className={styles.switchRow}>
            <UITooltip title={autoEscalateHint}>
              <span className={styles.switchLabelWrap} tabIndex={0}>
                <UITypographyText type={isExternalRunner ? 'secondary' : undefined} className={styles.switchLabel}>
                  {autoEscalateLabel}
                </UITypographyText>
                <UIIcon name="InfoCircleOutlined" size="xs" color="tertiary" />
              </span>
            </UITooltip>
            <UISwitch
              aria-label={autoEscalateLabel}
              checked={isExternalRunner ? false : enableEscalation}
              onChange={setEnableEscalation}
              disabled={disabled || isExternalRunner}
              size="small"
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- AgentsPage ----------

function BranchPicker({ sessionId, turns, onClose, onBranch }: {
  sessionId: string; turns: Turn[]; onClose: () => void; onBranch: (id: string) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const branch = useMutateData<{ turnId: string }, { session: { id: string } }>(
    `/v1/plugins/agents/sessions/${sessionId}/branch`, 'POST');
  const [messageApi, holder] = useUIMessage();
  const candidates = turns.filter(turn => turn.status === 'completed' && !turn.id.startsWith('optimistic-'));
  return <>{holder}<UIModal open title={t('page.branchTitle', undefined, 'Branch conversation')} footer={null} onCancel={onClose}>
    <div style={{ display: 'grid', gap: 8 }}>
      <UITypographyText type="secondary">{t('page.branchHint', undefined, 'Choose a completed turn to branch from.')}</UITypographyText>
      {!candidates.length && <UITypographyText>{t('page.branchEmpty', undefined, 'No completed turns available.')}</UITypographyText>}
      {candidates.map(turn => {
        const role = turn.type === 'user' ? t('page.roleYou', undefined, 'You') : t('page.roleAssistant', undefined, 'Assistant');
        return <UIButton key={turn.id} disabled={branch.isLoading} style={{ textAlign: 'start', height: 'auto', whiteSpace: 'normal' }}
          onClick={async () => {
            try { const result = await branch.mutateAsync({ turnId: turn.id }); onBranch(result.session.id); }
            catch (error) { messageApi.error(error instanceof Error ? error.message : t('context.branchError', undefined, 'Could not branch conversation')); }
          }}>
          {t('page.branchTurnItem', { role, sequence: turn.sequence }, `${role} · Turn ${turn.sequence}`)}
        </UIButton>;
      })}
    </div>
  </UIModal></>;
}

function AgentsPage() {
  const { token } = useUITheme();
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const [messageApi, contextHolder] = useUIMessage();
  const projectId = useProjectScope();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const transcriptContentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const jumpToLatest = useCallback(() => {
    followingRef.current = true;
    setShowJumpToLatest(false);
    const el = scrollContainerRef.current;
    if (el) { el.scrollTop = el.scrollHeight; }
  }, []);
  const handleTranscriptScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) { return; }
    const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
    followingRef.current = atBottom;
    setShowJumpToLatest(!atBottom);
  }, []);
  const composerRef = useRef<HTMLDivElement>(null);
  const [compactViewport, setCompactViewport] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1220px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 1220px)');
    const update = () => setCompactViewport(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);

  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(
    () => searchParams.get('session'),
  );
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(
    () => searchParams.get('session'),
  );

  const [task, setTask] = useState(() => readDraft(draftKey(projectId, currentSessionId)).text);
  const settingsView = searchParams.get('view') === 'settings';
  const projectSkills = useProjectSkills();
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const popovers = useAgentPopoverMutex();
  const workspaceOpen = popovers.isOpen('workspace');
  const setWorkspaceOpen = useCallback((open: boolean) => popovers.setOpen('workspace', open), [popovers]);
  const accessOpen = popovers.isOpen('access');
  const setAccessOpen = useCallback((open: boolean) => popovers.setOpen('access', open), [popovers]);
  const modelOpen = popovers.isOpen('model');
  const setModelOpen = useCallback((open: boolean) => popovers.setOpen('model', open), [popovers]);
  const addMenuOpen = popovers.isOpen('add');
  const setAddMenuOpen = useCallback((open: boolean) => popovers.setOpen('add', open), [popovers]);
  const [contextRequest, setContextRequest] = useState<{ mode: 'context' | 'compact'; instructions?: string; id: number }>();
  const [branchOpen, setBranchOpen] = useState(false);
  const [selectedInspectorRunId, setSelectedInspectorRunId] = useState<string | null>(null);
  const [swarmRosterOpen, setSwarmRosterOpen] = useState(false);
  const attentionScopeKey = `${projectId ?? ''}::${currentSessionId ?? ''}`;
  const attentionScopeRef = useRef(attentionScopeKey);
  attentionScopeRef.current = attentionScopeKey;
  const workspaceTabs = useWorkspaceTabs(currentSessionId ? attentionScopeKey : null);
  const [surfaceAttentionByScope, setSurfaceAttentionByScope] = useState<Record<string, Record<string, StudioSurfaceAttention>>>({});
  const [surfaceLifecycleByScope, setSurfaceLifecycleByScope] = useState<Record<string, Record<string, StudioSurfaceLifecycleState>>>({});
  const surfaceAttention = useMemo(
    () => surfaceAttentionByScope[attentionScopeKey] ?? {},
    [surfaceAttentionByScope, attentionScopeKey],
  );
  const surfaceLifecycle = useMemo(
    () => surfaceLifecycleByScope[attentionScopeKey] ?? {},
    [surfaceLifecycleByScope, attentionScopeKey],
  );
  useEffect(() => {
    setSwarmRosterOpen(false);
  }, [attentionScopeKey]);
  const handleSurfaceAttentionChange = useCallback((instanceId: string, state: StudioSurfaceAttention) => {
    if (attentionScopeRef.current !== attentionScopeKey) { return; }
    if (state !== 'idle' && state !== 'needs_input' && state !== 'needs_approval') { return; }
    setSurfaceAttentionByScope((prev) => {
      const scoped = prev[attentionScopeKey] ?? {};
      const current = scoped[instanceId] ?? 'idle';
      if (current === state) { return prev; }
      const nextScoped = { ...scoped };
      if (state === 'idle') {
        delete nextScoped[instanceId];
      } else {
        nextScoped[instanceId] = state;
      }
      if (Object.keys(nextScoped).length === 0) {
        if (!(attentionScopeKey in prev)) { return prev; }
        const next = { ...prev };
        delete next[attentionScopeKey];
        return next;
      }
      return { ...prev, [attentionScopeKey]: nextScoped };
    });
  }, [attentionScopeKey]);
  const handleSurfaceLifecycleChange = useCallback((instanceId: string, state: StudioSurfaceLifecycleState) => {
    if (attentionScopeRef.current !== attentionScopeKey) { return; }
    if (state !== 'active' && state !== 'reconnecting' && state !== 'ended' && state !== 'error') { return; }
    setSurfaceLifecycleByScope((prev) => {
      const scoped = prev[attentionScopeKey] ?? {};
      const current = scoped[instanceId] ?? 'active';
      if (current === state) { return prev; }
      const nextScoped = { ...scoped };
      if (state === 'active') {
        delete nextScoped[instanceId];
      } else {
        nextScoped[instanceId] = state;
      }
      if (Object.keys(nextScoped).length === 0) {
        if (!(attentionScopeKey in prev)) { return prev; }
        const next = { ...prev };
        delete next[attentionScopeKey];
        return next;
      }
      return { ...prev, [attentionScopeKey]: nextScoped };
    });
  }, [attentionScopeKey]);
  const contextRefsRef = useRef<AgentContextRef[]>([]);
  const limitWarningQueuedRef = useRef(false);
  const handlePinSurfaceContext = useCallback((descriptor: StudioSurfaceDescriptor, item: StudioSurfacePinnedContext) => {
    if (attentionScopeRef.current !== attentionScopeKey) { return; }
    if (!item || typeof item !== 'object') { return; }
    const isBidi = (code: number) => (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    const isCtrlOrBidi = (code: number) => code < 0x20 || code === 0x7f || isBidi(code);
    const hasForbiddenUrl = (s: string) => Array.from(s).some((ch) => {
      const code = ch.charCodeAt(0);
      return isCtrlOrBidi(code) || code === 0x5c;
    });
    const clean = (raw: unknown, max: number) => {
      if (typeof raw !== 'string') { return undefined; }
      const stripped = Array.from(raw).map((ch) => (isCtrlOrBidi(ch.charCodeAt(0)) ? ' ' : ch)).join('');
      return stripped.replace(/\s{2,}/g, ' ').trim().slice(0, max);
    };
    const value = clean(item.id, 256);
    if (!value) { return; }
    let safeSourceUrl: string | undefined;
    if (typeof item.sourceUrl === 'string' && item.sourceUrl.trim() && item.sourceUrl.length <= 2048) {
      const trimmed = item.sourceUrl.trim();
      if (!hasForbiddenUrl(trimmed)) {
        if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
          const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
          try {
            const decoded = decodeURIComponent(pathOnly);
            if (!hasForbiddenUrl(decoded) && !decoded.startsWith('//') && !decoded.split('/').some((seg) => seg === '..')) {
              safeSourceUrl = pathOnly.slice(0, 256);
            }
          } catch {
            safeSourceUrl = undefined;
          }
        } else {
          try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              const decodedPath = decodeURIComponent(parsed.pathname);
              if (!hasForbiddenUrl(decodedPath) && !decodedPath.split('/').some((seg) => seg === '..')) {
                safeSourceUrl = `${parsed.origin}${parsed.pathname}`.slice(0, 256);
              }
            }
          } catch {
            safeSourceUrl = undefined;
          }
        }
      }
    }
    const nextRef: AgentContextRef = {
      kind: 'element',
      value,
      label: clean(item.label, 120) ?? value,
      ...(clean(item.selector, 512) ? { selector: clean(item.selector, 512) } : {}),
      ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
      ...(clean(item.bounds, 80) ? { bounds: clean(item.bounds, 80) } : {}),
      ...(typeof item.excerpt === 'string' && item.excerpt.trim()
        ? {
          excerpt: Array.from(item.excerpt.slice(0, 8192).replace(/\r\n?/g, '\n'))
            .filter((ch) => {
              const code = ch.charCodeAt(0);
              return !((code < 0x20 && code !== 0x0a) || code === 0x7f || isBidi(code));
            })
            .join('')
            .trim()
            .slice(0, 2048),
        }
        : {}),
      surfaceOwnerId: clean(descriptor.ownerId, 120),
      surfaceInstanceId: clean(descriptor.instanceId, 120),
    };
    const currentRefs = contextRefsRef.current;
    const existingIdx = currentRefs.findIndex((r) =>
      r.kind === 'element'
      && r.surfaceInstanceId === nextRef.surfaceInstanceId
      && r.value === nextRef.value,
    );
    if (existingIdx >= 0) {
      const refreshed = currentRefs.slice();
      refreshed[existingIdx] = nextRef;
      contextRefsRef.current = refreshed;
      setContextRefs(refreshed);
      focusComposer();
      return;
    }
    if (currentRefs.length >= 10) {
      if (!limitWarningQueuedRef.current) {
        limitWarningQueuedRef.current = true;
        queueMicrotask(() => {
          limitWarningQueuedRef.current = false;
          messageApi.warning(t('page.msg.contextLimitReached', { max: 10 }, 'You can attach up to 10 context references per message.'));
        });
      }
      return;
    }
    const updated = [...currentRefs, nextRef];
    contextRefsRef.current = updated;
    setContextRefs(updated);
    focusComposer();
  }, [attentionScopeKey, messageApi, t]);
  const handleInsertDraft = useCallback((text: string) => {
    if (attentionScopeRef.current !== attentionScopeKey) { return; }
    setTask((prev) => (prev.trim() ? `${prev}\n${text}` : text));
    focusComposer();
  }, [attentionScopeKey]);
  const handleOpenSurface = useCallback((descriptor: StudioSurfaceDescriptor) => {
    if (attentionScopeRef.current !== attentionScopeKey) { return; }
    workspaceTabs.openSurfaceTab(descriptor);
  }, [attentionScopeKey, workspaceTabs]);
  const handleOpenFile = useCallback((filePath: string, highlightLines?: FileLineRange) => {
    workspaceTabs.openFileTab(filePath, highlightLines);
  }, [workspaceTabs]);
  const [fileRefreshNonce, setFileRefreshNonce] = useState(0);
  const prevRunningRef = useRef(false);
  const [backendId, setBackendId] = useState<string>('native');
  const [externalModel, setExternalModel] = useState<string | undefined>(undefined);
  const [externalEffort, setExternalEffort] = useState<string | undefined>(undefined);
  const commandData = useData<{ commands: SlashCommandDescriptor[] }>('/v1/plugins/agents/commands');
  const commands = commandData.data?.commands ?? SLASH_COMMANDS;
  const slashMatch = /(?:^|\s)\/([a-zA-Z0-9-]*)$/.exec(task);
  const skillMatch = /(?:^|\s)\$([a-zA-Z0-9_-]*)$/.exec(task);
  const commandChoices = slashMatch ? commands.filter(command => {
    const target = command.target ?? command.name;
    if (target === 'worktree' && currentSessionId) { return false; }
    if (!currentSessionId && (target === 'compact' || target === 'context' || target === 'branch')) { return false; }
    if (target === 'compact' && backendId !== 'native') { return false; }
    return command.name.startsWith((slashMatch[1] ?? '').toLowerCase());
  }) : [];
  const skillChoices = slashMatch || skillMatch ? (projectSkills.data?.skills ?? []).filter(skill =>
    skill.enabled && skill.name.toLowerCase().startsWith((skillMatch?.[1] ?? '').toLowerCase()) &&
    (!slashMatch || skill.name.toLowerCase().startsWith((slashMatch[1] ?? '').toLowerCase()))) : [];
  const suggestionCount = commandChoices.length + skillChoices.length;
  const suggestionsOpen = !!(slashMatch || skillMatch) && !!suggestionCount && !suggestionsDismissed;
  useEffect(() => {
    if (suggestionsOpen) { setSwarmRosterOpen(false); }
  }, [suggestionsOpen]);
  useEffect(() => {
    if (!suggestionsOpen) { return; }
    const list = document.getElementById('agent-composer-options');
    const selected = document.getElementById('agent-suggestion-' + (suggestionIndex % suggestionCount));
    if (list && selected) {
      const bounds = list.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.bottom > bounds.bottom) { list.scrollTop += item.bottom - bounds.bottom; }
      else if (item.top < bounds.top) { list.scrollTop -= bounds.top - item.top; }
    }
  }, [suggestionsOpen, suggestionIndex, suggestionCount]);
  const focusComposer = () => requestAnimationFrame(() => composerRef.current?.querySelector('textarea')?.focus());
  function insertSkill(name: string) {
    setTask(previous => previous.replace(/(?:\$|\/)[a-zA-Z0-9_-]*$/, '$' + name + ' '));
    setSuggestionsDismissed(false); setSuggestionIndex(0); focusComposer();
  }
  function openSettings(section: string) {
    const next = new URLSearchParams(searchParams);
    next.set('view', 'settings'); next.set('section', section); setSearchParams(next);
  }
  function invokeCommand(name: string, args = '') {
    if (name === 'plan' || name === 'execute') { setAgentMode(name); }
    else if (name === 'help') { setHelpOpen(true); }
    else if (name === 'worktree') { if (!currentSessionId) { setWorkspaceOpen(true); } }
    else if (name === 'permissions') { setAccessOpen(true); }
    else if (name === 'model') { setModelOpen(true); }
    else if (name === 'skills') { openSettings('skills'); }
    else if (name === 'context' || name === 'compact') {
      if (name === 'compact' && isRunning) { messageApi.info(t('page.msg.waitCompact', undefined, 'Wait for the run to finish before compacting context')); return; }
      if (currentSessionId) { setContextRequest({ mode: name, instructions: args, id: Date.now() }); }
      else { messageApi.info(t('page.msg.startChatContext', undefined, 'Start a chat to inspect or compact its context')); }
    } else if (name === 'branch') {
      if (currentSessionId) { setBranchOpen(true); }
      else { messageApi.info(t('page.msg.startChatBranch', undefined, 'Start a chat before branching')); }
    }
  }
  function selectCommand(name: string) {
    const resolved = resolveSlashCommand('/' + name, commands);
    if (!resolved) { return; }
    if (resolved.name === 'compact') {
      setTask(previous => previous.replace(/\/[a-zA-Z0-9-]*$/, '/' + name + ' '));
    } else {
      setTask(previous => previous.replace(/\/[a-zA-Z0-9-]*$/, ''));
      invokeCommand(resolved.name);
    }
    setSuggestionsDismissed(false); setSuggestionIndex(0); focusComposer();
  }
  function selectSuggestion(index: number) {
    const command = commandChoices[index];
    if (command) { selectCommand(command.name); return; }
    const skill = skillChoices[index - commandChoices.length];
    if (skill) { insertSkill(skill.name); }
  }
  function handleSend() {
    if (parseSlashCommand(task)) {
      const resolved = resolveSlashCommand(task, commands);
      if (resolved) { setTask(''); invokeCommand(resolved.name, resolved.args); }
      else { messageApi.info(t('page.msg.unknownCommand', undefined, 'Unknown command. Type / to view available commands.')); }
      return;
    }
    void handleStart();
  }
  function returnToChat() {
    const next = new URLSearchParams(searchParams);
    next.delete('view'); next.delete('section'); setSearchParams(next);
    requestAnimationFrame(() => composerRef.current?.querySelector('textarea')?.focus());
  }
  useEffect(() => {
    if (!settingsView) { return; }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) { return; }
      // Capture the overlay state before its own Escape handler closes it.
      const dialogOpen = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]'))
        .some(dialog => dialog.getClientRects().length > 0 && getComputedStyle(dialog).visibility !== 'hidden');
      const target = event.target instanceof Element ? event.target : document.activeElement;
      const menuOpen = !!target?.closest('[role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]');
      if (dialogOpen || menuOpen) { return; }
      queueMicrotask(() => { if (!event.defaultPrevented) { returnToChat(); } });
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [settingsView, searchParams, setSearchParams]);
  const [attachments, setAttachments] = useState<DraftAttachment[]>(() => readDraft(draftKey(projectId, currentSessionId)).attachments);
  const [contextRefs, setContextRefs] = useState<AgentContextRef[]>(() => readDraft(draftKey(projectId, currentSessionId)).contextRefs ?? []);
  contextRefsRef.current = contextRefs;
  const lastLoadedScopeRef = useRef(attentionScopeKey);
  useLayoutEffect(() => {
    if (lastLoadedScopeRef.current === attentionScopeKey) { return; }
    lastLoadedScopeRef.current = attentionScopeKey;
    const draft = readDraft(draftKey(projectId, currentSessionId));
    setTask(draft.text);
    setAttachments(draft.attachments);
    const nextRefs = draft.contextRefs ?? [];
    contextRefsRef.current = nextRefs;
    setContextRefs(nextRefs);
  }, [attentionScopeKey, projectId, currentSessionId]);
  const [debouncedMentionQuery, setDebouncedMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [planModalOpen, setPlanModalOpen] = useState(false);
  useEffect(() => {
    if (lastLoadedScopeRef.current !== attentionScopeKey) { return; }
    writeDraft(draftKey(projectId, currentSessionId), { text: task, attachments, contextRefs });
  }, [attentionScopeKey, projectId, currentSessionId, task, attachments, contextRefs]);
  const [queue, setQueue] = useState(() => initialQueue(currentSessionId));
  const [correction, setCorrection] = useState<CorrectionState>();
  const submittingControl = useRef(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [runRecovery, dispatchRun] = useReducer(reduceRunRecovery, currentSessionId, initialRunRecovery);
  const currentRunId = runRecovery.runId;
  const runStatus = runRecovery.status;
  const selectionVersion = useRef(0);
  const createdSession = useRef<string | null>(null);
  const latestLiveSeq = useRef(0);
  // Optimistic user turns, keyed by the client-generated clientId that the
  // server echoes back on the real turn — reconciled by id, not by fuzzy
  // text-matching (which could misfire on duplicate/similar messages).
  const [optimisticTurns, setOptimisticTurns] = useState<Map<string, Turn>>(new Map());
  const [reducerState, setReducerState] = useState<TurnReducerState>(createInitialState());
  // Whether conversation:snapshot has been received for the CURRENT session —
  // gates whether we still show the REST-fetched history (pre-WS-connect) or
  // the reducer's live projection. There is no merge between the two: once
  // the snapshot lands, it's authoritative and REST data is never consulted again.
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const [responseMode, setResponseMode] = useState<AgentResponseMode>('auto');
  const [workspace, setWorkspace] = useState<WorkspaceOptions>({ mode: 'local' });
  const [toolAccess, setToolAccess] = useState<ToolAccess>(() => readSavedToolAccess(projectId, backendId) ?? 'ask');
  const prevBackendScopeRef = useRef<{ projectId?: string | null; backendId: string }>({ projectId, backendId });
  useEffect(() => {
    const prev = prevBackendScopeRef.current;
    prevBackendScopeRef.current = { projectId, backendId };
    const saved = readSavedToolAccess(projectId, backendId);
    if (saved) {
      setToolAccess(saved);
      return;
    }
    if ((prev.projectId !== projectId || prev.backendId !== backendId)
        && readSavedToolAccess(prev.projectId, prev.backendId) === 'full') {
      setToolAccess('ask');
    }
  }, [projectId, backendId]);
  const handleSetToolAccess = useCallback((next: ToolAccess) => {
    setToolAccess(next);
    persistToolAccess(projectId, backendId, next);
  }, [projectId, backendId]);
  const [accessProfile, setAccessProfile] = useState<ThreadAccessProfileOption>('all');
  const [clearedApprovalsSessionId, setClearedApprovalsSessionId] = useState<string | null>(null);
  const sessionApprovalsEndpoint = currentSessionId
    ? `/v1/plugins/agents/sessions/${encodeURIComponent(currentSessionId)}/approvals`
    : null;
  const sessionApprovalsQuery = useData<SessionToolApprovalsResponse>(
    sessionApprovalsEndpoint ?? '',
    { enabled: Boolean(sessionApprovalsEndpoint), retry: false, staleTime: 0 },
  );
  const { refetch: refetchSessionApprovals } = sessionApprovalsQuery;
  const effectiveSessionApprovals = currentSessionId
    ? (clearedApprovalsSessionId === currentSessionId
      ? {
        acceptEdits: false,
        allowDevCommands: false,
        commands: [],
        accessProfile: sessionApprovalsQuery.data?.accessProfile,
      }
      : sessionApprovalsQuery.data)
    : undefined;
  const resetSessionApprovalsMutation = useMutateData<void>(
    () => sessionApprovalsEndpoint ?? '/v1/plugins/agents/sessions/_/approvals',
    { method: 'DELETE', mapBody: () => undefined },
  );
  const handleResetSessionApprovals = useCallback(async () => {
    if (!sessionApprovalsEndpoint || !currentSessionId) { return; }
    try {
      await resetSessionApprovalsMutation.mutateAsync(undefined);
      setClearedApprovalsSessionId(currentSessionId);
      const refreshed = await refetchSessionApprovals();
      if (refreshed?.isError) {
        void messageApi.error(t('approvals.syncError', undefined, 'Permissions were reset, but refreshing status failed.'));
      } else {
        setClearedApprovalsSessionId((prev) => (prev === currentSessionId ? null : prev));
      }
    } catch {
      void messageApi.error(t('approvals.resetError', undefined, 'Could not reset chat permissions. Try again.'));
    }
  }, [sessionApprovalsEndpoint, currentSessionId, resetSessionApprovalsMutation, refetchSessionApprovals, messageApi, t]);
  useEffect(() => {
    if (accessOpen && sessionApprovalsEndpoint) {
      void refetchSessionApprovals().then((res) => {
        if (!res?.isError && currentSessionId) {
          setClearedApprovalsSessionId((prev) => (prev === currentSessionId ? null : prev));
        }
      });
    }
  }, [accessOpen, sessionApprovalsEndpoint, currentSessionId, refetchSessionApprovals]);
  const harness = useAgentHarness(projectId);
  const backendsQuery = harness.backendsQuery;
  const availableRunners = harness.availableRunners;
  const workspaceContextQuery = useWorkspaceContext(projectId);
  const workspaceContext = workspaceContextQuery.data;
  const activeRunnerCaps = harness.getRunnerCapabilities(backendId);
  const runnerSupportsCorrection = activeRunnerCaps?.supportsMidRunCorrection !== false;
  const runnerSupportsCompaction = activeRunnerCaps?.supportsCompaction !== false;
  const runnerSupportsResponseMode = activeRunnerCaps?.supportsResponseMode !== false;
  const runnerSupportsAutoEscalation = activeRunnerCaps?.supportsAutoEscalation !== false;
  const allowedToolPolicies = activeRunnerCaps?.supportsExecuteWithPolicy as readonly ToolAccess[] | undefined;
  const activeExternalModelObj = activeRunnerCaps?.models?.find(m => m.id === (externalModel ?? activeRunnerCaps.defaultModel));
  const fallbackWindowTokens = backendId !== 'native' ? activeExternalModelObj?.contextWindow : undefined;
  const effectiveExternalModel = backendId !== 'native' ? (externalModel ?? activeRunnerCaps?.defaultModel) : undefined;
  const agentLimits = useAgentLimits({
    backendId,
    modelId: effectiveExternalModel,
    enabled: Boolean(backendId),
    autoRefresh: backendId === 'agy' && (modelOpen || (workspaceTabs.isOpen && workspaceTabs.activeTabId === 'context')),
  });
  useEffect(() => {
    if (!currentSessionId) {
      setBackendId(harness.effectiveDefaultBackend);
      const nextRunner = harness.getRunnerCapabilities(harness.effectiveDefaultBackend);
      if (nextRunner && nextRunner.id !== 'native') {
        const runnerModels = nextRunner.models ?? [];
        const resolvedModelId = harness.persistedDefaultModel
          && (!runnerModels.length || runnerModels.some((m) => m.id === harness.persistedDefaultModel))
          ? harness.persistedDefaultModel
          : nextRunner.defaultModel;
        const resolvedModel = runnerModels.find((m) => m.id === resolvedModelId);
        const supported = resolvedModel?.supportedEfforts ?? [];
        const resolvedEffort = harness.persistedDefaultEffort
          && (!supported.length || supported.includes(harness.persistedDefaultEffort))
          ? harness.persistedDefaultEffort
          : (nextRunner.defaultEffort && (!supported.length || supported.includes(nextRunner.defaultEffort))
            ? nextRunner.defaultEffort
            : resolvedModel?.defaultEffort);
        setExternalModel(resolvedModelId);
        setExternalEffort(resolvedEffort);
      } else {
        setExternalModel(undefined);
        setExternalEffort(undefined);
      }
    }
  }, [currentSessionId, harness.effectiveDefaultBackend, harness.persistedDefaultModel, harness.persistedDefaultEffort, harness.getRunnerCapabilities]);
  const [modelSettings, setModelSettings] = useState<ModelSettings>({ tier: 'auto', effort: 'default' });
  const tier = modelSettings.tier;
  const [enableEscalation, setEnableEscalation] = useState(true);
  const [agentMode, setAgentMode] = useState<'execute' | 'plan'>('execute');
  const [inputFocused, setInputFocused] = useState(false);
  const { data: chatList } = useData<{ sessions: AgentSessionInfo[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { enabled: !!currentSessionId });
  const selectedChat = chatList?.sessions.find(chat => chat.id === currentSessionId);
  const sessionReadOnlyLocked = Boolean(
    currentSessionId
    && (sessionApprovalsQuery.data?.accessProfile === 'read-only' || selectedChat?.accessProfileId === 'read-only'),
  );
  const effectiveReadOnly = sessionReadOnlyLocked;
  // P0 security invariant (S-492.4): NEVER silently escalate toolAccess when switching runners.
  const runnerPolicyIncompatible = Boolean(
    backendId !== 'native'
    && agentMode !== 'plan'
    && !effectiveReadOnly
    && allowedToolPolicies?.length
    && !allowedToolPolicies.includes(toolAccess),
  );
  const runnerReadOnlyIncompatible = Boolean(
    backendId !== 'native'
    && (agentMode === 'plan' || effectiveReadOnly)
    && activeRunnerCaps?.controlledReadOnly === false,
  );
  const quotaExhausted = agentLimits.data?.effective.state === 'exhausted';
  const quotaResetLabel = formatResetRelative(agentLimits.data?.effective.retryAt, locale);

  const agentId = 'orchestrator';
  const wsUrl = currentSessionId ? buildAgentWsUrl(currentSessionId) : null;

  const startRunMutation = useMutateData<RunRequest, RunResponse>('/v1/plugins/agents/run', 'POST');
  const uploadAttachmentMutation = useMutateData<UploadAttachmentRequest, UploadAttachmentResponse>(
    '/v1/plugins/agents/attachments',
    'POST',
  );
  const deleteAttachmentMutation = useMutateData<{ attachmentId: string }, { deleted: true }>(
    (input) => `/v1/plugins/agents/attachments/${input.attachmentId}`,
    { method: 'DELETE', mapBody: () => undefined },
  );
  const editRerunMutation = useMutateData<
    { sessionId: string; turnId: string; body: EditRerunTurnRequest },
    EditRerunTurnResponse
  >(
    (input) => `/v1/plugins/agents/sessions/${input.sessionId}/turns/${input.turnId}/edit-rerun`,
    { method: 'POST', mapBody: (input) => input.body },
  );
  const activeMentionMatch = !suggestionsOpen ? /(?:^|\s)@([^\s@]{0,120})$/.exec(task) : null;
  const activeMentionQuery = activeMentionMatch ? activeMentionMatch[1]! : null;
  useEffect(() => {
    if (activeMentionQuery === null) {
      setDebouncedMentionQuery(null);
      return;
    }
    const timer = window.setTimeout(() => setDebouncedMentionQuery(activeMentionQuery), 150);
    return () => window.clearTimeout(timer);
  }, [activeMentionQuery]);
  const mentionsUrl = debouncedMentionQuery !== null
    ? `/v1/plugins/agents/workspace/mentions?q=${encodeURIComponent(debouncedMentionQuery)}${currentSessionId ? `&sessionId=${encodeURIComponent(currentSessionId)}` : ''}`
    : '';
  const mentionsQuery = useData<WorkspaceMentionsResponse>(mentionsUrl, {
    enabled: debouncedMentionQuery !== null && !mentionDismissed,
    staleTime: 10_000,
  });
  const mentionItems: WorkspaceMentionItem[] = activeMentionQuery !== null && !mentionDismissed
    ? (mentionsQuery.data?.items ?? [])
    : [];
  const mentionsOpen = Boolean(activeMentionQuery !== null && !mentionDismissed && mentionItems.length > 0 && !suggestionsOpen);
  const sessionPlanQuery = useData<{ plan: TaskPlan | null; revision?: string; specMarkdown?: string }>(
    currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/plan` : '',
    { enabled: Boolean(currentSessionId), staleTime: 5_000 },
  );
  useEffect(() => {
    if (mentionsOpen) {
      setSwarmRosterOpen(false);
      popovers.closeAll();
    }
  }, [mentionsOpen, popovers]);
  useEffect(() => {
    if (!mentionsOpen || !mentionItems.length) { return; }
    const list = document.getElementById('agent-mention-options');
    const selected = document.getElementById(`agent-mention-${mentionIndex % mentionItems.length}`);
    if (list && selected) {
      const bounds = list.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.bottom > bounds.bottom) { list.scrollTop += item.bottom - bounds.bottom; }
      else if (item.top < bounds.top) { list.scrollTop -= bounds.top - item.top; }
    }
  }, [mentionsOpen, mentionIndex, mentionItems.length]);
  const selectMention = useCallback((item: WorkspaceMentionItem) => {
    setTask((prev) => prev.replace(/(^|\s)@[^\s@]{0,120}$/, '$1'));
    setContextRefs((prev) => {
      if (prev.some((r) => r.kind === item.kind && r.value === item.value) || prev.length >= 10) {
        return prev;
      }
      return [...prev, { kind: item.kind, value: item.value, label: item.label }];
    });
    setMentionDismissed(false);
    setMentionIndex(0);
    focusComposer();
  }, []);
  const stopMutation = useMutateData<StopRequest, { stopped: boolean; runId: string; finalStatus: StopOutcome }>(
    currentRunId ? `/v1/plugins/agents/run/${currentRunId}/stop` : '/v1/plugins/agents/run/noop/stop',
    'POST',
  );

  const correctMutation = useMutateData<{ message: string }, CorrectionResponse>(
    currentRunId ? `/v1/plugins/agents/run/${currentRunId}/correct` : '/v1/plugins/agents/run/noop/correct', 'POST');
  const enqueueMutation = useMutateData<{ id: string; text: string }, QueueMutationResult>(
    currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/queue` : '/v1/plugins/agents/sessions/noop/queue', 'POST');
  const editQueueMutation = useMutateData<{ id: string; text: string }, QueueMutationResult>(
    (input) => `/v1/plugins/agents/sessions/${currentSessionId}/queue/${input.id}`, 'PATCH');
  const deleteQueueMutation = useMutateData<{ id: string }, QueueMutationResult>(
    (input) => `/v1/plugins/agents/sessions/${currentSessionId}/queue/${input.id}`, 'DELETE');

  const quotaUrl = projectId
    ? `/api/v1/account/quotas?projectId=${encodeURIComponent(projectId)}`
    : '/api/v1/account/quotas';
  const { data: quotaStatus, refetch: refetchQuotas } = useData<CallerQuotaStatus>(quotaUrl, {
    retry: false,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!currentSessionId) { return; }
    if (selectedChat?.backendId) {
      setBackendId(selectedChat.backendId);
      setExternalModel(selectedChat.backendModel);
      setExternalEffort(selectedChat.backendEffort);
    }
    const authoritativeProfile = sessionApprovalsQuery.data?.accessProfile ?? selectedChat?.accessProfileId;
    if (authoritativeProfile) {
      setAccessProfile(authoritativeProfile);
    }
  }, [
    currentSessionId,
    selectedChat?.backendId,
    selectedChat?.backendModel,
    selectedChat?.backendEffort,
    selectedChat?.accessProfileId,
    sessionApprovalsQuery.data?.accessProfile,
  ]);
  const chatTitle = selectedChat?.name || selectedChat?.task || t('page.defaultChatTitle', undefined, 'Conversation');
  const startWith = (prompt: string) => {
    setTask(previous => previous.trim() ? previous + '\n' + prompt : prompt);
    composerRef.current?.querySelector('textarea')?.focus();
  };
  const sessionTurnsUrl = currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/turns` : '';
  const {
    data: sessionTurnsData,
    isFetching: turnsFetching,
    isError: turnsError,
    refetch: refetchTurns,
  } = useData<{ turns: Turn[]; total: number }>(sessionTurnsUrl, { enabled: !!currentSessionId });

  useEffect(() => {
    if (currentSessionId && (sessionTurnsData || turnsError) && !turnsFetching) {
      setLoadedSessionId(currentSessionId);
    }
  }, [currentSessionId, sessionTurnsData, turnsError, turnsFetching]);

  const ws = useWebSocket<unknown, ServerMessage>(wsUrl, {
    reconnect: true,
    maxReconnects: 10,
    reconnectIntervalMs: 2000,
    onMessage: (data) => {
      switch (data.type) {
        case 'conversation:snapshot': {
          if (data.payload.sessionId !== currentSessionId) { break; }
          const { completedTurns, activeTurns, seq, activeRunId, recoveryStatus, interruptedRunId, runStatus: snapshotRunStatus, pendingMessages, queueRevision } = data.payload;
          const staleSnapshot = seq < latestLiveSeq.current;
          if (!staleSnapshot) {
            latestLiveSeq.current = seq;
            dispatchRun({ type: 'snapshot', sessionId: data.payload.sessionId, activeRunId, recoveryStatus, interruptedRunId, runStatus: snapshotRunStatus });
          }
          if (!staleSnapshot && typeof queueRevision === 'number' && pendingMessages) {
            setQueue(prev => updateQueue(prev, { sessionId: data.payload.sessionId, queueRevision, pendingMessages }));
          }
          const allTurns = [...completedTurns, ...activeTurns];
          setReducerState(prev => {
            if (prev.lastSeq > seq) {
              // A snapshot can arrive after live patches. Preserve the newer
              // turns and use the snapshot to fill in earlier history.
              const turnsById = new Map(allTurns.map(turn => [turn.id, turn]));
              for (const [id, turn] of prev.turnsById) { turnsById.set(id, turn); }
              return { ...prev, turnsById };
            }
            const projection = loadProjection(allTurns, seq);
            for (const turn of prev.turnsById.values()) {
              if (turn.type === 'user' && !projection.turnsById.has(turn.id)) {
                projection.turnsById.set(turn.id, turn);
              }
            }
            return projection;
          });
          setHasSnapshot(true);
          // A reconnect (or a second tab) may deliver a snapshot that already
          // contains a turn this tab sent optimistically — drop it by clientId.
          setOptimisticTurns((prev) => reconcileOptimistic(prev, allTurns));
          break;
        }
        case 'session:run': {
          const { sessionId, runId, userTurn } = data.payload;
          if (sessionId === currentSessionId) {
            dispatchRun({ type: 'started', sessionId, runId });
            setReducerState(prev => setTurn(prev, userTurn));
            setOptimisticTurns(prev => reconcileOptimistic(prev, [userTurn]));
            setCorrection(undefined);
          }
          break;
        }
        case 'session:queue': {
          if (data.payload.sessionId === currentSessionId) {
            setQueue(prev => updateQueue(prev, data.payload));
          }
          break;
        }
        case 'correction:ack': {
          const { sessionId, runId, correctionId, applied } = data.payload;
          if (sessionId === currentSessionId && runId === currentRunId) {
            setCorrection(prev => updateCorrection(prev, { correctionId, status: applied ? 'applied' : 'rejected' }));
          }
          break;
        }
        case 'turn:delta': {
          if (!currentSessionId || data.payload.sessionId !== currentSessionId) { break; }
          const { delta } = data.payload;
          latestLiveSeq.current = Math.max(latestLiveSeq.current, delta.seq);
          // Session sequences include events that do not change the turn.
          // Reconnection obtains a fresh snapshot through the WebSocket.
          setReducerState(prev => applyDelta(prev, delta).state);
          break;
        }
        case 'run:completed': {
          if (!currentSessionId) { break; }
          const { runId, success, stopped, summary, seq, turn, stopReasonCode, errorEnvelope, resumable } = data.payload;
          const expectedRunId = currentRunId ?? runRecovery.interruptedRunId;
          if (expectedRunId && expectedRunId !== runId) { break; }
          latestLiveSeq.current = Math.max(latestLiveSeq.current, seq);
          dispatchRun({ type: 'finished', sessionId: currentSessionId, runId, success, stopped });
          setReducerState((prev) =>
            applyRunCompleted(prev, { runId, seq, turn, stopReasonCode, errorEnvelope, resumable }),
          );
          void refetchQuotas();
          console.log('[AgentsPage] Run completed:', summary);
          break;
        }
        case 'error': {
          const { code, message } = data.payload;
          messageApi.error(t('page.msg.agentError', { code, message }, `Agent error [${code}]: ${message}`));
          break;
        }
      }
    },
  });

  const hasTranscript = !!currentSessionId || optimisticTurns.size > 0;
  // A chat opens at its latest message. Observe the content as well as the
  // viewport, since streamed text and expanded tool details change its height.
  useLayoutEffect(() => {
    if (settingsView) { return; }
    jumpToLatest();
    const content = transcriptContentRef.current;
    const viewport = scrollContainerRef.current;
    if (!content || !viewport) { return; }
    const observer = new ResizeObserver(() => {
      if (followingRef.current) { viewport.scrollTop = viewport.scrollHeight; }
    });
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [currentSessionId, settingsView, hasTranscript, jumpToLatest]);

  // Navigation is driven by the URL. Only a URL change resets the projection,
  // so rapid selections cannot clear a snapshot for the already selected chat.
  const handleSessionChange = useCallback((sessionId: string) => {
    setSearchParams({ session: sessionId });
  }, [setSearchParams]);

  const resetSession = useCallback((sessionId: string | null) => {
    setContextRequest(undefined);
    setBranchOpen(false);
    setSelectedInspectorRunId(null);
    popovers.closeAll();
    setCurrentSessionId(sessionId);
    setLoadedSessionId(null);
    selectionVersion.current++;
    latestLiveSeq.current = 0;
    dispatchRun({ type: 'select', sessionId });
    setModelSettings({ tier: 'auto', effort: 'default' });
    setWorkspace({ mode: 'local' });
    setAccessProfile('all');
    setClearedApprovalsSessionId(null);
    setToolAccess(readSavedToolAccess(projectId, harness.effectiveDefaultBackend) ?? 'ask');
    setBackendId(harness.effectiveDefaultBackend);
    setQueue(initialQueue(sessionId));
    setCorrection(undefined);
    setEditingId(null);
    const draft = readDraft(draftKey(projectId, sessionId));
    setTask(draft.text);
    setAttachments(draft.attachments);
    setContextRefs(draft.contextRefs ?? []);
    setMentionDismissed(false);
    setMentionIndex(0);
    setPlanModalOpen(false);
    setOptimisticTurns(new Map());
    setReducerState(createInitialState());
    setHasSnapshot(false);
  }, [projectId, popovers, harness.effectiveDefaultBackend]);

  useAgentHotkeys({
    enabled: !settingsView,
    onNewChat: () => { setSearchParams({}); resetSession(null); focusComposer(); },
    onToggleInspector: currentSessionId ? () => workspaceTabs.togglePane('changes') : undefined,
    onTogglePlanMode: () => setAgentMode(prev => prev === 'plan' ? 'execute' : 'plan'),
    onEscapeLayer: () => {
      if (suggestionsOpen) { setSuggestionsDismissed(true); return true; }
      if (mentionsOpen) { setMentionDismissed(true); return true; }
      if (swarmRosterOpen) { setSwarmRosterOpen(false); return true; }
      if (popovers.activePopover) { popovers.closeAll(); return true; }
      if (helpOpen) { setHelpOpen(false); return true; }
      if (branchOpen) { setBranchOpen(false); return true; }
      if (workspaceTabs.isOpen) { workspaceTabs.collapsePane(); return true; }
      return false;
    },
  });

  // Multi-tab session deletion sync (`S-486.1`).
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') { return; }
    const channel = new BroadcastChannel('kb-agents-sessions');
    channel.onmessage = (event: MessageEvent<{ type?: string; sessionId?: string }>) => {
      if (event.data?.type === 'deleted' && event.data.sessionId === currentSessionId) {
        setSearchParams({});
        resetSession(null);
      }
    };
    return () => channel.close();
  }, [currentSessionId, resetSession, setSearchParams]);

  const requestedHandoff = searchParams.get('handoffUrl');
  const handoffUrl = requestedHandoff && isSafeStudioRelativePath(requestedHandoff) ? requestedHandoff : null;
  const handoffMutation = useMutateData<void, { session: AgentSessionInfo; parentSessionId: string }>(
    currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/handoff` : '/v1/plugins/agents/sessions/noop/handoff',
    'POST',
  );
  const selectedIsAutomation = selectedChat?.origin?.kind === 'workflow' || selectedChat?.origin?.kind === 'trigger';

  const handleHandoffToChat = useCallback(async () => {
    if (!currentSessionId) { return; }
    try {
      const result = await handoffMutation.mutateAsync(undefined);
      handleSessionChange(result.session.id);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('common.requestFailed', undefined, 'Request failed'));
    }
  }, [currentSessionId, handoffMutation, handleSessionChange, messageApi, t]);

  const requestedSession = searchParams.get('session');
  useLayoutEffect(() => {
    if (requestedSession === currentSessionId) { return; }
    if (requestedSession && requestedSession === createdSession.current) {
      createdSession.current = null;
      setCurrentSessionId(requestedSession);
      setLoadedSessionId(requestedSession);
      return;
    }
    createdSession.current = null;
    resetSession(requestedSession);
  }, [requestedSession, currentSessionId, resetSession]);

  const handleStart = useCallback(async () => {
    if (!task.trim() && !attachments.length) { return; }
    if (attachments.some(file => file.uploading)) {
      messageApi.info(t('page.msg.attachmentsUploading', undefined, 'Wait for attachments to finish uploading.'));
      return;
    }
    const readyAttachments = attachments.filter((file): file is DraftAttachment & { attachmentId: string } => Boolean(file.attachmentId));
    const userMessage = task.trim() || t('page.reviewAttachedFiles', undefined, 'Review attached files');
    jumpToLatest();
    const originalDraft = { text: task, attachments, contextRefs };
    setTask('');
    setAttachments([]);
    setContextRefs([]);
    const version = selectionVersion.current;
    dispatchRun({ type: 'starting', sessionId: currentSessionId });
    setCorrection(undefined);

    const clientId = crypto.randomUUID();
    const optimisticTurn: Turn = {
      id: `optimistic-${clientId}`,
      type: 'user',
      sequence: Number.MAX_SAFE_INTEGER,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [{ type: 'text', id: 'opt-1', timestamp: new Date().toISOString(), content: userMessage, role: 'user' }],
      metadata: {
        agentId: 'user',
        clientId,
        ...(readyAttachments.length ? {
          attachments: readyAttachments.map((file) => ({
            id: file.attachmentId,
            name: file.name,
            mimeType: file.mimeType,
            kind: file.kind,
            sizeBytes: file.sizeBytes,
            sha256: file.sha256 ?? '',
          })),
        } : {}),
        ...(contextRefs.length ? { contextRefs } : {}),
      },
    };
    setOptimisticTurns((prev) => new Map(prev).set(clientId, optimisticTurn));

    try {
      const response = await startRunMutation.mutateAsync({
        task: userMessage,
        agentId,
        sessionId: currentSessionId ?? undefined,
        tier,
        effort: modelSettings.effort,
        workspace: !currentSessionId && workspace.mode === 'worktree'
          ? { mode: 'worktree', sourceRef: workspace.sourceRef?.trim() || undefined } : undefined,
        toolPolicy: { mode: toolAccess },
        ...(!currentSessionId
          ? { accessProfileId: effectiveReadOnly ? 'read-only' : accessProfile }
          : effectiveReadOnly
            ? { accessProfileId: 'read-only' as const }
            : {}),
        backendId: backendId as RunRequest['backendId'],
        ...(backendId !== 'native' && externalModel ? { model: externalModel } : {}),
        ...(backendId !== 'native' && externalEffort ? { backendEffort: externalEffort } : {}),
        enableEscalation,
        responseMode,
        mode: agentMode,
        clientId,
        ...(readyAttachments.length ? { attachmentIds: readyAttachments.map((file) => file.attachmentId) } : {}),
        ...(contextRefs.length ? { contextRefs } : {}),
      });

      if (version !== selectionVersion.current) { return; }
      if (!currentSessionId) {
        dispatchRun({ type: 'select', sessionId: response.sessionId });
        setQueue(initialQueue(response.sessionId));
        createdSession.current = response.sessionId;
        setSearchParams({ session: response.sessionId }, { replace: true });
      }

      dispatchRun({ type: 'started', sessionId: response.sessionId, runId: response.runId });

      // The real user turn is already known from the REST response — reconcile
      // immediately by id, no need to wait on a WS round-trip. User turns never
      // get a turn:delta (createUserTurn writes directly to turns.json, outside
      // the event log the delta pipeline is derived from), so this is the only
      // reconciliation path for them.
      setReducerState((prev) => setTurn(prev, response.userTurn));
      setOptimisticTurns((prev) => {
        const next = new Map(prev);
        next.delete(clientId);
        return next;
      });
    } catch (error) {
      if (version !== selectionVersion.current) { return; }
      setOptimisticTurns((prev) => {
        const next = new Map(prev);
        next.delete(clientId);
        return next;
      });
      setTask(prev => prev || originalDraft.text);
      setAttachments(prev => prev.length ? prev : originalDraft.attachments);
      setContextRefs(prev => prev.length ? prev : originalDraft.contextRefs);
      dispatchRun({ type: 'start-failed', sessionId: currentSessionId });
      messageApi.error(t('page.msg.failedStart', { message: error instanceof Error ? error.message : String(error) }, `Failed to start: ${error instanceof Error ? error.message : String(error)}`));
    }
  }, [
    task, agentId, currentSessionId, tier, modelSettings.effort, workspace, toolAccess, accessProfile, backendId, externalModel, externalEffort, enableEscalation,
    responseMode, agentMode, setSearchParams, startRunMutation, messageApi, attachments, contextRefs, jumpToLatest, t,
  ]);

  const handleResumeQuota = useCallback(async () => {
    if (!currentSessionId || runStatus === 'running' || runStatus === 'stopping' || startRunMutation.isLoading) {
      return;
    }
    const resumePrompt = t(
      'quota.resumePrompt',
      undefined,
      'Continue from where the previous run stopped due to a quota limit.',
    );
    jumpToLatest();
    const version = selectionVersion.current;
    dispatchRun({ type: 'starting', sessionId: currentSessionId });
    setCorrection(undefined);
    const clientId = crypto.randomUUID();
    const optimisticTurn: Turn = {
      id: `optimistic-${clientId}`,
      type: 'user',
      sequence: Number.MAX_SAFE_INTEGER,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [{ type: 'text', id: 'opt-1', timestamp: new Date().toISOString(), content: resumePrompt, role: 'user' }],
      metadata: { agentId: 'user', clientId },
    };
    setOptimisticTurns((prev) => new Map(prev).set(clientId, optimisticTurn));
    try {
      const response = await startRunMutation.mutateAsync({
        task: resumePrompt,
        agentId,
        sessionId: currentSessionId,
        tier,
        effort: modelSettings.effort,
        toolPolicy: { mode: toolAccess },
        ...(backendId !== 'native' ? { backendId: backendId as RunRequest['backendId'] } : {}),
        enableEscalation,
        responseMode,
        mode: agentMode,
        clientId,
      });
      if (version !== selectionVersion.current) { return; }
      dispatchRun({ type: 'started', sessionId: response.sessionId, runId: response.runId });
      setReducerState((prev) => setTurn(prev, response.userTurn));
      setOptimisticTurns((prev) => {
        const next = new Map(prev);
        next.delete(clientId);
        return next;
      });
    } catch (error) {
      if (version !== selectionVersion.current) { return; }
      setOptimisticTurns((prev) => {
        const next = new Map(prev);
        next.delete(clientId);
        return next;
      });
      dispatchRun({ type: 'start-failed', sessionId: currentSessionId });
      messageApi.error(
        t(
          'page.msg.failedStart',
          { message: error instanceof Error ? error.message : String(error) },
          `Failed to start: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }, [
    currentSessionId,
    runStatus,
    startRunMutation,
    t,
    jumpToLatest,
    agentId,
    tier,
    modelSettings.effort,
    toolAccess,
    backendId,
    enableEscalation,
    responseMode,
    agentMode,
    messageApi,
  ]);

  const handleStop = useCallback(async () => {
    if (!currentRunId || !currentSessionId) { return; }
    const version = selectionVersion.current;
    try {
      const result = await stopMutation.mutateAsync({ reason: 'Stopped by user' });
      if (version !== selectionVersion.current) { return; }
      if (result.runId !== currentRunId) {
        messageApi.error(t('page.msg.stopMismatch', undefined, 'Stop response did not match the selected run'));
        return;
      }
      if (!result.stopped && result.finalStatus === 'stopping') {
        messageApi.error(t('page.msg.stopUnconfirmed', undefined, 'Stop was not confirmed'));
        return;
      }
      dispatchRun({ type: 'stop-result', sessionId: currentSessionId, runId: currentRunId, outcome: result.finalStatus });
      if (result.finalStatus === 'not_found') { messageApi.error(t('page.msg.runNotFound', undefined, 'Run was not found')); }
      else if (result.finalStatus !== 'stopping') { messageApi.info(t('page.msg.runAlreadyFinished', undefined, 'Run already finished')); }
    } catch (error) {
      if (version !== selectionVersion.current) { return; }
      messageApi.error(t('page.msg.failedStop', { message: error instanceof Error ? error.message : String(error) }, `Failed to stop: ${error instanceof Error ? error.message : String(error)}`));
    }
  }, [currentRunId, currentSessionId, stopMutation, messageApi, t]);

  const applyQueueResult = (sessionId: string, result: QueueMutationResult) => {
    setQueue(prev => updateQueue(prev, { sessionId, ...result }));
    if (result.outcome === 'dispatching') { messageApi.info(t('page.msg.alreadyStarted', undefined, 'Message has already started')); }
    if (result.outcome === 'not_found') { messageApi.error(t('page.msg.pendingNotFound', undefined, 'Pending message was not found')); }
    if (result.outcome === 'unavailable') { messageApi.error(t('page.msg.queueUnavailable', undefined, 'Queue is unavailable')); }
  };

  const addFiles = async (files: FileList | File[]) => {
    const version = selectionVersion.current;
    const incoming = Array.from(files);
    const availableSlots = Math.max(0, MAX_ATTACHMENTS_PER_DRAFT - attachments.length);
    for (const file of incoming.slice(0, availableSlots)) {
      const mimeType = inferAttachmentMime(file);
      const kind = attachmentKind(mimeType);
      if (kind === 'unsupported' || file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
        messageApi.error(
          t(
            'page.msg.fileTooLarge',
            { name: file.name },
            `${file.name}: supported images, PDFs, or text files up to 5 MB only.`,
          ),
        );
        continue;
      }
      const localId = crypto.randomUUID();
      let encoded: { contentBase64: string; previewUrl?: string };
      try {
        encoded = await fileToBase64(file, kind);
      } catch {
        messageApi.error(t('page.msg.fileReadError', { name: file.name }, `Could not read ${file.name}`));
        continue;
      }
      if (version !== selectionVersion.current) { return; }
      const optimistic: DraftAttachment = {
        id: localId,
        name: file.name,
        mimeType,
        kind,
        sizeBytes: file.size,
        previewUrl: encoded.previewUrl,
        uploading: true,
      };
      setAttachments((prev) => [...prev, optimistic].slice(0, MAX_ATTACHMENTS_PER_DRAFT));
      try {
        const uploaded = await uploadAttachmentMutation.mutateAsync({
          name: file.name,
          mimeType,
          contentBase64: encoded.contentBase64,
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
        });
        if (version !== selectionVersion.current) { return; }
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === localId
              ? {
                  ...item,
                  attachmentId: uploaded.attachment.id,
                  sizeBytes: uploaded.attachment.sizeBytes,
                  sha256: uploaded.attachment.sha256,
                  uploading: false,
                }
              : item,
          ),
        );
      } catch (error) {
        if (version !== selectionVersion.current) { return; }
        setAttachments((prev) => prev.filter((item) => item.id !== localId));
        messageApi.error(
          error instanceof Error
            ? error.message
            : t('page.msg.fileUploadError', { name: file.name }, `Could not upload ${file.name}`),
        );
      }
    }
  };

  const removeAttachment = useCallback((file: DraftAttachment) => {
    setAttachments((prev) => prev.filter((item) => item.id !== file.id));
    if (file.attachmentId) {
      void deleteAttachmentMutation.mutateAsync({ attachmentId: file.attachmentId }).catch(() => undefined);
    }
  }, [deleteAttachmentMutation]);

  const handleCorrection = async () => {
    if (submittingControl.current) { return; }
    if (parseSlashCommand(task)) { handleSend(); return; }
    if (attachments.length) { messageApi.error(t('page.msg.removeAttachmentsCorrection', undefined, 'Remove attachments before sending a correction')); return; }
    if (!currentRunId || !currentSessionId || !task.trim()) { return; }
    const version = selectionVersion.current;
    const message = task.trim();
    submittingControl.current = true;
    try {
      const result = await correctMutation.mutateAsync({ message });
      if (version !== selectionVersion.current) { return; }
      if (!result.correctionId || (!result.applied && !result.routedTo.length)) {
        messageApi.error(result.reason || t('page.msg.correctionFailed', undefined, 'Correction could not be applied'));
        return;
      }
      setCorrection(prev => updateCorrection(prev, { correctionId: result.correctionId, status: result.applied ? 'applied' : 'routed' }));
      setTask(prev => prev.trim() === message ? '' : prev);
    } catch (error) {
      if (version === selectionVersion.current) { messageApi.error(t('page.msg.failedCorrect', { message: error instanceof Error ? error.message : String(error) }, `Failed to correct: ${error instanceof Error ? error.message : String(error)}`)); }
    } finally { submittingControl.current = false; }
  };

  const handleQueue = async () => {
    if (submittingControl.current) { return; }
    if (parseSlashCommand(task)) { handleSend(); return; }
    if (attachments.length) { messageApi.error(t('page.msg.removeAttachmentsQueue', undefined, 'Remove attachments before queuing a message')); return; }
    if (!currentSessionId || !task.trim()) { return; }
    const version = selectionVersion.current;
    const text = task.trim();
    submittingControl.current = true;
    try {
      const result = await enqueueMutation.mutateAsync({ id: crypto.randomUUID(), text });
      if (version !== selectionVersion.current) { return; }
      applyQueueResult(currentSessionId, result);
      if (result.outcome === 'queued') { setTask(prev => prev.trim() === text ? '' : prev); }
    } catch (error) {
      if (version === selectionVersion.current) { messageApi.error(t('page.msg.failedQueue', { message: error instanceof Error ? error.message : String(error) }, `Failed to queue: ${error instanceof Error ? error.message : String(error)}`)); }
    } finally { submittingControl.current = false; }
  };

  const handleEditQueue = async (id: string, remove: boolean) => {
    if (!currentSessionId) { return; }
    const version = selectionVersion.current;
    try {
      const result = remove ? await deleteQueueMutation.mutateAsync({ id })
        : await editQueueMutation.mutateAsync({ id, text: editingText.trim() });
      if (version !== selectionVersion.current) { return; }
      applyQueueResult(currentSessionId, result);
      setEditingId(null);
    } catch (error) {
      if (version === selectionVersion.current) { messageApi.error(t('page.msg.failedEditQueue', { message: error instanceof Error ? error.message : String(error) }, `Failed to change pending message: ${error instanceof Error ? error.message : String(error)}`)); }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (suggestionsOpen) {
      if (e.key === 'Escape') { e.preventDefault(); setSuggestionsDismissed(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); setSuggestionIndex(index => (index + (e.key === 'ArrowDown' ? 1 : -1) + suggestionCount) % suggestionCount); return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault(); selectSuggestion(suggestionIndex % suggestionCount); return;
      }
    }
    if (mentionsOpen) {
      if (e.key === 'Escape') { e.preventDefault(); setMentionDismissed(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((idx) => (idx + (e.key === 'ArrowDown' ? 1 : -1) + mentionItems.length) % mentionItems.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        const chosen = mentionItems[mentionIndex % mentionItems.length];
        if (chosen) { selectMention(chosen); }
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !startRunMutation.isLoading) {
      e.preventDefault();
      const command = parseSlashCommand(task);
      if (command) {
        const resolved = resolveSlashCommand(task, commands);
        if (resolved) {
          setTask(''); invokeCommand(resolved.name, resolved.args);
        } else { messageApi.info(t('page.msg.unknownCommand', undefined, 'Unknown command. Type / to view available commands.')); }
        return;
      }
      if (runStatus === 'running') { void handleQueue(); }
      else if (runStatus !== 'stopping') { handleSend(); }
    }
  };

  const isRunning = runStatus === 'running' || runStatus === 'stopping' || startRunMutation.isLoading;
  const isSwitchingSession = currentSessionId !== null && currentSessionId !== loadedSessionId;

  const turns = useMemo(() => {
    if (isSwitchingSession) { return []; }

    // No merge, no LWW: before the WS snapshot arrives, show REST history;
    // once it lands, the reducer's projection is authoritative and alone —
    // REST data is never consulted again for this session.
    const baseById = new Map<string, Turn>(
      (hasSnapshot ? [] : sessionTurnsData?.turns ?? []).map(turn => [turn.id, turn]),
    );
    // A start acknowledgement can arrive before the first socket snapshot.
    for (const turn of reducerState.turnsById.values()) { baseById.set(turn.id, turn); }
    const acknowledged = new Set([...baseById.values()]
      .filter(turn => turn.type === 'user' && turn.metadata.clientId)
      .map(turn => turn.metadata.clientId));
    const pending = [...optimisticTurns.values()].filter(turn => !acknowledged.has(turn.metadata.clientId));
    return [...baseById.values(), ...pending].sort(compareTurns);
  }, [isSwitchingSession, hasSnapshot, sessionTurnsData, reducerState.turnsById, optimisticTurns]);

  useEffect(() => {
    if (!isRunning || !currentSessionId || !currentRunId) { return; }
    const terminalTurn = turns.find(
      (turn) =>
        turn.type === 'assistant' &&
        turn.metadata?.runId === currentRunId &&
        (turn.status === 'failed' || Boolean(extractQuotaExceededInfo(turn))),
    );
    if (terminalTurn) {
      dispatchRun({
        type: 'finished',
        sessionId: currentSessionId,
        runId: currentRunId,
        success: false,
        stopped: false,
      });
    }
  }, [isRunning, currentSessionId, currentRunId, turns]);

  const activeConfirmationIdsKey = turns
    .flatMap((turn) => (
      turn.status === 'streaming' && turn.metadata.runId === currentRunId
        ? (turn.metadata.toolConfirmations ?? []).map((item) => item.id)
        : []
    ))
    .sort()
    .join('\n');
  const prevConfirmationsRef = useRef<{ sessionId: string | null; ids: Set<string> }>({
    sessionId: null,
    ids: new Set(),
  });
  useEffect(() => {
    const currentIds = new Set(activeConfirmationIdsKey ? activeConfirmationIdsKey.split('\n') : []);
    const prev = prevConfirmationsRef.current;
    prevConfirmationsRef.current = { sessionId: currentSessionId, ids: currentIds };
    if (!currentSessionId || prev.sessionId !== currentSessionId || !sessionApprovalsEndpoint) {
      return;
    }
    const resolvedAny = [...prev.ids].some((id) => !currentIds.has(id));
    if (resolvedAny) {
      setClearedApprovalsSessionId((cur) => (cur === currentSessionId ? null : cur));
      void refetchSessionApprovals();
    }
  }, [activeConfirmationIdsKey, currentSessionId, sessionApprovalsEndpoint, refetchSessionApprovals]);

  const turnsWithThinkingLoader = useMemo<Turn[]>(() => {
    if (!isRunning) { return turns; }

    const hasActiveAssistant = turns.some((t) => t.type === 'assistant' && t.status === 'streaming');
    if (hasActiveAssistant) { return turns; }

    const lastUserTurn = [...turns].reverse().find((t) => t.type === 'user');
    if (!lastUserTurn) { return turns; }

    const hasTerminalAssistantAfterUser = turns.some(
      (t) =>
        t.type === 'assistant' &&
        (t.status === 'completed' || t.status === 'failed' || Boolean(extractQuotaExceededInfo(t))) &&
        t.sequence > lastUserTurn.sequence,
    );
    if (hasTerminalAssistantAfterUser) { return turns; }

    const loaderTurn: Turn = {
      id: `thinking-loader-${lastUserTurn.id}`,
      type: 'assistant',
      sequence: lastUserTurn.sequence + 0.1,
      startedAt: lastUserTurn.startedAt,
      completedAt: null,
      status: 'streaming',
      steps: [],
      metadata: { agentId: 'assistant-loader' },
    };

    return [...turns, loaderTurn].sort(compareTurns);
  }, [isRunning, turns]);

  const lastTurn = turns.at(-1);
  const sessionSurfaces = useMemo<StudioSurfaceDescriptor[]>(() => {
    const map = new Map<string, StudioSurfaceDescriptor>();
    for (const turn of turns) {
      for (const step of turn.steps) {
        if (step.type === 'tool_use' && Array.isArray(step.metadata?.surfaces)) {
          for (const surface of step.metadata.surfaces) {
            if (surface && typeof surface.instanceId === 'string') {
              map.set(surface.instanceId, surface);
            }
          }
        }
      }
    }
    return Array.from(map.values());
  }, [turns]);
  const netDiffDockQuery = useData<SessionNetDiffResponse>(
    currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/net-diff` : '',
    { enabled: Boolean(currentSessionId), staleTime: 5000 },
  );
  const sessionRunsDockQuery = useData<SessionRunsResponse>(
    currentSessionId ? `/v1/plugins/agents/sessions/${currentSessionId}/runs` : '',
    { enabled: Boolean(currentSessionId), staleTime: 5000 },
  );
  const prevRunStatusRef = useRef(runStatus);
  useEffect(() => {
    const prev = prevRunStatusRef.current;
    prevRunStatusRef.current = runStatus;
    if (currentSessionId && prev === 'running' && runStatus !== 'running') {
      void netDiffDockQuery.refetch?.();
      void sessionRunsDockQuery.refetch?.();
      void sessionPlanQuery.refetch?.();
    }
  }, [currentSessionId, runStatus, netDiffDockQuery.refetch, sessionRunsDockQuery.refetch, sessionPlanQuery.refetch]);
  const swarmWave = useMemo(
    () => extractSwarmDockWave(turns, sessionRunsDockQuery.data?.runs),
    [turns, sessionRunsDockQuery.data?.runs],
  );
  const availableAgents = useMemo<AgentTabSnapshot[]>(() => {
    const byTitle = new Map<string, AgentTabSnapshot>();
    const put = (agent: AgentTabSnapshot) => {
      const key = agent.title.trim().toLowerCase() || agent.runId;
      byTitle.set(key, agent);
    };
    for (const turn of turns) {
      const isStreaming = turn.status === 'streaming';
      for (const step of turn.steps) {
        if (step.type === 'subagent') {
          const runId = step.turnId || step.id;
          const status = step.status === 'running' && !isStreaming ? 'interrupted' : step.status;
          put({
            runId,
            title: step.agentName || step.task,
            task: step.task,
            status,
            summary: step.summary,
            error: status === 'failed' ? step.summary : undefined,
          });
        }
      }
    }
    for (const item of swarmWave.items) {
      put(item);
    }
    return Array.from(byTitle.values());
  }, [turns, swarmWave.items]);
  useEffect(() => {
    workspaceTabs.syncLiveData(availableAgents, sessionSurfaces);
  }, [availableAgents, sessionSurfaces, workspaceTabs.syncLiveData]);
  const aggregateSurfaceAttention: StudioSurfaceAttention = useMemo(() => {
    let best: StudioSurfaceAttention = 'idle';
    for (const surface of sessionSurfaces) {
      const state = surfaceAttention[surface.instanceId] ?? 'idle';
      if (state === 'needs_approval') { return 'needs_approval'; }
      if (state === 'needs_input') { best = 'needs_input'; }
    }
    return best;
  }, [sessionSurfaces, surfaceAttention]);
  const handleInspectRun = useCallback((runId: string) => {
    const existing = availableAgents.find((a) => a.runId === runId);
    setSelectedInspectorRunId(runId);
    workspaceTabs.openAgentTab(existing ?? { runId, title: runId });
  }, [availableAgents, workspaceTabs]);
  const defaultInspectorTab: CoreInspectorTabId =
    (netDiffDockQuery.data?.diffStats?.files ?? 0) > 0
      ? 'changes'
      : swarmWave.total > 0
        ? 'runs'
        : 'changes';
  const showDock = Boolean(currentSessionId && (swarmWave.visible || (netDiffDockQuery.data?.diffStats?.files ?? 0) > 0));
  const offeredPlugin = !isRunning && !isSwitchingSession && workspace.mode === 'local' && backendsQuery.data?.securedMode === false ? changedPlugin(lastTurn) : undefined;
  const isLoading = isSwitchingSession || (turnsFetching && turns.length === 0 && !!currentSessionId);
  const llmUnconfigured = Boolean(
    workspaceContext
    && !workspaceContext.llmReady
    && backendId === 'native'
    && !harness.detectedCliHarness,
  );
  const hasUploadingAttachments = attachments.some((file) => file.uploading);
  const canSend = (!!task.trim() || attachments.length > 0)
    && !hasUploadingAttachments
    && !startRunMutation.isLoading
    && !llmUnconfigured
    && !runnerPolicyIncompatible
    && !runnerReadOnlyIncompatible
    && !quotaExhausted;

  const handleEditRerunTurn = useCallback(async (targetTurn: Turn, nextTask: string) => {
    if (!currentSessionId) { return; }
    try {
      const existingAttachmentIds = targetTurn.metadata?.attachments?.map((a) => a.id);
      const existingContextRefs = targetTurn.metadata?.contextRefs;
      const response = await editRerunMutation.mutateAsync({
        sessionId: currentSessionId,
        turnId: targetTurn.id,
        body: {
          task: nextTask,
          ...(existingAttachmentIds?.length ? { attachmentIds: existingAttachmentIds } : {}),
          ...(existingContextRefs?.length ? { contextRefs: existingContextRefs } : {}),
          toolPolicy: { mode: toolAccess },
          tier,
          effort: modelSettings.effort,
          backendId: backendId as RunRequest['backendId'],
          ...(backendId !== 'native' && externalModel ? { model: externalModel } : {}),
          ...(backendId !== 'native' && externalEffort ? { backendEffort: externalEffort } : {}),
          responseMode,
          enableEscalation,
        },
      });
      dispatchRun({ type: 'started', sessionId: response.sessionId, runId: response.runId });
      setReducerState((prev) => {
        const nextTurns = new Map<string, Turn>();
        for (const [id, tItem] of prev.turnsById.entries()) {
          if (tItem.sequence < targetTurn.sequence || tItem.metadata?.runId === response.runId) {
            nextTurns.set(id, tItem);
          }
        }
        nextTurns.set(response.userTurn.id, response.userTurn);
        return { ...prev, turnsById: nextTurns };
      });
    } catch (error) {
      messageApi.error(
        error instanceof Error
          ? error.message
          : t('conversation.editTurnError', undefined, 'Could not edit and rerun message'),
      );
      throw error;
    }
  }, [
    currentSessionId,
    editRerunMutation,
    toolAccess,
    tier,
    modelSettings.effort,
    backendId,
    externalModel,
    externalEffort,
    responseMode,
    enableEscalation,
    refetchTurns,
    messageApi,
    t,
  ]);

  const handleRetryTurn = useCallback((failedTurn: Turn) => {
    const failedIndex = turns.findIndex(item => item.id === failedTurn.id);
    const priorUser = [...turns.slice(0, failedIndex >= 0 ? failedIndex : turns.length)]
      .reverse()
      .find(item => item.type === 'user');
    const prompt = priorUser?.steps.find(step => step.type === 'text')?.content?.trim();
    if (!prompt) { return; }
    setTask(prompt);
    focusComposer();
  }, [turns]);

  const slashDescription = (command: SlashCommandDescriptor) =>
    t(`slash.${command.name}.description`, undefined, command.description);
  const slashHint = (command: SlashCommandDescriptor) =>
    command.argumentHint === '[focus]'
      ? t('slash.compact.hint', undefined, '[focus]')
      : command.argumentHint;
  const commandsGroupLabel = t('page.groupCommands', undefined, 'Commands');
  const skillsGroupLabel = t('page.groupSkills', undefined, 'Skills');
  const jumpToLatestLabel = t('page.jumpToLatest', undefined, 'Jump to latest');

  useEffect(() => {
    if (prevRunningRef.current && !isRunning) {
      setFileRefreshNonce((n) => n + 1);
    }
    prevRunningRef.current = isRunning;
  }, [isRunning]);

  return (
    <div className={styles.pageRoot}>
      {contextHolder}
      <WorkspaceFileOpenerProvider onOpenFile={handleOpenFile}>
      <div className={styles.pageRow}>
      <main className={`${styles.mainPane} ${settingsView ? '' : currentSessionId ? styles.mainSession : styles.mainCentered}`}>
      {settingsView ? <AgentProjectSettings onBack={returnToChat}
        harness={harness}
        workspaceContext={workspaceContextQuery}
        section={searchParams.get('section') ?? 'runners'} onSection={section => {
          const next = new URLSearchParams(searchParams);
          next.set('section', section);
          setSearchParams(next, { replace: true });
        }} /> : <>
      {currentSessionId && <header className={styles.chatHeader}>
        <div className={styles.chatTitleGroup}>
          <h1 className={styles.chatTitle}>{chatTitle}</h1>
          {selectedChat?.workspace?.mode === 'worktree' ? (
            <span className={styles.chatScopeBadge} title={selectedChat.workspace.branch ?? t('workspace.isolatedWorktree', undefined, 'Worktree')}>
              <UIIcon name="BranchesOutlined" size="xs" color="secondary" />
              <span>{selectedChat.workspace.branch || t('workspace.isolatedWorktree', undefined, 'Worktree')}</span>
            </span>
          ) : workspaceContext?.git.branch ? (
            <span className={`${styles.chatScopeBadge} ${styles.chatScopeBranch}`} title={workspaceContext.git.branch}>
              <UIIcon name="BranchesOutlined" size="xs" color="secondary" />
              <span>{workspaceContext.git.branch}</span>
            </span>
          ) : null}
        </div>
        <div className={styles.chatHeaderActions}>
          {selectedChat?.parentSessionId && (
            <UIButton
              size="small"
              variant="text"
              onClick={() => handleSessionChange(selectedChat.parentSessionId!)}
            >
              {t('handoff.viewParent', undefined, 'View source run')}
            </UIButton>
          )}
          {selectedIsAutomation && (
            <UIButton
              size="small"
              variant="primary"
              loading={handoffMutation.isLoading}
              onClick={() => void handleHandoffToChat()}
              style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
            >
              {t('handoff.continueInChat', undefined, 'Continue in chat')}
            </UIButton>
          )}
          <UITooltip title={workspaceTabs.isOpen ? t('inspector.closeAria', undefined, 'Close inspector') : t('inspector.title', undefined, 'Inspector')}>
            <UIButton
              size="small"
              variant="text"
              aria-label={workspaceTabs.isOpen
                ? t('inspector.closeAria', undefined, 'Close inspector')
                : t('inspector.toggleAria', undefined, 'Toggle inspector')}
              aria-expanded={workspaceTabs.isOpen}
              aria-pressed={workspaceTabs.isOpen}
              icon={<UIIcon name="panel-right" size="sm" />}
              onClick={() => workspaceTabs.togglePane(defaultInspectorTab)}
              style={workspaceTabs.isOpen ? { background: token.colorFillSecondary, color: token.colorText } : undefined}
            >
              {!workspaceTabs.isOpen && (aggregateSurfaceAttention !== 'idle' || swarmWave.failed > 0 || swarmWave.running > 0) ? (
                <span
                  className={styles.surfaceAttentionDot}
                  data-tone={swarmWave.failed > 0 ? 'failed' : undefined}
                  data-attention={aggregateSurfaceAttention !== 'idle' ? aggregateSurfaceAttention : undefined}
                  aria-hidden="true"
                />
              ) : null}
            </UIButton>
          </UITooltip>
        </div>
      </header>}
      {currentSessionId || turnsWithThinkingLoader.length > 0 ? <div className={styles.transcriptOuter}>
        <div ref={scrollContainerRef} onScroll={handleTranscriptScroll} className={styles.transcriptScroll}>
        <div ref={transcriptContentRef} className={styles.transcriptInner}>
          <ConversationView
            turns={turnsWithThinkingLoader}
            isLoading={!!currentSessionId && isLoading}
            isError={!!currentSessionId && turnsError}
            onRetry={() => void refetchTurns()}
            onRetryTurn={handleRetryTurn}
            onEditRerunTurn={handleEditRerunTurn}
            canEditTurns={runStatus !== 'running' && runStatus !== 'stopping' && !selectedIsAutomation}
            onInsertDraft={handleInsertDraft}
            onOpenSurface={handleOpenSurface}
            onPinSurfaceContext={handlePinSurfaceContext}
            onSurfaceAttentionChange={handleSurfaceAttentionChange}
            onSurfaceLifecycleChange={handleSurfaceLifecycleChange}
            onInspectRun={handleInspectRun}
            sessionId={currentSessionId}
            projectId={projectId}
            onBranch={handleSessionChange}
            onResumeQuota={() => void handleResumeQuota()}
            onQuotaRefresh={() => void refetchQuotas()}
          />
        </div>
        </div>
        {showJumpToLatest && <div className={styles.jumpWrap}>
          <UITooltip title={jumpToLatestLabel}>
            <UIButton shape="circle" className={styles.jumpButton} aria-label={jumpToLatestLabel} icon={<UIIcon name="ArrowDownOutlined" />} onClick={jumpToLatest} />
          </UITooltip>
        </div>}
      </div> : <section aria-label={t('page.newConversationAria', undefined, 'New conversation')} className={styles.heroSection}>
        <h1 className={styles.heroTitle}>
          {t('page.heroTitle', undefined, 'What are we working on?')}
        </h1>
      </section>}

      {queue.pendingMessages.length > 0 && (
        <section aria-label={t('page.pendingMessages', undefined, 'Pending messages')} className={styles.queueSection}>
          <UITypographyText type="secondary">{t('page.pendingMessages', undefined, 'Pending messages')}</UITypographyText>
          {queue.pendingMessages.map(item => (
            <div key={item.id} className={styles.queueItem}>
              {editingId === item.id ? (
                <>
                  <UIInput aria-label={t('page.editPendingAria', undefined, 'Edit pending message')} value={editingText} onChange={setEditingText} />
                  <UIButton size="small" aria-label={t('page.savePendingAria', undefined, 'Save pending message')} disabled={!editingText.trim() || editQueueMutation.isLoading}
                    onClick={() => void handleEditQueue(item.id, false)}>{t('common.save', undefined, 'Save')}</UIButton>
                  <UIButton size="small" onClick={() => setEditingId(null)}>{t('common.cancel', undefined, 'Cancel')}</UIButton>
                </>
              ) : (
                <>
                  <UITypographyText className={styles.queueText}>{item.text}</UITypographyText>
                  <UIButton size="small" aria-label={t('page.editPendingAria', undefined, 'Edit pending message')} onClick={() => { setEditingId(item.id); setEditingText(item.text); }}>{t('common.edit', undefined, 'Edit')}</UIButton>
                  <UIButton size="small" aria-label={t('page.deletePendingAria', undefined, 'Delete pending message')} disabled={deleteQueueMutation.isLoading}
                    onClick={() => void handleEditQueue(item.id, true)}>{t('common.delete', undefined, 'Delete')}</UIButton>
                </>
              )}
            </div>
          ))}
        </section>
      )}
      {!currentSessionId && (
      <div role="status" className={styles.statusBar}>
        {runStatus === 'interrupted' && <UITypographyText type="secondary">{t('page.runInterrupted', undefined, 'Run interrupted')}</UITypographyText>}
        {runStatus === 'stopping' && <UITypographyText type="secondary">{t('page.runStopping', undefined, 'Stopping after current work settles')}</UITypographyText>}
        {runStatus === 'stopped' && <UITypographyText type="secondary">{t('page.runStopped', undefined, 'Run stopped')}</UITypographyText>}
        {correction && <UITypographyText type="secondary">
          {correction.status === 'applied' ? t('page.correctionApplied', undefined, 'Correction applied') : correction.status === 'routed' ? t('page.correctionRouted', undefined, 'Correction routed') : t('page.correctionRejected', undefined, 'Correction was not applied')}
        </UITypographyText>}
      </div>
      )}
      <McpProposals sessionId={currentSessionId} />
      {currentSessionId && sessionPlanQuery.data?.plan && sessionPlanQuery.data.revision
        && (sessionPlanQuery.data.plan.status === 'draft'
          || sessionPlanQuery.data.plan.status === 'approved'
          || sessionPlanQuery.data.plan.status === 'spec_ready') && (
          <PlanApprovalCard
            sessionId={currentSessionId}
            plan={sessionPlanQuery.data.plan}
            revision={sessionPlanQuery.data.revision}
            specMarkdown={sessionPlanQuery.data.specMarkdown}
            disabled={isRunning || selectedIsAutomation}
            access={toolAccess}
            model={modelSettings}
            onStarted={(runId) => dispatchRun({ type: 'started', sessionId: currentSessionId, runId })}
            onChanged={() => void sessionPlanQuery.refetch?.()}
            onOpenFullPlan={() => setPlanModalOpen(true)}
          />
        )}
      {currentSessionId && planModalOpen && (
        <PlanReview
          sessionId={currentSessionId}
          disabled={isRunning || selectedIsAutomation}
          access={toolAccess}
          model={modelSettings}
          open={planModalOpen}
          onOpenChange={setPlanModalOpen}
          onStarted={(runId) => dispatchRun({ type: 'started', sessionId: currentSessionId, runId })}
        />
      )}
      {projectId && currentSessionId && offeredPlugin && lastTurn?.completedAt && <LocalPluginOffer
        key={[projectId, currentSessionId, lastTurn.id].join('/')}
        projectId={projectId} slug={offeredPlugin}
        turn={lastTurn}
      />}
      <UIModal open={helpOpen} title={t('page.composerCommandsTitle', undefined, 'Composer commands')} footer={null} onCancel={() => setHelpOpen(false)}>
        <div className={styles.modalGrid}>
          {commands.filter(command => {
            const target = command.target ?? command.name;
            if (target === 'worktree' && currentSessionId) { return false; }
            if (target === 'compact' && !runnerSupportsCompaction) { return false; }
            return true;
          }).map(command =>
            <div key={command.name}><strong>/{command.name}</strong> {slashHint(command)} · {slashDescription(command)}</div>)}
        </div>
      </UIModal>
      {currentSessionId && branchOpen && <BranchPicker sessionId={currentSessionId} turns={turns}
        onClose={() => setBranchOpen(false)} onBranch={id => { setBranchOpen(false); handleSessionChange(id); }} />}
      {/* Composer */}
      <div
        ref={composerRef}
        className={`${styles.composerOuter} ${currentSessionId ? (compactViewport ? styles.composerOuterCompact : styles.composerOuterSession) : styles.composerOuterNew}`}
      >
        <div className={`${styles.composerInner} ${currentSessionId ? styles.composerInnerSession : styles.composerInnerNew}`}>
          <QuotaComposerPill status={quotaStatus} />
          {!currentSessionId && handoffUrl && (
            <div role="status" className={styles.preflightBanner}>
              <UIIcon name="LinkOutlined" size="xs" color="tertiary" />
              <UITypographyText type="secondary" className={styles.bannerText}>
                {t('handoff.untrustedNotice', undefined, 'Referenced route context is kept separate from your instructions.')}
              </UITypographyText>
              <code className={styles.bannerCode}>{handoffUrl}</code>
              <UIButton size="small" variant="text" onClick={() => navigate(handoffUrl)} style={{ color: token.colorTextSecondary }}>
                {t('handoff.returnToSource', undefined, 'Return to source page')} →
              </UIButton>
            </div>
          )}
          {!currentSessionId && llmUnconfigured && (
            <div role="status" className={styles.preflightBanner}>
              <UIIcon name="InfoCircleOutlined" size="xs" color="tertiary" />
              <UITypographyText type="secondary" className={styles.bannerText}>
                {t('page.unconfiguredHint', undefined, 'No LLM provider or connected CLI runner is configured yet.')}
              </UITypographyText>
              <UIButton size="small" variant="text" onClick={() => openSettings('runners')} style={{ color: token.colorTextSecondary }}>
                {t('page.openSetup', undefined, 'Open settings')} →
              </UIButton>
            </div>
          )}
          {(runnerPolicyIncompatible || runnerReadOnlyIncompatible) && (
            <div role="alert" className={styles.preflightBanner}>
              <UIIcon name="alert-circle" size="xs" color="warning" />
              <UITypographyText type="secondary" className={styles.bannerText}>
                {runnerReadOnlyIncompatible
                  ? t('page.runnerReadOnlyBlocked', { runner: activeRunnerCaps?.label ?? backendId }, `${activeRunnerCaps?.label ?? backendId} does not guarantee read-only or Plan mode execution. Your draft is preserved.`)
                  : t('page.runnerPolicyBlocked', {
                    runner: activeRunnerCaps?.label ?? backendId,
                    required: allowedToolPolicies?.includes('ask')
                      ? `${t('workspace.accessAsk', undefined, 'Ask')} / ${t('workspace.accessFull', undefined, 'Full access')}`
                      : t('workspace.accessFull', undefined, 'Full access'),
                    current: toolAccess === 'ask'
                      ? t('workspace.accessAsk', undefined, 'Ask')
                      : toolAccess === 'auto'
                        ? t('workspace.accessAuto', undefined, 'Auto')
                        : toolAccess === 'read-only'
                          ? t('workspace.accessReadOnly', undefined, 'Read-only')
                          : t('workspace.accessFull', undefined, 'Full access'),
                  }, `${activeRunnerCaps?.label ?? backendId} requires Full access to execute tools. Your current setting (${toolAccess}) was kept unchanged.`)}
              </UITypographyText>
              {runnerPolicyIncompatible && allowedToolPolicies?.includes('ask') && (
                <UIButton size="small" onClick={() => handleSetToolAccess('ask')}>
                  {t('page.switchToAsk', undefined, 'Switch to Ask')}
                </UIButton>
              )}
              {runnerPolicyIncompatible && allowedToolPolicies?.includes('full') && (
                <UIButton size="small" onClick={() => handleSetToolAccess('full')}>
                  {t('page.switchToFullAccess', undefined, 'Switch to Full access')}
                </UIButton>
              )}
              {!currentSessionId && (
                <UIButton size="small" variant="text" onClick={() => { setBackendId('native'); setExternalModel(undefined); setExternalEffort(undefined); }}>
                  {t('page.switchToNative', undefined, 'Use KB Labs Native')}
                </UIButton>
              )}
            </div>
          )}
          {!runnerPolicyIncompatible && !runnerReadOnlyIncompatible && quotaExhausted && (
            <div role="alert" className={styles.preflightBanner}>
              <UIIcon name="x-circle" size="xs" color="error" />
              <UITypographyText type="secondary" className={styles.bannerText}>
                {t('page.quotaExhaustedBanner', {
                  runner: activeRunnerCaps?.label ?? backendId,
                  reset: quotaResetLabel
                    ? t('page.quotaResetAt', { reset: quotaResetLabel }, `Resets ${quotaResetLabel}.`)
                    : t('page.quotaResetUnknown', undefined, 'Reset time unavailable.'),
                }, `Quota exhausted for ${activeRunnerCaps?.label ?? backendId}.`)}
              </UITypographyText>
              {!currentSessionId && backendId !== 'native' && (
                <UIButton size="small" variant="text" onClick={() => { setBackendId('native'); setExternalModel(undefined); setExternalEffort(undefined); }}>
                  {t('page.switchToNative', undefined, 'Use KB Labs Native')}
                </UIButton>
              )}
            </div>
          )}
          <UIDropzone label={t('page.dropzoneLabel', undefined, 'Drop files to attach')} disabled={runStatus === 'stopping'}
            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/markdown,application/json,text/csv,.ts,.tsx,.js,.jsx,.yaml,.yml" multiple
            onFiles={files => void addFiles(files)}>
          {({ openFilePicker }) => (
          <div className={styles.composerStage}>
            {suggestionsOpen && (
              <div
                className={styles.suggestionsFloat}
                style={{ border: `1px solid ${token.colorBorderSecondary}` }}
              >
                <div
                  role="listbox"
                  id="agent-composer-options"
                  aria-label={t('page.suggestionsAria', undefined, 'Composer suggestions')}
                  className={styles.suggestionsList}
                >
                  {([
                    {
                      key: 'commands',
                      label: commandsGroupLabel,
                      items: commandChoices.map(item => ({
                        name: '/' + item.name,
                        hint: slashHint(item),
                        description: slashDescription(item),
                      })),
                    },
                    {
                      key: 'skills',
                      label: skillsGroupLabel,
                      items: skillChoices.map(item => ({
                        name: '$' + item.name,
                        hint: undefined,
                        description: item.description,
                      })),
                    },
                  ]).map(group => group.items.length > 0 && <div key={group.key} role="group" aria-label={group.label}>
                    <div className={styles.suggestionsGroupLabel} style={{ color: token.colorTextSecondary }}>{group.label}</div>
                    {group.items.map(item => {
                      const index = group.key === 'commands'
                        ? commandChoices.findIndex(command => '/' + command.name === item.name)
                        : commandChoices.length + skillChoices.findIndex(skill => '$' + skill.name === item.name);
                      return <div key={item.name} id={'agent-suggestion-' + index} role="option"
                        aria-selected={index === suggestionIndex % suggestionCount}
                        onMouseDown={event => event.preventDefault()} onClick={() => selectSuggestion(index)}
                        className={styles.suggestionItem}
                        style={{ background: index === suggestionIndex % suggestionCount ? token.colorFillSecondary : undefined }}>
                        <span className={styles.suggestionName}>{item.name}</span>
                        {item.hint && <span className={styles.suggestionHint}>{item.hint}</span>}
                        <span className={styles.suggestionDesc} style={{ color: token.colorTextSecondary }}>{item.description}</span>
                      </div>;
                    })}
                  </div>)}
                </div>
                <div className={styles.suggestionsFooter}>
                  {t('page.suggestionsFooterHint', undefined, '↑↓ Navigate · ↵ Select · Esc Close')}
                </div>
              </div>
            )}
            {mentionsOpen && (
              <div
                className={styles.suggestionsFloat}
                style={{ border: `1px solid ${token.colorBorderSecondary}` }}
              >
                <div
                  role="listbox"
                  id="agent-mention-options"
                  aria-label={t('page.mentionsAria', undefined, 'Context mentions')}
                  className={styles.suggestionsList}
                >
                  {mentionItems.map((item, index) => (
                    <div
                      key={`${item.kind}:${item.value}`}
                      id={`agent-mention-${index}`}
                      role="option"
                      aria-selected={index === mentionIndex % mentionItems.length}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectMention(item)}
                      className={styles.suggestionItem}
                      style={{ background: index === mentionIndex % mentionItems.length ? token.colorFillSecondary : undefined }}
                    >
                      <UIIcon
                        name={item.kind === 'folder' ? 'FolderOutlined' : item.kind === 'git' ? 'BranchesOutlined' : 'FileOutlined'}
                        size="xs"
                      />
                      <span className={styles.suggestionName}>@{item.label}</span>
                      {item.description && (
                        <span className={styles.suggestionDesc} style={{ color: token.colorTextSecondary }}>
                          {item.description}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
                <div className={styles.suggestionsFooter}>
                  {t('page.suggestionsFooterHint', undefined, '↑↓ Navigate · ↵ Select · Esc Close')}
                </div>
              </div>
            )}
            {currentSessionId && (
              <ComposerDock
                wave={swarmWave}
                netDiffStats={netDiffDockQuery.data?.diffStats ?? null}
                rosterOpen={swarmRosterOpen}
                onRosterOpenChange={(open) => {
                  setSwarmRosterOpen(open);
                  if (open) { setSuggestionsDismissed(true); }
                }}
                onSelectAgent={(agent) => {
                  setSelectedInspectorRunId(agent.runId);
                  workspaceTabs.openAgentTab(agent);
                }}
                onOpenFullTree={() => {
                  setSelectedInspectorRunId(null);
                  workspaceTabs.openCoreTab('runs');
                }}
                onReviewChanges={() => workspaceTabs.openCoreTab('changes')}
              />
            )}
            <div
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              className={`${styles.composerShell} ${showDock ? styles.composerShellWithDock : ''}`}
              style={{
                borderColor: inputFocused ? 'var(--border-control, var(--border-secondary))' : 'var(--border-hairline-strong, var(--border-primary))',
                boxShadow: inputFocused
                  ? '0 0 0 1px var(--border-control, var(--border-secondary)), 0 6px 20px rgba(0, 0, 0, 0.14)'
                  : '0 2px 10px rgba(0, 0, 0, 0.08)',
              }}
            >
            {runStatus === 'running' && currentRunId && (
              <ToolApprovals
                key={currentRunId}
                requests={turns.flatMap(turn =>
                  turn.status === 'streaming' && turn.metadata.runId === currentRunId ? turn.metadata.toolConfirmations ?? [] : [])}
              />
            )}
            {(attachments.length > 0 || contextRefs.length > 0) && (
              <div aria-label={t('page.draftAttachmentsAria', undefined, 'Draft attachments')} className={styles.attachmentsRow}>
                {contextRefs.map((ref) => {
                  const tooltip = ref.kind === 'element'
                    ? [ref.selector, ref.sourceUrl, ref.bounds].filter(Boolean).join(' · ') || ref.value
                    : ref.value;
                  return (
                  <UITag
                    key={`${ref.kind}:${ref.surfaceInstanceId ?? ''}:${ref.value}`}
                    closable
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
                    onClose={() => {
                      setContextRefs((prev) => prev.filter((item) => !(
                        item.kind === ref.kind
                        && item.value === ref.value
                        && (item.surfaceInstanceId ?? '') === (ref.surfaceInstanceId ?? '')
                      )));
                    }}
                  >
                    @{ref.label ?? (ref.kind === 'git' ? `git:${ref.value}` : ref.value)}
                  </UITag>
                  );
                })}
                {attachments.map(file => (
                  <div key={file.id} className={styles.attachmentItem}>
                    {file.kind === 'image' && file.previewUrl && <img src={file.previewUrl} alt="" className={styles.attachmentThumb} />}
                    {file.kind !== 'image' && (
                      <UIIcon name={file.kind === 'pdf' ? 'FilePdfOutlined' : 'PaperClipOutlined'} size="xs" />
                    )}
                    <UITypographyText>{file.name}</UITypographyText>
                    <UITypographyText type="secondary">{file.uploading ? t('page.uploading', undefined, 'Uploading…') : formatBytes(file.sizeBytes)}</UITypographyText>
                    <UIButton size="small" variant="text" aria-label={t('page.removeFileAria', { name: file.name }, `Remove ${file.name}`)}
                      onClick={() => removeAttachment(file)}>{t('page.remove', undefined, 'Remove')}</UIButton>
                  </div>
                ))}
              </div>
            )}
            <UIInputTextArea
              data-agent-composer="true"
              value={task}
              onPaste={event => {
                if (event.clipboardData.files.length) {
                  event.preventDefault();
                  void addFiles(event.clipboardData.files);
                }
              }}
              onChange={(e) => { setTask(e.target.value); setSuggestionsDismissed(false); setMentionDismissed(false); setSuggestionIndex(0); setMentionIndex(0); }}
              aria-autocomplete="list"
              aria-controls={suggestionsOpen ? 'agent-composer-options' : mentionsOpen ? 'agent-mention-options' : undefined}
              aria-activedescendant={
                suggestionsOpen
                  ? 'agent-suggestion-' + (suggestionIndex % suggestionCount)
                  : mentionsOpen
                    ? 'agent-mention-' + (mentionIndex % mentionItems.length)
                    : undefined
              }
              onKeyDown={handleKeyDown}
              placeholder={runStatus === 'running' ? t('page.placeholderRunning', undefined, 'Message the agent... Enter to queue') : t('page.placeholderIdle', undefined, 'Message the agent...')}
              autoSize={{ minRows: currentSessionId ? 1 : 2, maxRows: 8 }}
              disabled={runStatus === 'stopping'}
              variant="borderless"
              className={styles.composerInput}
            />
            <div className={styles.composerToolbar}>
              <div className={styles.toolbarLeft}>
                <UIPopover
                  trigger="click"
                  placement="topLeft"
                  open={addMenuOpen}
                  onOpenChange={setAddMenuOpen}
                  content={
                    <div
                      role="menu"
                      aria-label={t('page.addToConversationAria', undefined, 'Add to conversation')}
                      className={styles.addMenu}
                    >
                      <UIButton
                        size="small"
                        variant="text"
                        role="menuitem"
                        icon={<UIIcon name="file" size="sm" />}
                        className={styles.addMenuItem}
                        onClick={() => {
                          setAddMenuOpen(false);
                          openFilePicker();
                        }}
                      >
                        {t('page.attachFiles', undefined, 'Attach files')}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="text"
                        role="menuitem"
                        icon={<UIIcon name="CodeOutlined" size="sm" />}
                        className={styles.addMenuItem}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setTask(previous => previous ? previous + ' /' : '/');
                          setSuggestionsDismissed(false);
                          setSuggestionIndex(0);
                          focusComposer();
                        }}
                      >
                        {t('page.insertCommand', undefined, 'Commands (/)')}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="text"
                        role="menuitem"
                        icon={<UIIcon name="ThunderboltOutlined" size="sm" />}
                        className={styles.addMenuItem}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setTask(previous => previous ? previous + ' $' : '$');
                          setSuggestionsDismissed(false);
                          setSuggestionIndex(0);
                          focusComposer();
                        }}
                      >
                        {t('page.insertSkill', undefined, 'Skills ($)')}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="text"
                        role="menuitem"
                        icon={<UIIcon name="FileOutlined" size="sm" />}
                        className={styles.addMenuItem}
                        onClick={() => {
                          setAddMenuOpen(false);
                          setTask(previous => previous ? previous + ' @' : '@');
                          setMentionDismissed(false);
                          setMentionIndex(0);
                          focusComposer();
                        }}
                      >
                        {t('page.insertContext', undefined, 'Add context (@)')}
                      </UIButton>
                    </div>
                  }
                >
                  <UIButton
                    size="small"
                    shape="circle"
                    variant="text"
                    aria-label={t('page.addToConversationAria', undefined, 'Add to conversation')}
                    aria-expanded={addMenuOpen}
                    title={t('page.addToConversationAria', undefined, 'Add to conversation')}
                    disabled={runStatus === 'stopping'}
                    icon={<UIIcon name="PlusOutlined" size="sm" />}
                  />
                </UIPopover>
                {agentMode === 'plan' && <UIButton size="small" variant="text" aria-label={t('page.removePlanModeAria', undefined, 'Remove plan mode')}
                  onClick={() => setAgentMode('execute')} disabled={isRunning}
                  icon={<UIIcon name="CloseOutlined" size="xs" />}>{t('page.planBadge', undefined, 'Plan')}</UIButton>}
                <WorkspaceControls access={toolAccess} onAccess={handleSetToolAccess} disabled={isRunning}
                  accessOpen={accessOpen} onAccessOpenChange={setAccessOpen}
                  allowedPolicies={allowedToolPolicies}
                  readOnlyLocked={sessionReadOnlyLocked}
                  sessionApprovals={effectiveSessionApprovals}
                  sessionApprovalsError={Boolean(currentSessionId && sessionApprovalsQuery.isError)}
                  onRetrySessionApprovals={currentSessionId ? () => {
                    void refetchSessionApprovals().then((res) => {
                      if (!res?.isError) {
                        setClearedApprovalsSessionId((prev) => (prev === currentSessionId ? null : prev));
                      }
                    });
                  } : undefined}
                  onResetSessionApprovals={currentSessionId ? () => void handleResetSessionApprovals() : undefined}
                  resettingSessionApprovals={resetSessionApprovalsMutation.isLoading}
                  onPermissions={() => openSettings('commands')} />
                <ModelControls
                  key={currentSessionId ?? 'new'}
                  sessionId={currentSessionId}
                  value={modelSettings}
                  onChange={setModelSettings}
                  disabled={isRunning}
                  open={modelOpen}
                  onOpenChange={setModelOpen}
                  runner={activeRunnerCaps}
                  externalModel={externalModel}
                  onExternalModel={(m) => {
                    setExternalModel(m);
                    if (!currentSessionId) { void harness.chooseBackendPreferences({ defaultModel: m }); }
                  }}
                  externalEffort={externalEffort}
                  onExternalEffort={(e) => {
                    setExternalEffort(e);
                    if (!currentSessionId) { void harness.chooseBackendPreferences({ defaultEffort: e }); }
                  }}
                  limits={agentLimits.data}
                  limitsRefreshing={agentLimits.isRefreshing}
                  limitsError={agentLimits.refreshError}
                  onRefreshLimits={backendId === 'agy' ? () => void agentLimits.refresh('agy', effectiveExternalModel) : undefined}
                  header={availableRunners.length > 1 ? (
                    <div className={styles.runnerSectionTop} style={{ borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
                      {currentSessionId ? (
                        <div className={styles.runnerLockedRow}>
                          <div className={styles.runnerLockedTop}>
                            <UITypographyText type="secondary" className={styles.composerSettingsLabel}>
                              {t('page.runnerLabel', undefined, 'Runner')}
                            </UITypographyText>
                            <UITypographyText className={styles.runnerLockedValue}>
                              {activeRunnerCaps?.id === 'native' ? 'Native' : (activeRunnerCaps?.label ?? backendId)}
                            </UITypographyText>
                          </div>
                          <UITypographyText type="secondary" className={styles.runnerLockedHint}>
                            {t('page.runnerLockedHint', undefined, 'Switch in a new chat')}
                          </UITypographyText>
                        </div>
                      ) : (
                        <>
                          <UITypographyText type="secondary" className={styles.composerSettingsLabel}>
                            {t('page.runnerLabel', undefined, 'Runner')}
                          </UITypographyText>
                          <UISegmented
                            block
                            size="small"
                            name={t('page.runnerLabel', undefined, 'Runner')}
                            aria-label={t('page.runnerLabel', undefined, 'Runner')}
                            value={backendId}
                            onChange={(v) => {
                              const next = String(v);
                              setBackendId(next);
                              const nextRunner = harness.getRunnerCapabilities(next);
                              const nextModel = nextRunner && nextRunner.id !== 'native' ? nextRunner.defaultModel : undefined;
                              const nextEffort = nextRunner && nextRunner.id !== 'native' ? nextRunner.defaultEffort : undefined;
                              setExternalModel(nextModel);
                              setExternalEffort(nextEffort);
                              void harness.chooseBackendPreferences({
                                defaultBackend: next,
                                ...(nextModel ? { defaultModel: nextModel } : {}),
                                ...(nextEffort ? { defaultEffort: nextEffort } : {}),
                              });
                            }}
                            disabled={isRunning}
                            className={styles.composerSegmented}
                            options={availableRunners.map((runner) => ({
                              value: runner.id,
                              label: runner.id === 'native'
                                ? 'Native'
                                : runner.id === 'codex'
                                  ? 'Codex'
                                  : runner.id === 'agy'
                                    ? 'AGY'
                                    : runner.id === 'claude'
                                      ? 'Claude'
                                      : runner.label,
                            }))}
                          />
                          {backendId !== 'native' && (
                            <UITypographyText type="secondary" className={styles.cliRunnerHint}>
                              {backendId === 'codex' || Boolean(allowedToolPolicies?.includes('ask'))
                                ? t('page.codexAskHint', undefined, 'Codex uses the selected KB Labs tool permissions.')
                                : t('page.cliRunnerHint', undefined, 'Local CLI runner: Plan/Read-only is enforced; Execute requires Full access.')}
                            </UITypographyText>
                          )}
                        </>
                      )}
                    </div>
                  ) : undefined}
                >
                  {backendsQuery.isError && (
                    <UIButton size="small" onClick={() => void backendsQuery.refetch()}>
                      {t('page.retryRunners', undefined, 'Retry loading runners')}
                    </UIButton>
                  )}
                  {(runnerSupportsResponseMode || runnerSupportsAutoEscalation) && (
                    <ComposerSettings responseMode={responseMode} setResponseMode={setResponseMode}
                      enableEscalation={enableEscalation} setEnableEscalation={setEnableEscalation}
                      disabled={isRunning} isExternalRunner={backendId !== 'native'} token={token} />
                  )}
                </ModelControls>
                <ConnectionBadge
                  status={ws.status}
                  sessionId={currentSessionId}
                  onReconnect={() => ws.connect()}
                />
              </div>
              <div className={styles.toolbarRight}>
                {runStatus === 'running' && currentRunId && !!task.trim() && !attachments.length && runnerSupportsCorrection && (
                  <div className={styles.correctionGroup}>
                    <UIButton size="small" variant="primary" aria-label={t('page.sendCorrectionAria', undefined, 'Send correction')} disabled={correctMutation.isLoading || enqueueMutation.isLoading}
                      onClick={() => void handleCorrection()}>{t('page.correct', undefined, 'Correct')}</UIButton>
                    <UIDropdown trigger={['click']} placement="topRight" menu={{
                      items: [{ key: 'queue', label: <span>{t('page.queueMessage', undefined, 'Queue message')} <span aria-hidden="true" className={styles.enterHint}>· Enter</span></span> }],
                      onClick: () => void handleQueue(),
                    }}>
                      <UIButton size="small" variant="text" aria-label={t('page.moreMessageActionsAria', undefined, 'More message actions')}
                        disabled={correctMutation.isLoading || enqueueMutation.isLoading}
                        icon={<UIIcon name="DownOutlined" size="sm" />} />
                    </UIDropdown>
                  </div>
                )}
                <div className={styles.actionGroup}>
                {currentSessionId && <ContextInspector key={currentSessionId} sessionId={currentSessionId}
                  onBranch={handleSessionChange} refreshKey={runStatus} request={contextRequest} compactionDisabled={isRunning}
                  supportsCompaction={runnerSupportsCompaction} runnerLabel={activeRunnerCaps?.label}
                  fallbackWindowTokens={fallbackWindowTokens}
                  onInspect={() => workspaceTabs.openCoreTab('context')} />}
                {isRunning ? (
                  <UITooltip title={t('page.stop', undefined, 'Stop')}>
                    <span>
                      <UIButton size="small" shape="circle" variant="primary" danger
                        onClick={handleStop} loading={stopMutation.isLoading}
                        disabled={runStatus === 'stopping' || !currentRunId} aria-label={t('page.stop', undefined, 'Stop')}
                        icon={<UIIcon name="StopOutlined" size="sm" />} />
                    </span>
                  </UITooltip>
                ) : (
                  <UITooltip title={t('page.sendEnter', undefined, 'Send · Enter')}>
                    <span>
                      <UIButton size="small" shape="circle" variant="primary"
                        onClick={handleSend} disabled={!canSend} loading={startRunMutation.isLoading}
                        aria-label={t('page.send', undefined, 'Send')} icon={<UIIcon name="ArrowUpOutlined" size="sm" />}
                        style={canSend ? { background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText } : undefined} />
                    </span>
                  </UITooltip>
                )}
                </div>
              </div>
            </div>
          </div>
          </div>
          )}
          </UIDropzone>
          {currentSessionId && (() => {
            const usesExternalMcp = Boolean(
              activeRunnerCaps
              && activeRunnerCaps.id !== 'native'
              && activeRunnerCaps.supportsMcpInjection === false,
            );
            const activeStatusText = runStatus === 'interrupted'
              ? t('page.runInterrupted', undefined, 'Run interrupted')
              : runStatus === 'stopping'
                ? t('page.runStopping', undefined, 'Stopping after current work settles')
                : runStatus === 'stopped'
                  ? t('page.runStopped', undefined, 'Run stopped')
                  : correction
                    ? (correction.status === 'applied'
                      ? t('page.correctionApplied', undefined, 'Correction applied')
                      : correction.status === 'routed'
                        ? t('page.correctionRouted', undefined, 'Correction routed')
                        : t('page.correctionRejected', undefined, 'Correction was not applied'))
                    : null;
            const branchLabel = selectedChat?.workspace?.mode === 'worktree'
              ? (selectedChat.workspace.branch || t('workspace.isolatedWorktree', undefined, 'Worktree'))
              : (workspaceContext?.git.branch ?? null);
            const runnerSummary = [
              activeRunnerCaps?.id === 'native' ? 'Native' : (activeRunnerCaps?.label ?? backendId),
              backendId !== 'native' && externalModel ? externalModel : null,
            ].filter(Boolean).join(' · ');
            const contextChipText = workspaceContext
              ? (usesExternalMcp
                ? t('page.contextChipExternalMcp', {
                  instructions: workspaceContext.instructionsCount,
                  skills: workspaceContext.enabledSkillsCount,
                }, `${workspaceContext.instructionsCount} AGENTS.md · ${workspaceContext.enabledSkillsCount} skills · MCP: CLI`)
                : t('page.contextChip', {
                  instructions: workspaceContext.instructionsCount,
                  skills: workspaceContext.enabledSkillsCount,
                  mcp: workspaceContext.mcpServers.filter(s => s.enabled).length,
                }, `${workspaceContext.instructionsCount} AGENTS.md · ${workspaceContext.enabledSkillsCount} skills · ${workspaceContext.mcpServers.filter(s => s.enabled).length} MCP`))
              : null;
            return (
              <ChatStatusBar
                branchLabel={branchLabel}
                isWorktree={selectedChat?.workspace?.mode === 'worktree'}
                runnerSummary={runnerSummary}
                surfaces={sessionSurfaces}
                surfaceAttention={surfaceAttention}
                surfaceLifecycle={surfaceLifecycle}
                contextChipText={contextChipText}
                statusMessage={activeStatusText}
                onOpenChanges={() => workspaceTabs.openCoreTab('changes')}
                onOpenSurface={handleOpenSurface}
                onOpenSettings={() => openSettings(usesExternalMcp ? 'runners' : 'skills')}
              />
            );
          })()}
          {!currentSessionId && <div className={styles.newChatFooter}>
            <div className={styles.newChatControls}>
              <WorkspaceChoice
                workspace={workspace}
                onWorkspace={setWorkspace}
                disabled={isRunning}
                open={workspaceOpen}
                onOpenChange={setWorkspaceOpen}
                branchName={workspaceContext?.git.branch ?? undefined}
              />
            </div>
            {workspaceContext && (() => {
              const usesExternalMcp = Boolean(
                activeRunnerCaps
                && activeRunnerCaps.id !== 'native'
                && activeRunnerCaps.supportsMcpInjection === false,
              );
              return (
                <button
                  type="button"
                  className={styles.contextChipButton}
                  onClick={() => openSettings(usesExternalMcp ? 'runners' : 'skills')}
                  title={t('settings.title', undefined, 'Agent settings')}
                >
                  {usesExternalMcp
                    ? t('page.contextChipExternalMcp', {
                      instructions: workspaceContext.instructionsCount,
                      skills: workspaceContext.enabledSkillsCount,
                    }, `${workspaceContext.instructionsCount} AGENTS.md · ${workspaceContext.enabledSkillsCount} skills · MCP: CLI`)
                    : t('page.contextChip', {
                      instructions: workspaceContext.instructionsCount,
                      skills: workspaceContext.enabledSkillsCount,
                      mcp: workspaceContext.mcpServers.filter(s => s.enabled).length,
                    }, `${workspaceContext.instructionsCount} AGENTS.md · ${workspaceContext.enabledSkillsCount} skills · ${workspaceContext.mcpServers.filter(s => s.enabled).length} MCP`)}
                </button>
              );
            })()}
          </div>}
        </div>
      </div>
      {!currentSessionId && turnsWithThinkingLoader.length === 0 && <section aria-label={t('page.starterPromptsAria', undefined, 'Suggested starting prompts')}
        className={styles.starterSection}>
        <div className={styles.starterGrid}>
          {([
            {
              key: 'review',
              label: t('page.starter.review.label', undefined, 'Review changes'),
              desc: t('page.starter.review.desc', undefined, 'Inspect current branch diff and spot risks'),
              icon: 'BranchesOutlined',
              prompt: t('page.starter.review.prompt', undefined, 'Review the recent changes in this project and identify any risks.'),
            },
            {
              key: 'workflow',
              label: t('page.starter.workflow.label', undefined, 'Build a workflow'),
              desc: t('page.starter.workflow.desc', undefined, 'Design and test an automated project pipeline'),
              icon: 'NodeIndexOutlined',
              prompt: t('page.starter.workflow.prompt', undefined, 'Help me design and draft a KB Labs workflow for this project.'),
            },
            {
              key: 'plugin',
              label: t('page.starter.plugin.label', undefined, 'Create a plugin'),
              desc: t('page.starter.plugin.desc', undefined, 'Scaffold a KB Labs plugin and wire its entrypoints'),
              icon: 'AppstoreOutlined',
              prompt: t('page.starter.plugin.prompt', undefined, 'Help me scaffold a new KB Labs plugin in this project.'),
            },
            {
              key: 'logs',
              label: t('page.starter.logs.label', undefined, 'Investigate logs'),
              desc: t('page.starter.logs.desc', undefined, 'Trace failures across service logs and tests'),
              icon: 'FileSearchOutlined',
              prompt: t('page.starter.logs.prompt', undefined, 'Investigate recent errors in logs and failing tests in this project and suggest a fix.'),
            },
          ] as const).map(item => (
            <button
              key={item.key}
              type="button"
              className={styles.starterCard}
              onClick={() => startWith(item.prompt)}
            >
              <UIIcon name={item.icon} size="sm" color="secondary" className={styles.starterIcon} />
              <span className={styles.starterText}>
                <span className={styles.starterTitle}>{item.label}</span>
                <span className={styles.starterDesc}>{item.desc}</span>
              </span>
            </button>
          ))}
        </div>
      </section>}
      {!currentSessionId && harness.showOnboardingCard && harness.detectedCliHarness && (
        <div className={styles.onboardingOuter}>
          <div className={styles.onboardingInner}>
            <OnboardingCard
              backend={harness.detectedCliHarness}
              verifyState={harness.verifyState}
              isVerifying={harness.isVerifying}
              settingsError={harness.settingsError}
              onVerify={() => {
                const target = harness.detectedCliHarness!;
                void harness.verifyBackend(target.id, { connectOnReady: true }).then((res) => {
                  if (res?.status === 'ready') {
                    setBackendId(target.id);
                    messageApi.success(t('onboarding.connectedToast', { label: target.label }, `${target.label} connected`));
                  }
                });
              }}
              onUseNative={() => { void harness.chooseDefaultBackend('native'); setBackendId('native'); }}
              onLater={harness.dismissLater}
              onDismissPermanently={() => void harness.dismissPermanently()}
            />
          </div>
        </div>
      )}
      </>}
      </main>
      {!settingsView && currentSessionId && workspaceTabs.isOpen && (
        <RightInspector
          key={attentionScopeKey}
          sessionId={currentSessionId}
          activeTab={workspaceTabs.activeCoreTab}
          onSelectTab={(tab) => {
            if (tab !== 'runs') { setSelectedInspectorRunId(null); }
            workspaceTabs.openCoreTab(tab);
          }}
          onClose={() => workspaceTabs.collapsePane()}
          tabs={workspaceTabs.tabs}
          activeTabId={workspaceTabs.activeTabId}
          onSelectTabId={workspaceTabs.selectTab}
          onCloseTabId={workspaceTabs.closeTab}
          onOpenCoreTab={workspaceTabs.openCoreTab}
          onOpenAgentTab={(agent) => {
            setSelectedInspectorRunId(agent.runId);
            workspaceTabs.openCoreTab('runs');
          }}
          onOpenSurfaceTab={workspaceTabs.openSurfaceTab}
          availableAgents={availableAgents}
          availableSurfaces={sessionSurfaces}
          isWorktree={selectedChat?.workspace?.mode === 'worktree' || workspace.mode === 'worktree'}
          supportsCompaction={runnerSupportsCompaction}
          runnerLabel={activeRunnerCaps?.label}
          fallbackWindowTokens={fallbackWindowTokens}
          limits={agentLimits.data}
          limitsRefreshing={agentLimits.isRefreshing}
          onRefreshLimits={backendId === 'agy' ? () => void agentLimits.refresh('agy', effectiveExternalModel) : undefined}
          selectedRunId={selectedInspectorRunId}
          onSelectRunId={setSelectedInspectorRunId}
          planDisabled={isRunning}
          toolAccess={toolAccess}
          modelSettings={modelSettings}
          onPlanRunStarted={(runId) => dispatchRun({ type: 'started', sessionId: currentSessionId, runId })}
          surfaceAttention={surfaceAttention}
          surfaceLifecycle={surfaceLifecycle}
          onSurfaceAttentionChange={handleSurfaceAttentionChange}
          onSurfaceLifecycleChange={handleSurfaceLifecycleChange}
          onPinSurfaceContext={handlePinSurfaceContext}
          onOpenFile={handleOpenFile}
          fileRefreshNonce={fileRefreshNonce}
          onInsertDraft={handleInsertDraft}
        />
      )}
      </div>
      </WorkspaceFileOpenerProvider>
    </div>
  );
}

export default AgentsPage;
