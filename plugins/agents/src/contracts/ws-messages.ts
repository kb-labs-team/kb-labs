/**
 * WebSocket message types for agent event streaming
 */

import type { Turn, TurnDelta } from './turn.js';
import type { AgentResponseMode, AgentSmartTieringConfig } from './types.js';

// ═══════════════════════════════════════════════════════════════════════════
// Server → Client Messages
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Connection ready message (server → client)
 * Sent when WS connection is established and ready
 */
export interface ConnectionReadyMessage {
  type: 'connection:ready';
  payload: {
    runId: string;
    connectedAt: string;
  };
  timestamp: number;
}

/**
 * Run completed message (server → client)
 * Sent when the agent run finishes
 */
export interface RunCompletedMessage {
  type: 'run:completed';
  payload: {
    runId: string;
    success: boolean;
    stopped?: boolean;
    summary: string;
    durationMs: number;
    stopReasonCode?: string;
    errorEnvelope?: import('@kb-labs/sdk').ErrorEnvelope;
    resumable?: boolean;
    tracePersisted?: boolean;
    /** Session-wide cursor value for this event, for gap detection. */
    seq: number;
    /**
     * Final state of the assistant turn this run produced, if any. Carried
     * here so the client has a guaranteed-fresh terminal state without
     * depending on the ordering of a separate delta message arriving first.
     */
    turn?: Turn;
  };
  timestamp: number;
}

/**
 * Error message (server → client)
 */
export interface ErrorMessage {
  type: 'error';
  payload: {
    code: string;
    message: string;
    details?: unknown;
  };
  timestamp: number;
}

/**
 * Correction acknowledged message (server → client)
 */
export interface CorrectionAckMessage {
  type: 'correction:ack';
  payload: {
    correctionId: string;
    runId: string;
    sessionId: string;
    applied: boolean;
    routedTo: string[]; // Agent IDs that received the correction
    reason: string;
  };
  timestamp: number;
}

// ═══════════════════════════════════════════════════════════════════════════
// Turn Delta / Snapshot Messages
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Turn delta message (server → client)
 * Sent for every incremental change to a turn's projection. This is the
 * SOLE live-update channel — the client applies deltas as ordered patches
 * against its local turn map, gated by `delta.seq`. Replaces the previous
 * full-Turn-per-event `turn:snapshot` message.
 */
export interface TurnDeltaMessage {
  type: 'turn:delta';
  payload: {
    sessionId: string;
    delta: TurnDelta;
  };
  timestamp: number;
}

/**
 * Conversation snapshot message (server → client)
 * Sent on initial WebSocket connection (or reconnect without a resume
 * cursor) to provide the full current projection as a cold-start baseline.
 */
export interface ConversationSnapshotMessage {
  type: 'conversation:snapshot';
  payload: {
    sessionId: string;
    /** Recent completed turns */
    completedTurns: Turn[];
    /** Currently streaming turns */
    activeTurns: Turn[];
    /** Live run owned by this session, when it can be stopped. */
    activeRunId?: string;
    runStatus?: 'running' | 'stopping';
    recoveryStatus?: 'interrupted';
    /** Persisted owner for matching late completions only. Does not grant control. */
    interruptedRunId?: string;
    pendingMessages: PendingMessage[];
    queueRevision: number;
    /** Total turns in session */
    totalTurns: number;
    /** Session-wide cursor value this snapshot was taken at. */
    seq: number;
    /** Snapshot timestamp */
    timestamp: string;
  };
  timestamp: number;
}

export interface PendingMessage {
  id: string;
  text: string;
  /** Present only for a delivery created by the project thread tool. */
  threadDelivery?: {
    senderId: string;
    lineage: string[];
    policy: 'ask' | 'auto' | 'full';
    senderProfileId?: import('../core/tools/access-profile.js').ThreadAccessProfileId;
  };
}

export interface QueueMutationResult {
  outcome: 'queued' | 'updated' | 'deleted' | 'dispatching' | 'not_found' | 'unavailable';
  pendingMessages: PendingMessage[];
  queueRevision: number;
}

export interface SessionQueueMessage {
  type: 'session:queue';
  payload: { sessionId: string; pendingMessages: PendingMessage[]; queueRevision: number };
  timestamp: number;
}

export interface SessionRunMessage {
  type: 'session:run';
  payload: { sessionId: string; runId: string; runStatus: 'running'; userTurn: Turn };
  timestamp: number;
}

/**
 * Union of all server → client messages
 */
export type ServerMessage =
  | SessionQueueMessage
  | SessionRunMessage
  | ConnectionReadyMessage
  | RunCompletedMessage
  | ErrorMessage
  | CorrectionAckMessage
  | TurnDeltaMessage
  | ConversationSnapshotMessage;

