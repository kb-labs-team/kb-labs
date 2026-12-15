import React, { useState, useCallback, useEffect, useLayoutEffect, useRef, useReducer, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  useData, useMutateData, useWebSocket,
  UIInput, UIInputTextArea, UIDropzone, UIButton, UIMenu, useUIMessage, useProjectScope,
  UISegmented, UISwitch, UITypographyText, UIIcon, UITooltip, useUITheme,
} from '@kb-labs/sdk/studio';
import type { WebSocketStatus } from '@kb-labs/sdk/studio';
import { initialQueue, updateQueue, updateCorrection, type CorrectionState } from '../control-state';
import { initialRunRecovery, reduceRunRecovery, type StopOutcome } from '../run-recovery';
import { attachmentKind, draftKey, readAttachment, readDraft, writeDraft, type DraftAttachment } from '../chat-workspace';
import { ContextInspector } from '../components/ContextInspector';
import { WorkspaceControls, type WorkspaceOptions, type ToolAccess } from '../components/WorkspaceControls';
import { ModelControls, type ModelSettings, type ModelTier } from '../components/ModelControls';
import { PlanReview } from '../components/PlanReview';
import { RunActivity } from '../components/RunActivity';
import { ConversationView } from '../components/ConversationView';
import { AgentProjectSettings, useProjectSkills } from '../components/AgentProjectSettings';
import { McpProposals } from '../components/McpSettings';
import {
  createInitialState, loadProjection, setTurn, advanceSeq, applyDelta, reconcileOptimistic,
  type TurnReducerState,
} from '../turn-reducer';
import type { AgentSessionInfo, Turn, AgentResponseMode, ServerMessage, CorrectionResponse, QueueMutationResult } from '../../contracts/index.js';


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
  if (!sessionId) { return null; }
  if (status === 'connected') { return null; }

  if (status === 'connecting') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <UIIcon name="LoadingOutlined" style={{ fontSize: 12, color: token.colorTextTertiary }} />
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>Connecting...</UITypographyText>
      </span>
    );
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <UIIcon name="DisconnectOutlined" style={{ fontSize: 12, color: token.colorError }} />
      <UIButton
        variant="link"
        size="small"
        style={{ padding: 0, fontSize: 12, height: 'auto' }}
        onClick={onReconnect}
      >
        Reconnect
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
  return (
    <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8,
      borderTop: `1px solid ${token.colorBorderSecondary}`, paddingTop: 8 }}>
      <div>
        <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>Response</UITypographyText>
        <UISegmented
          block
          size="small"
          aria-label="Response"
          value={responseMode}
          onChange={(v) => setResponseMode(v as AgentResponseMode)}
          disabled={disabled}
          style={{ marginTop: 6 }}
          options={[
            { value: 'auto', label: 'Auto' },
            { value: 'brief', label: 'Brief' },
            { value: 'deep', label: 'Deep' },
          ]}
        />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <UITypographyText style={{ fontSize: 13 }}>Auto escalate</UITypographyText>
        <UISwitch
          aria-label="Auto escalate"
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

