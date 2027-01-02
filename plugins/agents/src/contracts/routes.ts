/**
 * REST API & WebSocket route constants for agents plugin
 */

/**
 * Base path for agents REST API routes
 */
export const AGENTS_BASE_PATH = '/v1/plugins/agents' as const;

/**
 * Base path for agents WebSocket channels
 */
export const AGENTS_WS_BASE_PATH = '/v1/ws/plugins/agents' as const;

/**
 * REST API route paths (relative to basePath)
 */
export const AGENTS_ROUTES = {
  /** GET - List all available agents */
  LIST: '',

  /** POST /run - Start a new agent run */
  RUN: '/run',

  /** GET /run/:runId - Get run status */
  RUN_STATUS: '/run/:runId',

  /** POST /run/:runId/correct - Send user correction to running agent */
  CORRECT: '/run/:runId/correct',

  /** POST /run/:runId/stop - Stop running agent */
  STOP: '/run/:runId/stop',

  // ═══════════════════════════════════════════════════════════════════════
  // Session Management Routes
  // ═══════════════════════════════════════════════════════════════════════

  /** GET /sessions - List all sessions */
  SESSIONS_LIST: '/sessions',

  /** GET /sessions/:sessionId - Get session details */
  SESSION_GET: '/sessions/:sessionId',

  /** POST /sessions - Create new session */
  SESSION_CREATE: '/sessions',
  SESSION_UNREAD_COUNT: '/sessions/unread-count',
  SESSION_ATTENTION_COUNT: '/sessions/attention-count',
  SESSION_DELETE: '/sessions/:sessionId',
  SESSION_NET_DIFF: '/sessions/:sessionId/net-diff',
  SESSION_FILE: '/sessions/:sessionId/file',
  SESSION_FILES: '/sessions/:sessionId/files',
  SESSION_GIT_DIFF: '/sessions/:sessionId/git-diff',
  SESSION_WORKTREE_APPLY: '/sessions/:sessionId/worktree/apply',
  SESSION_WORKTREE_DISCARD: '/sessions/:sessionId/worktree',
  SESSION_HANDOFF: '/sessions/:sessionId/handoff',
  ATTACHMENTS_UPLOAD: '/attachments',
  ATTACHMENT_GET: '/attachments/:attachmentId',
  ATTACHMENT_DELETE: '/attachments/:attachmentId',
  WORKSPACE_MENTIONS: '/workspace/mentions',
  SESSIONS_SEARCH: '/sessions/search',
  SESSION_TURN_EDIT_RERUN: '/sessions/:sessionId/turns/:turnId/edit-rerun',
  MODEL_CAPABILITIES: '/models/capabilities',
  BACKENDS: '/backends',
  BACKEND_VERIFY: '/backends/:backendId/verify',
  LIMITS: '/limits',
  BACKEND_LIMITS_REFRESH: '/backends/:backendId/limits/refresh',
  WORKSPACE_CONTEXT: '/workspace-context',
  SESSION_SETTINGS: '/sessions/:sessionId/settings',
  SESSION_CONTEXT: '/sessions/:sessionId/context',
  SESSION_CONTEXT_SETTINGS: '/sessions/:sessionId/context-settings',
  SESSION_COMPACTION: '/sessions/:sessionId/compaction',
  SESSION_COMPACTION_DECISION: '/sessions/:sessionId/compaction/:proposalId',
  SESSION_BRANCH: '/sessions/:sessionId/branch',
  SESSION_USAGE: '/sessions/:sessionId/usage',
  SESSION_ORGANIZATION: '/sessions/:sessionId/organization',
  SESSION_READ: '/sessions/:sessionId/read',
  SESSION_RUNS: '/sessions/:sessionId/runs',
  SESSION_RUN: '/sessions/:sessionId/runs/:agentId',
  SESSION_QUEUE: '/sessions/:sessionId/queue',
  SESSION_QUEUE_ITEM: '/sessions/:sessionId/queue/:id',

  /** GET /sessions/:sessionId/turns - Get session turns (turn-based UI) */
  SESSION_TURNS: '/sessions/:sessionId/turns',

  /** GET /sessions/:sessionId/changes - List file changes for session */
  SESSION_CHANGES: '/sessions/:sessionId/changes',

  /** GET /sessions/:sessionId/changes/:changeId/diff - Get unified diff for a specific file change */
  SESSION_CHANGE_DIFF: '/sessions/:sessionId/changes/:changeId/diff',

  /** POST /sessions/:sessionId/rollback - Rollback file changes */
  SESSION_ROLLBACK: '/sessions/:sessionId/rollback',

  /** POST /sessions/:sessionId/approve - Approve file changes */
  SESSION_APPROVE: '/sessions/:sessionId/approve',

  /** GET /sessions/:sessionId/plan - Get current session plan */
  SESSION_PLAN_GET: '/sessions/:sessionId/plan',

  /** POST /sessions/:sessionId/plan/approve - Approve current session plan */
  SESSION_PLAN_APPROVE: '/sessions/:sessionId/plan/approve',
  SESSION_PLAN_APPROVE_EXECUTE: '/sessions/:sessionId/plan/approve-and-execute',
  SESSION_PLAN_FEEDBACK: '/sessions/:sessionId/plan/feedback',
  SESSION_PLAN_DECLINE: '/sessions/:sessionId/plan/decline',

  /** POST /sessions/:sessionId/plan/execute - Execute approved session plan */
  SESSION_PLAN_EXECUTE: '/sessions/:sessionId/plan/execute',

  /** POST /sessions/:sessionId/plan/spec - Generate detailed spec from approved plan */
  SESSION_PLAN_SPEC: '/sessions/:sessionId/plan/spec',

  /** GET /sessions/:sessionId/plan/spec - Get generated spec */
  SESSION_PLAN_SPEC_GET: '/sessions/:sessionId/spec',
} as const;

/**
 * WebSocket channel paths (relative to wsBasePath)
 */
export const AGENTS_WS_CHANNELS = {
  /** WS /session/:sessionId - Persistent session stream (all runs in session) */
  SESSION_STREAM: '/session/:sessionId',
} as const;

/**
 * Build full REST route path
 */
export function buildRestRoute(route: keyof typeof AGENTS_ROUTES, params?: Record<string, string>): string {
  let path = `${AGENTS_BASE_PATH}${AGENTS_ROUTES[route]}`;
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      path = path.replace(`:${key}`, value);
    }
  }
  return path;
}

/**
 * Build full WebSocket channel path
 */
export function buildWsChannel(channel: keyof typeof AGENTS_WS_CHANNELS, params?: Record<string, string>): string {
  let path = `${AGENTS_WS_BASE_PATH}${AGENTS_WS_CHANNELS[channel]}`;
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      path = path.replace(`:${key}`, value);
    }
  }
  return path;
}