// ═══════════════════════════════════════════════════════════════════════════
// Client → Server Messages
// ═══════════════════════════════════════════════════════════════════════════

/**
 * User correction message (client → server)
 * User sends a correction/feedback to the orchestrator
 */
export interface UserCorrectionMessage {
  type: 'user:correction';
  payload: {
    /** The correction message from user */
    message: string;
    /** Optional: target specific agent (otherwise orchestrator decides) */
    targetAgentId?: string;
    /** Optional: reference to specific event being corrected */
    refEventId?: string;
  };
  timestamp: number;
}

/**
 * Stop request message (client → server)
 */
export interface StopRequestMessage {
  type: 'user:stop';
  payload: {
    reason?: string;
  };
  timestamp: number;
}

/**
 * Ping message (client → server) for keepalive
 */
export interface PingMessage {
  type: 'ping';
  payload: Record<string, never>;
  timestamp: number;
}

/**
 * Union of all client → server messages
 */
export type ClientMessage =
  | UserCorrectionMessage
  | StopRequestMessage
  | PingMessage;

// ═══════════════════════════════════════════════════════════════════════════
// REST API Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Request body for POST /run
 */
export interface RunRequest {
  mode?: 'execute' | 'plan';
  /** Task description */
  task: string;
  /** Agent ID to use (optional, defaults to orchestrator) */
  agentId?: string;
  /** Session ID to continue (optional, creates new session if not provided) */
  sessionId?: string;
  /** Working directory (optional) */
  workingDir?: string;
  /** Materialize an isolated checkout for this run. */
  workspace?: { mode: 'worktree'; sourceRef?: string };
  toolPolicy?: { mode: 'ask' | 'auto' | 'full' };
  /** Thread-bound access profile ceiling (`all` default; immutable to agent once created). */
  accessProfileId?: import('../core/tools/access-profile.js').ThreadAccessProfileId;
  /** Execution backend ID (`native` default; CLI vendors are local-mode only). */
  backendId?: import('../backends/types.js').AgentBackendId;
  /** Optional explicit model ID for external CLI backends (e.g. `gpt-6.3-astra`). */
  model?: string;
  /** Optional explicit reasoning effort for external CLI backends (e.g. `medium`, `high`). */
  backendEffort?: string;
  /** Verbose output */
  verbose?: boolean;
  /** LLM tier (small/medium/large) */
  tier?: 'auto' | 'small' | 'medium' | 'large';
  maxTier?: 'small' | 'medium' | 'large';
  effort?: import('./types.js').ModelSettings['effort'];
  /** Auto escalate to higher tier when agent is stuck */
  enableEscalation?: boolean;
  /** Adaptive elevation of helper LLM nodes (small -> medium on risk signals) */
  smartTiering?: AgentSmartTieringConfig;
  /** Answer style depth (auto/brief/deep) */
  responseMode?: AgentResponseMode;
  /**
   * Client-generated id for the optimistic user message this run represents.
   * Echoed back on `RunResponse.userTurn.metadata.clientId` so the frontend
   * can reconcile its optimistic turn by id instead of text-matching.
   */
  clientId?: string;
  /** Out-of-band attachment IDs uploaded via POST /attachments (`S-509.1`). */
  attachmentIds?: string[];
  /** Structured `@`-mention context references resolved on the server (`S-509.2`). */
  contextRefs?: import('./turn.js').AgentContextRef[];
  attachments?: Array<{ name: string; mimeType: string; dataUrl: string }>;
}

export interface UploadAttachmentRequest {
  name: string;
  mimeType: string;
  contentBase64: string;
  sessionId?: string;
}

export interface UploadAttachmentResponse {
  attachment: import('./turn.js').TurnAttachmentRef;
}

export interface GetAttachmentResponse {
  attachment: import('./turn.js').TurnAttachmentRef & {
    contentBase64: string;
    sessionId?: string;
  };
}

export interface WorkspaceMentionItem {
  kind: 'file' | 'folder' | 'git';
  value: string;
  label: string;
  description?: string;
}

export interface WorkspaceMentionsResponse {
  items: WorkspaceMentionItem[];
  truncated: boolean;
}

export interface EditRerunTurnRequest {
  task: string;
  attachmentIds?: string[];
  contextRefs?: import('./turn.js').AgentContextRef[];
  toolPolicy?: { mode: 'ask' | 'auto' | 'full' };
  tier?: 'auto' | 'small' | 'medium' | 'large';
  effort?: import('./types.js').ModelSettings['effort'];
  backendId?: import('../backends/types.js').AgentBackendId;
  model?: string;
  backendEffort?: string;
  responseMode?: AgentResponseMode;
  enableEscalation?: boolean;
  clientId?: string;
}