function AgentsPage() {
  const { token } = useUITheme();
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
  const [skillDismissed, setSkillDismissed] = useState(false);
  const [skillIndex, setSkillIndex] = useState(0);
  const skillMatch = /(?:^|\s)\$([a-zA-Z0-9_-]*)$/.exec(task);
  const skillChoices = skillMatch ? (projectSkills.data?.skills ?? []).filter(skill =>
    skill.enabled && skill.name.toLowerCase().startsWith((skillMatch[1] ?? '').toLowerCase())) : [];
  useEffect(() => {
    if (!skillDismissed) {
      const list = document.getElementById('agent-skill-options');
      const selected = list?.querySelector<HTMLElement>('[data-skill-selected="true"]')?.closest<HTMLElement>('[role="menuitem"]');
      if (list && selected) {
        const bounds = list.getBoundingClientRect();
        const item = selected.getBoundingClientRect();
        if (item.bottom > bounds.bottom) { list.scrollTop += item.bottom - bounds.bottom; }
        else if (item.top < bounds.top) { list.scrollTop -= bounds.top - item.top; }
      }
    }
  }, [skillIndex, skillDismissed, task, skillChoices.length]);
  function insertSkill(name: string) {
    setTask(previous => previous.replace(/\$[a-zA-Z0-9_-]*$/, '$' + name + ' '));
    setSkillDismissed(false); setSkillIndex(0);
    composerRef.current?.querySelector('textarea')?.focus();
  }
  function returnToChat() {
    const next = new URLSearchParams(searchParams);
    next.delete('view'); setSearchParams(next);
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

  const { data: chatList } = useData<{ sessions: AgentSessionInfo[] }>(
    '/v1/plugins/agents/sessions?limit=1000', { enabled: !!currentSessionId });
  const selectedChat = chatList?.sessions.find(chat => chat.id === currentSessionId);
  const chatTitle = selectedChat?.name || selectedChat?.task || 'Conversation';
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
          const { runId, success, stopped, summary, seq, turn } = data.payload;
          if (currentRunId && currentRunId !== runId) { break; }
          latestLiveSeq.current = Math.max(latestLiveSeq.current, seq);
          dispatchRun({ type: 'finished', sessionId: currentSessionId, runId, success, stopped });
          setReducerState((prev) => advanceSeq(turn ? setTurn(prev, turn) : prev, seq));
          console.log('[AgentsPage] Run completed:', summary);
          break;
        }
        case 'error': {
          const { code, message } = data.payload;
          messageApi.error(`Agent error [${code}]: ${message}`);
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
      messageApi.error('Image input is unavailable for this model. Remove the image before sending.');
      return;
    }
    const userMessage = task.trim() || 'Review attached files';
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
        workspace: workspace.mode === 'worktree'
          ? { mode: 'worktree', sourceRef: workspace.sourceRef?.trim() || undefined } : undefined,
        toolPolicy: { mode: toolAccess },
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
      messageApi.error(`Failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [
    task, agentId, currentSessionId, tier, modelSettings.effort, workspace, toolAccess, enableEscalation,
    responseMode, agentMode, setSearchParams, startRunMutation, messageApi, attachments, jumpToLatest,
  ]);

  const handleStop = useCallback(async () => {
    if (!currentRunId || !currentSessionId) { return; }
    const version = selectionVersion.current;
    try {
      const result = await stopMutation.mutateAsync({ reason: 'Stopped by user' });
      if (version !== selectionVersion.current) { return; }
      if (result.runId !== currentRunId) {
        messageApi.error('Stop response did not match the selected run');
        return;
      }
      if (!result.stopped && result.finalStatus === 'stopping') {
        messageApi.error('Stop was not confirmed');
        return;
      }
      dispatchRun({ type: 'stop-result', sessionId: currentSessionId, runId: currentRunId, outcome: result.finalStatus });
      if (result.finalStatus === 'not_found') { messageApi.error('Run was not found'); }
      else if (result.finalStatus !== 'stopping') { messageApi.info('Run already finished'); }
    } catch (error) {
      if (version !== selectionVersion.current) { return; }
      messageApi.error(`Failed to stop: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [currentRunId, currentSessionId, stopMutation, messageApi]);

  const applyQueueResult = (sessionId: string, result: QueueMutationResult) => {
    setQueue(prev => updateQueue(prev, { sessionId, ...result }));
    if (result.outcome === 'dispatching') { messageApi.info('Message has already started'); }
    if (result.outcome === 'not_found') { messageApi.error('Pending message was not found'); }
    if (result.outcome === 'unavailable') { messageApi.error('Queue is unavailable'); }
  };

  const addFiles = async (files: FileList | File[]) => {
    const version = selectionVersion.current;
    const accepted: DraftAttachment[] = [];
    for (const file of Array.from(files)) {
      if (attachmentKind(file.type) === 'unsupported' || file.size > 1024 * 1024) {
        messageApi.error(`${file.name}: only text or image files up to 1 MB can be attached`);
        continue;
      }
      try { accepted.push(await readAttachment(file)); }
      catch { messageApi.error(`Could not read ${file.name}`); }
    }
    if (version === selectionVersion.current) {
      setAttachments(prev => [...prev, ...accepted].slice(0, 5));
    }
  };

  const handleCorrection = async () => {
    if (attachments.length) { messageApi.error('Remove attachments before sending a correction'); return; }
    if (!currentRunId || !currentSessionId || !task.trim()) { return; }
    const version = selectionVersion.current;
    const message = task.trim();
    try {
      const result = await correctMutation.mutateAsync({ message });
      if (version !== selectionVersion.current) { return; }
      if (!result.correctionId || (!result.applied && !result.routedTo.length)) {
        messageApi.error(result.reason || 'Correction could not be applied');
        return;
      }
      setCorrection(prev => updateCorrection(prev, { correctionId: result.correctionId, status: result.applied ? 'applied' : 'routed' }));
      setTask(prev => prev.trim() === message ? '' : prev);
    } catch (error) {
      if (version === selectionVersion.current) { messageApi.error(`Failed to correct: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };

  const handleQueue = async () => {
    if (attachments.length) { messageApi.error('Remove attachments before queuing a message'); return; }
    if (!currentSessionId || !task.trim()) { return; }
    const version = selectionVersion.current;
    const text = task.trim();
    try {
      const result = await enqueueMutation.mutateAsync({ id: crypto.randomUUID(), text });
      if (version !== selectionVersion.current) { return; }
      applyQueueResult(currentSessionId, result);
      if (result.outcome === 'queued') { setTask(prev => prev.trim() === text ? '' : prev); }
    } catch (error) {
      if (version === selectionVersion.current) { messageApi.error(`Failed to queue: ${error instanceof Error ? error.message : String(error)}`); }
    }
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
      if (version === selectionVersion.current) { messageApi.error(`Failed to change pending message: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (skillMatch && skillChoices.length && !skillDismissed) {
      if (e.key === 'Escape') { e.preventDefault(); setSkillDismissed(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); setSkillIndex(index => (index + (e.key === 'ArrowDown' ? 1 : -1) + skillChoices.length) % skillChoices.length); return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault(); const choice = skillChoices[skillIndex % skillChoices.length]; if (choice) { insertSkill(choice.name); } return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !startRunMutation.isLoading) {
      e.preventDefault();
      if (runStatus === 'running') { void handleQueue(); }
      else if (runStatus !== 'stopping') { void handleStart(); }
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

  const turnsWithThinkingLoader = useMemo<Turn[]>(() => {
    if (!isRunning) { return turns; }

    const hasActiveAssistant = turns.some((t) => t.type === 'assistant' && t.status === 'streaming');
    if (hasActiveAssistant) { return turns; }

    const lastUserTurn = [...turns].reverse().find((t) => t.type === 'user');
    if (!lastUserTurn) { return turns; }

    const hasCompletedAssistantAfterUser = turns.some(
      (t) => t.type === 'assistant' && t.status === 'completed' && t.sequence > lastUserTurn.sequence,
    );
    if (hasCompletedAssistantAfterUser) { return turns; }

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

  return (
    <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', background: token.colorBgLayout }}>
      {contextHolder}
      <div style={{ display: 'flex', flex: 1, minHeight: 0, overflow: currentSessionId || settingsView ? 'hidden' : 'auto' }}>
      <main style={{ display: 'flex', flexDirection: 'column', flex: '1 1 420px', minWidth: 'min(420px, 100%)',
        minHeight: currentSessionId || settingsView ? 0 : 'min-content', overflowY: settingsView ? 'auto' : undefined, justifyContent: currentSessionId || settingsView ? undefined : 'safe center' }}>
      {settingsView ? <AgentProjectSettings onBack={returnToChat} /> : <>
      {currentSessionId && <header style={{ width: '100%', maxWidth: 860, margin: '0 auto', padding: '16px 20px 10px',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexShrink: 0, boxSizing: 'border-box',
        borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
        <h1 style={{ margin: 0, minWidth: 0, flex: '1 1 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          color: token.colorText, fontSize: 16, lineHeight: '24px', fontWeight: 600 }}>{chatTitle}</h1>
        <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, gap: 4 }}>
          <PlanReview key={'plan-' + currentSessionId} sessionId={currentSessionId} disabled={isRunning} workspace={workspace} access={toolAccess} model={modelSettings} onStarted={runId => dispatchRun({ type: 'started', sessionId: currentSessionId, runId })} />
          <RunActivity key={currentSessionId} sessionId={currentSessionId} />
        </div>
      </header>}
      {currentSessionId || turnsWithThinkingLoader.length > 0 ? <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <div ref={scrollContainerRef} onScroll={handleTranscriptScroll} style={{ height: '100%', overflow: 'auto' }}>
        <div ref={transcriptContentRef} style={{ maxWidth: 860, margin: '0 auto', width: '100%' }}>
          <ConversationView turns={turnsWithThinkingLoader} isLoading={!!currentSessionId && isLoading} isError={!!currentSessionId && turnsError}
            onRetry={() => void refetchTurns()} sessionId={currentSessionId} onBranch={handleSessionChange} />
        </div>
        </div>
        {showJumpToLatest && <div style={{ position: 'absolute', bottom: 12, right: 20 }}>
          <UITooltip title="Jump to latest">
            <UIButton shape="circle" aria-label="Jump to latest" icon={<UIIcon name="ArrowDownOutlined" />} onClick={jumpToLatest} />
          </UITooltip>
        </div>}
      </div> : <section aria-label="New conversation" style={{ width: '100%', maxWidth: 760,
        margin: '0 auto', padding: '24px 20px 16px', boxSizing: 'border-box', flexShrink: 0 }}>
        <h1 style={{ margin: 0, color: token.colorText, fontSize: 30, lineHeight: '38px', fontWeight: 600,
          fontFamily: 'var(--font-heading)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <UIIcon name="RobotOutlined" style={{ fontSize: 24, color: token.colorTextSecondary }} />
          What are we working on?
        </h1>
      </section>}

      {queue.pendingMessages.length > 0 && (
        <section aria-label="Pending messages" style={{ maxWidth: 860, margin: '0 auto', width: '100%', padding: '8px 20px' }}>
          <UITypographyText type="secondary">Pending messages</UITypographyText>
          {queue.pendingMessages.map(item => (
            <div key={item.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0' }}>
              {editingId === item.id ? (
                <>
                  <UIInput aria-label="Edit pending message" value={editingText} onChange={setEditingText} />
                  <UIButton size="small" aria-label="Save pending message" disabled={!editingText.trim() || editQueueMutation.isLoading}
                    onClick={() => void handleEditQueue(item.id, false)}>Save</UIButton>
                  <UIButton size="small" onClick={() => setEditingId(null)}>Cancel</UIButton>
                </>
              ) : (
                <>
                  <UITypographyText style={{ flex: 1 }}>{item.text}</UITypographyText>
                  <UIButton size="small" aria-label="Edit pending message" onClick={() => { setEditingId(item.id); setEditingText(item.text); }}>Edit</UIButton>
                  <UIButton size="small" aria-label="Delete pending message" disabled={deleteQueueMutation.isLoading}
                    onClick={() => void handleEditQueue(item.id, true)}>Delete</UIButton>
                </>
              )}
            </div>
          ))}
        </section>
      )}
      <div role="status" style={{ maxWidth: 860, margin: '0 auto', width: '100%', padding: '0 20px' }}>
        {runStatus === 'interrupted' && <UITypographyText type="secondary">Run interrupted</UITypographyText>}
        {runStatus === 'stopping' && <UITypographyText type="secondary">Stopping after current work settles</UITypographyText>}
        {runStatus === 'stopped' && <UITypographyText type="secondary">Run stopped</UITypographyText>}
        {correction && <UITypographyText type="secondary">
          {correction.status === 'applied' ? 'Correction applied' : correction.status === 'routed' ? 'Correction routed' : 'Correction was not applied'}
        </UITypographyText>}
      </div>
      <McpProposals sessionId={currentSessionId} />
      {/* Composer */}
      <div ref={composerRef} style={{ flexShrink: 0,
        padding: currentSessionId ? `0 20px ${compactViewport ? 52 : 18}px` : '0 20px' }}>
        <div style={{ maxWidth: currentSessionId ? 860 : 760, margin: '0 auto', width: '100%' }}>
          <UIDropzone label="Drop files to attach" disabled={runStatus === 'stopping'}
            accept="text/plain,text/markdown,image/png,image/jpeg,image/webp" multiple
            onFiles={files => void addFiles(files)}>
          {({ openFilePicker }) => <div
            onFocus={() => setInputFocused(true)}
            onBlur={() => setInputFocused(false)}
            style={{
              border: `1px solid ${inputFocused ? token.colorTextSecondary : token.colorBorderSecondary}`,
              borderRadius: 12,
              background: token.colorBgContainer,
              boxShadow: inputFocused
                ? `0 0 0 2px ${token.colorFillSecondary}`
                : currentSessionId ? token.boxShadowTertiary : token.boxShadowSecondary,
              transition: 'border-color 0.15s, box-shadow 0.15s',
              overflow: 'hidden',
            }}
          >
            {attachments.length > 0 && (
              <div aria-label="Draft attachments" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: 10 }}>
                {attachments.map(file => (
                  <div key={file.id} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {attachmentKind(file.mimeType) === 'image' && <img src={file.dataUrl} alt="" style={{ width: 40, height: 32, objectFit: 'cover' }} />}
                    <UITypographyText>{file.name}</UITypographyText>
                    <UIButton size="small" variant="text" aria-label={`Remove ${file.name}`}
                      onClick={() => setAttachments(prev => prev.filter(item => item.id !== file.id))}>Remove</UIButton>
                  </div>
                ))}
                {attachments.some(file => attachmentKind(file.mimeType) === 'image') &&
                  <UITypographyText type="secondary">Image input is unavailable for this model. Remove images before sending.</UITypographyText>}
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
              onChange={(e) => { setTask(e.target.value); setSkillDismissed(false); setSkillIndex(0); }}
              aria-autocomplete="list"
              aria-controls={skillMatch && skillChoices.length && !skillDismissed ? 'agent-skill-options' : undefined}
              onKeyDown={handleKeyDown}
              placeholder="Message the agent..."
              autoSize={{ minRows: 1, maxRows: 8 }}
              disabled={runStatus === 'stopping'}
              variant="borderless"
              style={{ resize: 'none', padding: '14px 16px 6px', border: 'none', boxShadow: 'none', outline: 'none', fontSize: 14 }}
            />
            {skillMatch && skillChoices.length > 0 && !skillDismissed && <div role="listbox" id="agent-skill-options" aria-label="Project skills" style={{ display: 'block', minWidth: 0, width: '100%', maxWidth: '100%', boxSizing: 'border-box', padding: '4px 10px', maxHeight: 180, overflowY: 'auto', overflowX: 'hidden' }}>
              <div onMouseDown={event => event.preventDefault()} style={{ minWidth: 0, width: '100%', maxWidth: '100%' }}>
                <UIMenu style={{ minWidth: 0, width: '100%', maxWidth: '100%' }} mode="vertical" selectedKeys={[skillChoices[skillIndex % skillChoices.length]?.name ?? '']}
                  items={skillChoices.map((skill, index) => ({
                    key: skill.name,
                    title: `$${skill.name} · ${skill.description}`,
                    label: <span data-skill-selected={index === skillIndex % skillChoices.length}
                      style={{ display: 'block', minWidth: 0, width: '100%', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      <UITypographyText strong>{'$' + skill.name}</UITypographyText> · {skill.description}
                    </span>,
                  }))}
                  onClick={({ key }) => insertSkill(key)} />
              </div>
            </div>}
            <div style={{ display: 'flex', alignItems: 'flex-end', flexWrap: 'wrap', gap: 8, padding: '6px 10px 10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, flex: '1 1 0', minWidth: 0 }}>
                <UITooltip title="Attach files">
                  <span>
                    <UIButton size="small" variant="text" aria-label="Attach files" disabled={runStatus === 'stopping'}
                      onClick={openFilePicker}
                      icon={<UIIcon icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M21 11.5l-8.8 8.8a5.5 5.5 0 0 1-7.8-7.8l9.5-9.5a3.7 3.7 0 0 1 5.2 5.2l-9.5 9.5a1.8 1.8 0 0 1-2.6-2.6l8.8-8.8" />
                      </svg>} size="sm" />} />
                  </span>
                </UITooltip>
                <UISegmented
                  size="small"
                  value={agentMode}
                  onChange={(v) => setAgentMode(v as 'execute' | 'plan')}
                  disabled={isRunning}
                  options={[
                    { value: 'execute', label: 'Execute' },
                    { value: 'plan', label: 'Plan' },
                  ]}
                />
                <WorkspaceControls workspace={workspace} onWorkspace={setWorkspace} access={toolAccess} onAccess={setToolAccess} disabled={isRunning} />
                <ModelControls key={currentSessionId ?? 'new'} sessionId={currentSessionId} value={modelSettings}
                  onChange={setModelSettings} disabled={isRunning}>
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
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginInlineStart: 'auto', justifyContent: 'flex-end' }}>
                {runStatus === 'running' && currentRunId && (
                  <>
                    <UIButton size="small" aria-label="Send correction" disabled={!canSend || correctMutation.isLoading}
                      onClick={() => void handleCorrection()}>Correct</UIButton>
                    <UIButton size="small" aria-label="Queue message" disabled={!canSend || enqueueMutation.isLoading}
                      onClick={() => void handleQueue()}>Queue</UIButton>
                  </>
                )}
                <div style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'nowrap', flexShrink: 0, gap: 4 }}>
                {currentSessionId && <ContextInspector key={currentSessionId} sessionId={currentSessionId}
                  onBranch={handleSessionChange} refreshKey={runStatus} />}
                {isRunning ? (
                  <UITooltip title="Stop">
                    <span>
                      <UIButton size="small" shape="circle" variant="primary" danger
                        onClick={handleStop} loading={stopMutation.isLoading}
                        disabled={runStatus === 'stopping' || !currentRunId} aria-label="Stop"
                        icon={<UIIcon name="StopOutlined" size="sm" />} />
                    </span>
                  </UITooltip>
                ) : (
                  <UITooltip title="Send · Enter">
                    <span>
                      <UIButton size="small" shape="circle" variant="primary"
                        onClick={handleStart} disabled={!canSend} loading={startRunMutation.isLoading}
                        aria-label="Send" icon={<UIIcon name="ArrowUpOutlined" size="sm" />}
                        style={canSend ? { background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText } : undefined} />
                    </span>
                  </UITooltip>
                )}
                </div>
              </div>
            </div>
          </div>}
          </UIDropzone>
        </div>
      </div>
      {!currentSessionId && turnsWithThinkingLoader.length === 0 && <section aria-label="Suggested starting prompts"
        style={{ width: '100%', maxWidth: 760, margin: '0 auto', padding: '14px 20px 24px', boxSizing: 'border-box' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {([
            { label: 'Review recent changes', icon: 'SearchOutlined', prompt: 'Review the recent changes in this project and identify any risks.' },
            { label: 'Explain the codebase', icon: 'CodeOutlined', prompt: 'Explain the structure of this codebase and its main components.' },
            { label: 'Investigate a failing test', icon: 'ExperimentOutlined', prompt: 'Investigate a failing test in this project and suggest a fix.' },
          ] as const).map(item => <UIButton key={item.label} variant="text" size="small"
            style={{ color: token.colorTextSecondary, height: 'auto', padding: '6px 8px', display: 'inline-flex', gap: 6 }}
            onClick={() => startWith(item.prompt)}>
            <UIIcon name={item.icon} style={{ fontSize: 15 }} />{item.label}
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
