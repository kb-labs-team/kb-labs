import React, { useState, useCallback, useEffect, useLayoutEffect, useRef, useReducer, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  useData, useMutateData, useWebSocket, usePluginI18n,
  UIInput, UIInputTextArea, UIDropzone, UIButton, UIMenu, UIDropdown, UIPopover, UIModal, useUIMessage, useProjectScope,
  UISegmented, UISwitch, UITypographyText, UIIcon, UITooltip, useUITheme,
} from '@kb-labs/sdk/studio';
import type { WebSocketStatus } from '@kb-labs/sdk/studio';
import { initialQueue, updateQueue, updateCorrection, type CorrectionState } from '../control-state';
import { initialRunRecovery, reduceRunRecovery, type StopOutcome } from '../run-recovery';
import { attachmentKind, draftKey, readAttachment, readDraft, writeDraft, type DraftAttachment } from '../chat-workspace';
import { ContextInspector } from '../components/ContextInspector';
import { SLASH_COMMANDS, resolveSlashCommand, parseSlashCommand, type SlashCommandDescriptor } from '../../shared/slash-commands';
import { WorkspaceControls, WorkspaceChoice, AccessProfileChoice, type WorkspaceOptions, type ToolAccess, type ThreadAccessProfileOption } from '../components/WorkspaceControls';
import { ModelControls, type ModelSettings } from '../components/ModelControls';
import { PlanReview } from '../components/PlanReview';
import { ToolApprovals } from '../components/ToolApprovals';
import { RunActivity } from '../components/RunActivity';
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
import type { AgentSessionInfo, Turn, AgentResponseMode, ServerMessage, CorrectionResponse, QueueMutationResult } from '../../contracts/index.js';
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
  token,
}: {
  responseMode: AgentResponseMode;
  setResponseMode: (v: AgentResponseMode) => void;
  enableEscalation: boolean;
  setEnableEscalation: (v: boolean) => void;
  disabled: boolean;
  token: ReturnType<typeof useUITheme>['token'];
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const responseLabel = t('page.responseLabel', undefined, 'Response');
  const autoEscalateLabel = t('page.autoEscalate', undefined, 'Auto escalate');
  return (
    <div className={styles.composerSettings} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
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
        <UITypographyText className={styles.switchLabel}>{autoEscalateLabel}</UITypographyText>
        <UISwitch
          aria-label={autoEscalateLabel}
          checked={enableEscalation}
          onChange={setEnableEscalation}
          disabled={disabled}
          size="small"
        />
      </div>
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
  const { t } = usePluginI18n('@kb-labs/agents');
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
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [contextRequest, setContextRequest] = useState<{ mode: 'context' | 'compact'; instructions?: string; id: number }>();
  const [branchOpen, setBranchOpen] = useState(false);
  const commandData = useData<{ commands: SlashCommandDescriptor[] }>('/v1/plugins/agents/commands');
  const commands = commandData.data?.commands ?? SLASH_COMMANDS;
  const slashMatch = /(?:^|\s)\/([a-zA-Z0-9-]*)$/.exec(task);
  const skillMatch = /(?:^|\s)\$([a-zA-Z0-9_-]*)$/.exec(task);
  const commandChoices = slashMatch ? commands.filter(command =>
    ((command.target ?? command.name) !== 'worktree' || !currentSessionId) &&
    command.name.startsWith((slashMatch[1] ?? '').toLowerCase())) : [];
  const skillChoices = slashMatch || skillMatch ? (projectSkills.data?.skills ?? []).filter(skill =>
    skill.enabled && skill.name.toLowerCase().startsWith((skillMatch?.[1] ?? '').toLowerCase()) &&
    (!slashMatch || skill.name.toLowerCase().startsWith((slashMatch[1] ?? '').toLowerCase()))) : [];
  const suggestionCount = commandChoices.length + skillChoices.length;
  const suggestionsOpen = !!(slashMatch || skillMatch) && !!suggestionCount && !suggestionsDismissed;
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
  useEffect(() => {
    writeDraft(draftKey(projectId, currentSessionId), { text: task, attachments });
  }, [projectId, currentSessionId, task, attachments]);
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
  const [toolAccess, setToolAccess] = useState<ToolAccess>('ask');
  const [accessProfile, setAccessProfile] = useState<ThreadAccessProfileOption>('all');
  const [backendId, setBackendId] = useState<string>('native');
  const backendsQuery = useData<{
    securedMode: boolean;
    backends: Array<{ id: string; label: string; kind: 'native' | 'cli'; implemented: boolean; available: boolean; enabled: boolean }>;
  }>('/v1/plugins/agents/backends', { staleTime: 30000, retry: false });
  const availableRunners = (backendsQuery.data?.backends ?? []).filter(b => b.implemented && b.available && b.enabled);
  const [modelSettings, setModelSettings] = useState<ModelSettings>({ tier: 'auto', effort: 'default' });
  const tier = modelSettings.tier;
  const [enableEscalation, setEnableEscalation] = useState(true);
  const [agentMode, setAgentMode] = useState<'execute' | 'plan'>('execute');
  const [inputFocused, setInputFocused] = useState(false);

  const agentId = 'orchestrator';
  const wsUrl = currentSessionId ? buildAgentWsUrl(currentSessionId) : null;

  const startRunMutation = useMutateData<RunRequest, RunResponse>('/v1/plugins/agents/run', 'POST');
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

  const { data: chatList } = useData<{ sessions: AgentSessionInfo[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { enabled: !!currentSessionId });
  const selectedChat = chatList?.sessions.find(chat => chat.id === currentSessionId);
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
          const { completedTurns, activeTurns, seq, activeRunId, recoveryStatus, runStatus: snapshotRunStatus, pendingMessages, queueRevision } = data.payload;
          const staleSnapshot = seq < latestLiveSeq.current;
          if (!staleSnapshot) {
            latestLiveSeq.current = seq;
            dispatchRun({ type: 'snapshot', sessionId: data.payload.sessionId, activeRunId, recoveryStatus, runStatus: snapshotRunStatus });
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
          if (currentRunId && currentRunId !== runId) { break; }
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
    setCurrentSessionId(sessionId);
    setLoadedSessionId(null);
    selectionVersion.current++;
    latestLiveSeq.current = 0;
    dispatchRun({ type: 'select', sessionId });
    setModelSettings({ tier: 'auto', effort: 'default' });
    setWorkspace({ mode: 'local' });
    setToolAccess('ask');
    setQueue(initialQueue(sessionId));
    setCorrection(undefined);
    setEditingId(null);
    const draft = readDraft(draftKey(projectId, sessionId));
    setTask(draft.text);
    setAttachments(draft.attachments);
    setOptimisticTurns(new Map());
    setReducerState(createInitialState());
    setHasSnapshot(false);
  }, [projectId]);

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
    if (attachments.some(file => attachmentKind(file.mimeType) !== 'text')) {
      messageApi.error(t('page.imageUnavailableSend', undefined, 'Image input is unavailable for this model. Remove the image before sending.'));
      return;
    }
    const userMessage = task.trim() || t('page.reviewAttachedFiles', undefined, 'Review attached files');
    jumpToLatest();
    const originalDraft = { text: task, attachments };
    setTask('');
    setAttachments([]);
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
      metadata: { agentId: 'user', clientId },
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
        ...(!currentSessionId ? { accessProfileId: accessProfile } : {}),
        ...(backendId !== 'native' ? { backendId: backendId as RunRequest['backendId'] } : {}),
        enableEscalation,
        responseMode,
        mode: agentMode,
        clientId,
        attachments: attachments.map(file => ({
          name: file.name, mimeType: 'text/plain',
          dataUrl: file.dataUrl.replace(/^data:text\/markdown;/, 'data:text/plain;'),
        })),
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
      dispatchRun({ type: 'start-failed', sessionId: currentSessionId });
      messageApi.error(t('page.msg.failedStart', { message: error instanceof Error ? error.message : String(error) }, `Failed to start: ${error instanceof Error ? error.message : String(error)}`));
    }
  }, [
    task, agentId, currentSessionId, tier, modelSettings.effort, workspace, toolAccess, enableEscalation,
    responseMode, agentMode, setSearchParams, startRunMutation, messageApi, attachments, jumpToLatest, t,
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
    const accepted: DraftAttachment[] = [];
    for (const file of Array.from(files)) {
      if (attachmentKind(file.type) === 'unsupported' || file.size > 1024 * 1024) {
        messageApi.error(t('page.msg.fileTooLarge', { name: file.name }, `${file.name}: only text or image files up to 1 MB can be attached`));
        continue;
      }
      try { accepted.push(await readAttachment(file)); }
      catch { messageApi.error(t('page.msg.fileReadError', { name: file.name }, `Could not read ${file.name}`)); }
    }
    if (version === selectionVersion.current) {
      setAttachments(prev => [...prev, ...accepted].slice(0, 5));
    }
  };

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
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault(); selectSuggestion(suggestionIndex % suggestionCount); return;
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

  const isLoading = isSwitchingSession || (turnsFetching && turns.length === 0 && !!currentSessionId);
  const canSend = (!!task.trim() || attachments.length > 0) && !startRunMutation.isLoading;

  const slashDescription = (command: SlashCommandDescriptor) =>
    t(`slash.${command.name}.description`, undefined, command.description);
  const slashHint = (command: SlashCommandDescriptor) =>
    command.argumentHint === '[focus]'
      ? t('slash.compact.hint', undefined, '[focus]')
      : command.argumentHint;
  const commandsGroupLabel = t('page.groupCommands', undefined, 'Commands');
  const skillsGroupLabel = t('page.groupSkills', undefined, 'Skills');
  const jumpToLatestLabel = t('page.jumpToLatest', undefined, 'Jump to latest');

  return (
    <div className={styles.pageRoot}>
      {contextHolder}
      <div className={styles.pageRow}>
      <main className={`${styles.mainPane} ${currentSessionId || settingsView ? '' : styles.mainCentered}`}>
      {settingsView ? <AgentProjectSettings onBack={returnToChat}
        section={searchParams.get('section') ?? 'skills'} onSection={section => {
          const next = new URLSearchParams(searchParams);
          next.set('section', section);
          setSearchParams(next, { replace: true });
        }} /> : <>
      {currentSessionId && <header className={styles.chatHeader}>
        <h1 className={styles.chatTitle}>{chatTitle}</h1>
        <div className={styles.chatHeaderActions}>
          <PlanReview key={'plan-' + currentSessionId} sessionId={currentSessionId} disabled={isRunning} access={toolAccess} model={modelSettings} onStarted={runId => dispatchRun({ type: 'started', sessionId: currentSessionId, runId })} />
          <RunActivity key={currentSessionId} sessionId={currentSessionId} />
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
            <UIButton shape="circle" aria-label={jumpToLatestLabel} icon={<UIIcon name="ArrowDownOutlined" />} onClick={jumpToLatest} />
          </UITooltip>
        </div>}
      </div> : <section aria-label={t('page.newConversationAria', undefined, 'New conversation')} className={styles.heroSection}>
        <div className={styles.heroEyebrow}>
          {t('page.eyebrow', undefined, 'Agent workspace')}
        </div>
        <h1 className={styles.heroTitle}>
          {t('page.heroTitle', undefined, 'What are we working on?')}
        </h1>
        <p className={styles.heroSubtitle}>
          {t('page.heroSubtitle', undefined, 'Inspect code, plan changes, or run tasks in the selected project.')}
        </p>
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
      <div role="status" className={styles.statusBar}>
        {runStatus === 'interrupted' && <UITypographyText type="secondary">{t('page.runInterrupted', undefined, 'Run interrupted')}</UITypographyText>}
        {runStatus === 'stopping' && <UITypographyText type="secondary">{t('page.runStopping', undefined, 'Stopping after current work settles')}</UITypographyText>}
        {runStatus === 'stopped' && <UITypographyText type="secondary">{t('page.runStopped', undefined, 'Run stopped')}</UITypographyText>}
        {correction && <UITypographyText type="secondary">
          {correction.status === 'applied' ? t('page.correctionApplied', undefined, 'Correction applied') : correction.status === 'routed' ? t('page.correctionRouted', undefined, 'Correction routed') : t('page.correctionRejected', undefined, 'Correction was not applied')}
        </UITypographyText>}
      </div>
      <McpProposals sessionId={currentSessionId} />
      <UIModal open={helpOpen} title={t('page.composerCommandsTitle', undefined, 'Composer commands')} footer={null} onCancel={() => setHelpOpen(false)}>
        <div className={styles.modalGrid}>
          {commands.filter(command => (command.target ?? command.name) !== 'worktree' || !currentSessionId).map(command =>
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
          <UIDropzone label={t('page.dropzoneLabel', undefined, 'Drop files to attach')} disabled={runStatus === 'stopping'}
            accept="text/plain,text/markdown,image/png,image/jpeg,image/webp" multiple
            onFiles={files => void addFiles(files)}>
          {({ openFilePicker }) => <div
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            className={styles.composerShell}
            style={{
              border: `1px solid ${inputFocused ? 'var(--border-control, var(--border-secondary))' : 'var(--border-hairline-strong, var(--border-primary))'}`,
              boxShadow: inputFocused ? '0 0 0 3px var(--accent-pill-bg, rgba(148,163,184,0.12))' : 'none',
            }}
          >
            {runStatus === 'running' && currentRunId && (
              <ToolApprovals key={currentRunId} requests={turns.flatMap(turn =>
                turn.status === 'streaming' && turn.metadata.runId === currentRunId ? turn.metadata.toolConfirmations ?? [] : [])} />
            )}
            {attachments.length > 0 && (
              <div aria-label={t('page.draftAttachmentsAria', undefined, 'Draft attachments')} className={styles.attachmentsRow}>
                {attachments.map(file => (
                  <div key={file.id} className={styles.attachmentItem}>
                    {attachmentKind(file.mimeType) === 'image' && <img src={file.dataUrl} alt="" className={styles.attachmentThumb} />}
                    <UITypographyText>{file.name}</UITypographyText>
                    <UIButton size="small" variant="text" aria-label={t('page.removeFileAria', { name: file.name }, `Remove ${file.name}`)}
                      onClick={() => setAttachments(prev => prev.filter(item => item.id !== file.id))}>{t('page.remove', undefined, 'Remove')}</UIButton>
                  </div>
                ))}
                {attachments.some(file => attachmentKind(file.mimeType) === 'image') &&
                  <UITypographyText type="secondary">{t('page.imageUnavailable', undefined, 'Image input is unavailable for this model. Remove images before sending.')}</UITypographyText>}
              </div>
            )}
            <UIInputTextArea
              value={task}
              onPaste={event => {
                if (event.clipboardData.files.length) {
                  event.preventDefault();
                  void addFiles(event.clipboardData.files);
                }
              }}
              onChange={(e) => { setTask(e.target.value); setSuggestionsDismissed(false); setSuggestionIndex(0); }}
              aria-autocomplete="list"
              aria-controls={suggestionsOpen ? 'agent-composer-options' : undefined}
              aria-activedescendant={suggestionsOpen ? 'agent-suggestion-' + (suggestionIndex % suggestionCount) : undefined}
              onKeyDown={handleKeyDown}
              placeholder={runStatus === 'running' ? t('page.placeholderRunning', undefined, 'Message the agent... Enter to queue') : t('page.placeholderIdle', undefined, 'Message the agent...')}
              autoSize={{ minRows: 1, maxRows: 8 }}
              disabled={runStatus === 'stopping'}
              variant="borderless"
              className={styles.composerInput}
            />
            {suggestionsOpen && <div role="listbox" id="agent-composer-options" aria-label={t('page.suggestionsAria', undefined, 'Composer suggestions')}
              className={styles.suggestionsBox}
              style={{ border: `1px solid ${token.colorBorderSecondary}` }}>
              {([
                { key: 'commands', label: commandsGroupLabel, items: commandChoices.map(item => ({ name: '/' + item.name, description: slashDescription(item) })) },
                { key: 'skills', label: skillsGroupLabel, items: skillChoices.map(item => ({ name: '$' + item.name, description: item.description })) },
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
                    <span className={styles.suggestionDesc} style={{ color: token.colorTextSecondary }}>{item.description}</span>
                  </div>;
                })}
              </div>)}
            </div>}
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
                <WorkspaceControls access={toolAccess} onAccess={setToolAccess} disabled={isRunning}
                  accessOpen={accessOpen} onAccessOpenChange={setAccessOpen}
                  onPermissions={() => openSettings('commands')} />
                <ModelControls key={currentSessionId ?? 'new'} sessionId={currentSessionId} value={modelSettings}
                  onChange={setModelSettings} disabled={isRunning} open={modelOpen} onOpenChange={setModelOpen}>
                  {availableRunners.length > 1 && (
                    <div className={styles.runnerSection} style={{ borderTop: `1px solid ${token.colorBorderSecondary}` }}>
                      <UITypographyText type="secondary" className={styles.composerSettingsLabel}>
                        {t('page.runnerLabel', undefined, 'Runner')}
                      </UITypographyText>
                      <UISegmented
                        block
                        size="small"
                        name={t('page.runnerLabel', undefined, 'Runner')}
                        aria-label={t('page.runnerLabel', undefined, 'Runner')}
                        value={backendId}
                        onChange={(v) => setBackendId(String(v))}
                        disabled={isRunning || !!currentSessionId}
                        className={styles.composerSegmented}
                        options={availableRunners.map((runner) => ({ value: runner.id, label: runner.label }))}
                      />
                      {backendId !== 'native' && (
                        <UITypographyText type="secondary" className={styles.cliRunnerHint}>
                          {t('page.cliRunnerHint', undefined, 'Local CLI runner: Plan/Read-only is enforced; Execute requires Full access.')}
                        </UITypographyText>
                      )}
                    </div>
                  )}
                  <ComposerSettings responseMode={responseMode} setResponseMode={setResponseMode}
                    enableEscalation={enableEscalation} setEnableEscalation={setEnableEscalation}
                    disabled={isRunning} token={token} />
                </ModelControls>
                <ConnectionBadge
                  status={ws.status}
                  sessionId={currentSessionId}
                  onReconnect={() => ws.connect()}
                />
              </div>
              <div className={styles.toolbarRight}>
                {runStatus === 'running' && currentRunId && !!task.trim() && !attachments.length && (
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
                  onBranch={handleSessionChange} refreshKey={runStatus} request={contextRequest} compactionDisabled={isRunning} />}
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
          </div>}
          </UIDropzone>
          {!currentSessionId && <div className={styles.newChatFooter}>
            <div className={styles.newChatControls}>
              <WorkspaceChoice workspace={workspace} onWorkspace={setWorkspace} disabled={isRunning}
                open={workspaceOpen} onOpenChange={setWorkspaceOpen} />
              <AccessProfileChoice value={accessProfile} onChange={setAccessProfile} disabled={isRunning} />
              <UIButton size="small" variant="text" onClick={() => navigate('/admin/platform/mcp?tab=connect')}
                icon={<UIIcon name="ApiOutlined" size="sm" />}>
                {t('page.connectExternalMcp', undefined, 'Connect external agent')}
              </UIButton>
            </div>
            <span className={styles.composerHint}>{t('page.composerHint', undefined, 'Enter to send · / commands · $ skills')}</span>
          </div>}
        </div>
      </div>
      {!currentSessionId && turnsWithThinkingLoader.length === 0 && <section aria-label={t('page.starterPromptsAria', undefined, 'Suggested starting prompts')}
        className={styles.starterSection}>
        <div className={styles.starterList}>
          {([
            {
              key: 'review',
              label: t('page.starter.review.label', undefined, 'Review recent changes'),
              icon: 'search',
              prompt: t('page.starter.review.prompt', undefined, 'Review the recent changes in this project and identify any risks.'),
            },
            {
              key: 'explain',
              label: t('page.starter.explain.label', undefined, 'Explain the codebase'),
              icon: 'code',
              prompt: t('page.starter.explain.prompt', undefined, 'Explain the structure of this codebase and its main components.'),
            },
            {
              key: 'test',
              label: t('page.starter.test.label', undefined, 'Investigate a failing test'),
              icon: 'flask',
              prompt: t('page.starter.test.prompt', undefined, 'Investigate a failing test in this project and suggest a fix.'),
            },
          ] as const).map(item => <UIButton key={item.key} variant="default" size="small"
            className={styles.starterButton}
            onClick={() => startWith(item.prompt)}>
            <UIIcon name={item.icon} size="xs" color="tertiary" />{item.label}
          </UIButton>)}
        </div>
      </section>}
      </>}
      </main>
      </div>
    </div>
  );
}

export default AgentsPage;