export interface EditRerunTurnResponse {
  sessionId: string;
  runId: string;
  truncatedTurns: number;
  eventsPath: string;
  userTurn: Turn;
}

export interface ApproveAndExecutePlanRequest {
  revision: string;
  comment?: string;
  toolPolicy?: { mode: 'ask' | 'auto' | 'full' };
  tier?: 'auto' | 'small' | 'medium' | 'large';
  effort?: import('./types.js').ModelSettings['effort'];
  workspace?: { mode: 'worktree'; sourceRef?: string };
  responseMode?: AgentResponseMode;
  verbose?: boolean;
  enableEscalation?: boolean;
}

export interface ApproveAndExecutePlanResponse {
  sessionId: string;
  planId: string;
  runId: string;
  eventsPath: string;
  revision: string;
  approvedAt: string;
}

export interface PlanFeedbackRequest {
  revision: string;
  feedback: string;
  toolPolicy?: { mode: 'ask' | 'auto' | 'full' };
  tier?: 'auto' | 'small' | 'medium' | 'large';
  effort?: import('./types.js').ModelSettings['effort'];
  responseMode?: AgentResponseMode;
  enableEscalation?: boolean;
}

export interface PlanFeedbackResponse {
  sessionId: string;
  planId: string;
  runId: string;
  eventsPath: string;
  revision: string;
}

export interface SessionSearchMatch {
  sessionId: string;
  name?: string;
  task: string;
  archived: boolean;
  pinned: boolean;
  lastActivityAt: string;
  matchField: 'title' | 'task' | 'message';
  matchSnippet: string;
  turnId?: string;
  score: number;
}

export interface SearchSessionsResponse {
  query: string;
  matches: SessionSearchMatch[];
  total: number;
  truncated: boolean;
}

/**
 * Response for POST /run
 */
export interface RunResponse {
  /** Unique run ID */
  runId: string;
  /** Session ID (existing or newly created) */
  sessionId: string;
  /**
   * Relative WebSocket path for event streaming (e.g. "/v1/ws/plugins/agents/session/:id").
   * Clients construct the full WS URL from their own base URL + this path.
   */
  eventsPath: string;
  /** Run status */
  status: 'started' | 'queued';
  /** Timestamp */
  startedAt: string;
  /**
   * The persisted user turn this run created, returned synchronously so the
   * frontend can reconcile its optimistic message immediately by id/clientId
   * without waiting on a WS round-trip.
   */
  userTurn: Turn;
}

/**
 * Request body for POST /run/:runId/correct
 */
export interface CorrectionRequest {
  /** The correction message */
  message: string;
  /** Optional: target specific agent */
  targetAgentId?: string;
}

/**
 * Response for POST /run/:runId/correct
 */
export interface CorrectionResponse {
  /** Unique correction ID */
  correctionId: string;
  /** Agents that received the correction */
  routedTo: string[];
  /** Routing reason from LLM */
  reason: string;
  /** Whether correction was applied */
  applied: boolean;
}

/**
 * Request body for POST /run/:runId/stop
 */
export interface StopRequest {
  /** Reason for stopping (optional) */
  reason?: string;
}

/**
 * Response for POST /run/:runId/stop
 */
export interface StopResponse {
  /** Whether stop was successful */
  stopped: boolean;
  /** Run ID */
  runId: string;
  /** Final status */
  finalStatus: 'stopping' | 'already_completed' | 'not_found';
}

/**
 * Response for GET /run/:runId
 */
export interface RunStatusResponse {
  /** Run ID */
  runId: string;
  /** Current status */
  status: 'pending' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped';
  /** Task description */
  task: string;
  /** Start time */
  startedAt: string;
  /** End time (if completed) */
  completedAt?: string;
  /** Duration in ms (if completed) */
  durationMs?: number;
  /** Result summary (if completed) */
  summary?: string;
  /** Error message (if failed) */
  error?: string;
  /** Active agents (if running) */
  activeAgents?: Array<{
    id: string;
    task: string;
    status: 'running' | 'waiting';
  }>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Agent List Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Agent specification (for listing available agents)
 */
export interface AgentSpecification {
  /** Unique agent identifier */
  id: string;
  /** Human-readable name */
  name: string;
  /** Description of agent capabilities */
  description: string;
  /** List of tools available to this agent */
  tools: string[];
  /** Agent tier/capability level */
  tier?: 'small' | 'medium' | 'large';
}

/**
 * Response for GET /agents
 */
export interface ListAgentsResponse {
  /** Available agents */
  agents: AgentSpecification[];
  /** Total count */
  total: number;
}
