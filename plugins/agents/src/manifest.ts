/**
 * KB Labs Agent Plugin - Manifest V3
 */

import {
  combinePermissions,
  kbPlatformPreset,
  defineCommandFlags,
} from '@kb-labs/sdk';
import {
  AGENTS_BASE_PATH,
  AGENTS_WS_BASE_PATH,
  AGENTS_ROUTES,
  AGENTS_WS_CHANNELS,
} from './contracts/index.js';

/**
 * Command flags for agent:run (unified command with modes)
 */
const runFlags = {
  task: {
    type: 'string',
    description: 'Task description',
  },
  'tool-policy': {
    type: 'string',
    description: 'Tool authority: ask, auto (default), or full',
    default: 'auto',
  },
  tier: {
    type: 'string',
    description: 'Model tier: auto (default), small, medium, or large',
  },
  'verify-node': {
    type: 'string',
    description: 'Require a fixed offline Node script on macOS in execute mode (script.cjs,source.cjs,...)',
  },
  'verify-go': {
    type: 'string',
    description: 'Require isolated offline Go tests on macOS in execute mode (module:./package[,./package])',
  },
  'reasoning-effort': {
    type: 'string',
    description: 'Reasoning effort: default, low, medium, or high, when supported by the selected model',
  },
  mode: {
    type: 'string',
    description: 'Agent mode: execute (default), plan, edit, debug',
    default: 'execute',
  },
  'session-id': {
    type: 'string',
    description: 'Session ID (auto-generated if not provided)',
  },
  complexity: {
    type: 'string',
    description: 'Task complexity (for plan mode): simple, medium, complex',
  },
  approve: {
    type: 'boolean',
    description: 'Auto-approve generated plan (supported with --mode=plan)',
    default: false,
  },
  execute: {
    type: 'boolean',
    description: 'After plan is approved, immediately execute it (use with --mode=plan --approve)',
    default: false,
  },
  files: {
    type: 'array',
    description: 'Target files (for edit mode)',
  },
  trace: {
    type: 'string',
    description: 'Trace file path (for debug mode)',
  },
  'dry-run': {
    type: 'boolean',
    description: 'Preview changes without applying (for edit mode)',
    default: false,
  },
  verbose: {
    type: 'boolean',
    description: 'Verbose output',
    default: false,
  },
  debug: {
    type: 'boolean',
    description: 'Enable debug mode: emit full prompts and responses as llm:debug events',
    default: false,
  },
  timeout: {
    type: 'number',
    description: 'Abort agent execution after this many seconds (exit code 124). No timeout by default.',
  },
  budget: {
    type: 'number',
    description: 'Override token budget (e.g. 300000 for heavy tasks). Overrides config value.',
  },
  json: {
    type: 'boolean',
    description: 'Output structured JSON result instead of human-readable output.',
  },
  backend: {
    type: 'string',
    description: 'Execution backend: native, codex, or claude.',
  },
  worktree: {
    type: 'boolean',
    description: 'Execute task inside an isolated Git worktree.',
    default: false,
  },
  'source-ref': {
    type: 'string',
    description: 'Optional Git ref to base an isolated worktree on.',
  },
} as const;

/**
 * Plugin permissions
 */
const buildPluginPermissions = () => combinePermissions()
  .with(kbPlatformPreset)
  .withFs({
    mode: 'readWrite',
    allow: ['.agent-memory/**', '**/*'], // Allow filesystem operations in working dir
  })
  .withPlatform({
    activity: { publish: true, update: true },
    events: {
      publish: ['transient.agents.session.*', 'transient.ws.%40kb-labs%2Fagents.*'],
      subscribe: ['transient.agents.session.*', 'transient.ws.%40kb-labs%2Fagents.*'],
    },
    database: {
      document: {
        collections: [
          'tool_approvals',
          'agent_session_approvals',
          'agent_thread_profiles',
          'agent_sessions',
          'agent_turns',
          'agent_managed_processes',
        ],
      },
    },
    workspace: { materialize: true, read: true },
    llm: true,  // Full LLM access for agent execution
    cache: ['agent:'], // Cache namespace prefix
    analytics: true,  // Track agent usage
  })
  .withQuotas({
    timeoutMs: 1800000, // 30 min for complex tasks
    memoryMb: 1024,
  });

const pluginPermissions = buildPluginPermissions().build();
if (pluginPermissions.platform) {
  pluginPermissions.platform.mcp = { discover: true, call: true, propose: true };
}

const qualityReportPermissions = buildPluginPermissions()
  .withQuotas({ timeoutMs: 5_000 })
  .withShell({ allow: ['sqlite3'] })
  .build();

export const manifest = {
  schema: 'kb.plugin/3',
  id: '@kb-labs/agents',
  version: '0.1.0',

  display: {
    name: 'Agent System',
    description: 'Autonomous agents, tool calling, and task orchestration',
    tags: ['agent', 'autonomous', 'llm', 'orchestration'],
  },

  i18n: {
    locales: ['en', 'ru'],
  },

  // Configuration lives under kb.config.json -> agents
  configSection: 'agents',
  settings: {
    defaults: {
      backends: {
        defaultBackend: 'native',
        onboardingDismissed: false,
      },
    },
    userOverridable: [
      'backends.defaultBackend',
      'backends.defaultModel',
      'backends.defaultEffort',
      'backends.onboardingDismissed',
    ] as const,
    schema: {
      type: 'object',
      properties: {
        backends: {
          type: 'object',
          properties: {
            defaultBackend: { type: 'string', enum: ['native', 'codex', 'agy', 'claude'] },
            defaultModel: { type: 'string' },
            defaultEffort: { type: 'string' },
            onboardingDismissed: { type: 'boolean' },
          },
          additionalProperties: true,
        },
      },
      additionalProperties: true,
    },
  },

  platform: {
    requires: ['llm'],
    optional: ['cache', 'analytics', 'logger', 'documentDatabase', 'mcp'],
  },

  cli: {
    groupMeta: [
      { path: 'agent', describe: 'Autonomous agent commands' },
      { path: 'agent backends', describe: 'Execution backend discovery and verification commands' },
      { path: 'agent sessions', describe: 'Agent session lifecycle commands' },
      { path: 'agent trace', describe: 'Agent trace debugging commands' },
      { path: 'agent quality', describe: 'Agent quality control commands' },
    ],
    commands: [
      {
        path: 'agent backends list',
        category: 'Backends',
        describe: 'List available agent execution backends (passive discovery)',
        operationType: 'read' as const,
        handler: './cli/commands/backends.js#backendsListCommand',
        flags: defineCommandFlags({
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
        examples: ['kb agent backends list --json'],
      },
      {
        path: 'agent backends verify',
        category: 'Backends',
        describe: 'Explicitly verify a local CLI execution backend',
        operationType: 'execute' as const,
        handler: './cli/commands/backends.js#backendsVerifyCommand',
        flags: defineCommandFlags({
          id: { type: 'string', description: 'Backend ID (e.g. codex, native)' },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
        examples: ['kb agent backends verify --id codex --json'],
      },
      {
        path: 'agent slash run', category: 'Run', describe: 'List chat commands or review session compaction',
        operationType: 'execute' as const, handler: './cli/commands/slash.js#default',
        flags: defineCommandFlags({
          command: { type: 'string', description: 'Slash command, such as /help or /compact focus' },
          'session-id': { type: 'string', description: 'Session to compact' },
          'proposal-id': { type: 'string', description: 'Reviewed compaction proposal' },
          decision: { type: 'string', description: 'Apply or decline a reviewed proposal' },
          json: { type: 'boolean', description: 'Output JSON' },
        }),
        examples: ['kb agent slash run --command /help', 'kb agent slash run --command "/compact preserve paths" --session-id <id>'],
      },
      {
        path: 'agent run',
        category: 'Run',
        describe: 'Run agent task (execute, plan, edit, or debug)',
        operationType: 'execute' as const,
        longDescription:
          'Unified agent command with multiple modes: ' +
          'execute (default) - run task immediately, ' +
          'plan - generate execution plan without running, ' +
          'edit - modify existing files, ' +
          'debug - analyze errors with trace context. ' +
          'Supports filesystem, search, shell, memory, and user interaction tools.',

        handler: './cli/commands/run.js#default',

        flags: defineCommandFlags(runFlags),

        examples: [
          'kb agent run --task="Create analytics system"',
          'kb agent run --mode=plan --task="Add auth" --complexity=complex',
          'kb agent run --mode=plan --task="Add auth" --approve',
          'kb agent run --mode=plan --task="Add auth" --approve --execute',
          'kb agent run --mode=edit --task="Fix bug" --files src/auth.ts',
          'kb agent run --mode=debug --task="Why crash?" --trace .kb/traces/trace-123.json',
          'kb agent run --task="Refactor auth module" --timeout=120',
        ],
      },
      // Trace debugging commands (AI-friendly)
      {
        path: 'agent trace stats show',
        category: 'Trace',
        describe: 'Show trace statistics: tokens, cost, timing',
        operationType: 'read' as const,
        longDescription:
          'Analyze trace file to show comprehensive statistics: ' +
          'iterations, LLM calls, token usage, tool usage, timing, and cost. ' +
          'Supports --json flag for AI agent consumption.',

        handler: './cli/commands/trace-stats.js#default',

        flags: defineCommandFlags({
          'task-id': { type: 'string', description: 'Task ID or trace filename' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent trace stats show --task-id=task-2026-01-29',
          'kb agent trace stats show --task-id=task-123 --json',
        ],
      },
      {
        path: 'agent trace list',
        category: 'Trace',
        describe: 'Filter trace events by type for debugging',
        operationType: 'read' as const,
        longDescription:
          'Filter trace events by type (llm:call, tool:execution, error:captured, etc.). ' +
          'Use this to debug specific aspects of agent execution. ' +
          'Supports --json flag for programmatic access.',

        handler: './cli/commands/trace-filter.js#default',

        flags: defineCommandFlags({
          'task-id': { type: 'string', description: 'Task ID or trace filename' },
          type: { type: 'string', description: 'Event type to filter (llm:call, tool:execution, etc.)' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent trace list --task-id=task-123 --type=llm:call',
          'kb agent trace list --task-id=task-123 --type=error:captured --json',
        ],
      },
      {
        path: 'agent trace iteration show',
        category: 'Trace',
        describe: 'View all events for a specific iteration',
        operationType: 'read' as const,
        longDescription:
          'Show all trace events for a specific iteration number. ' +
          'Useful for debugging what happened in a particular loop iteration. ' +
          'Includes summary statistics and event timeline.',

        handler: './cli/commands/trace-iteration.js#default',

        flags: defineCommandFlags({
          'task-id': { type: 'string', description: 'Task ID or trace filename' },
          iteration: { type: 'number', description: 'Iteration number (1-based)' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent trace iteration show --task-id=task-123 --iteration=3',
          'kb agent trace iteration show --task-id=task-123 --iteration=5 --json',
        ],
      },
      {
        path: 'agent trace context show',
        category: 'Trace',
        describe: 'Inspect context window and truncations per iteration',
        operationType: 'read' as const,
        longDescription:
          'Shows the full context timeline for debugging agent behavior. ' +
          'For each LLM call: what messages are in the sliding window, ' +
          'what was truncated/dropped, and what the LLM responded with.',

        handler: './cli/commands/trace-context.js#default',

        flags: defineCommandFlags({
          'task-id': { type: 'string', description: 'Task ID or trace filename' },
          iteration: { type: 'number', description: 'Filter to specific iteration' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent trace context show --task-id=task-123',
          'kb agent trace context show --task-id=task-123 --iteration=3',
          'kb agent trace context show --task-id=task-123 --json',
        ],
      },
      {
        path: 'agent trace doctor',
        category: 'Trace',
        describe: 'Diagnose what went wrong in an agent run',
        operationType: 'analyze' as const,
        longDescription:
          'Comprehensive diagnostic report for agent execution. ' +
          'Analyzes errors, context window health (drops, truncations), ' +
          'tool failures, LLM reasoning text, loop detection, and quality indicators. ' +
          'One command to understand any agent issue.',

        handler: './cli/commands/trace-diagnose.js#default',

        flags: defineCommandFlags({
          'task-id': { type: 'string', description: 'Task ID or trace filename' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent trace doctor --task-id=task-123',
          'kb agent trace doctor --task-id=task-123 --json',
        ],
      },
      {
        path: 'agent quality report show',
        category: 'Quality',
        describe: 'Show quality control report for recent agent runs',
        operationType: 'analyze' as const,
        longDescription:
          'Aggregates agent KPI telemetry from analytics buffer and shows ' +
          'quality, token usage, tool efficiency, drift, and regression alerts. ' +
          'Useful for continuous quality control and cost/performance monitoring.',

        handler: './cli/commands/quality-report.js#default',

        flags: defineCommandFlags({
          days: { type: 'number', description: 'Lookback period in days', default: 1 },
          limit: { type: 'number', description: 'Max KPI runs to analyze', default: 200 },
          'session-id': { type: 'string', description: 'Filter by session ID' },
          json: { type: 'boolean', description: 'Output JSON for automation', default: false },
        }),

        examples: [
          'kb agent quality report show',
          'kb agent quality report show --days=7',
          'kb agent quality report show --session-id=session-123',
          'kb agent quality report show --days=3 --json',
        ],
        permissions: qualityReportPermissions,
      },
      // File change history commands
      {
        path: 'agent history list',
        category: 'History',
        describe: 'Show file change history for agent sessions',
        operationType: 'read' as const,
        longDescription:
          'View file changes made by agents during execution. ' +
          'Filter by session, file, or agent. Shows timestamps, operations, and change metadata.',

        handler: './cli/commands/history.js#default',

        flags: defineCommandFlags({
          'session-id': { type: 'string', description: 'Session ID to filter by' },
          file: { type: 'string', description: 'File path to filter by' },
          'agent-id': { type: 'string', description: 'Agent ID to filter by' },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent history list',
          'kb agent history list --session-id=session-123',
          'kb agent history list --file=src/index.ts',
          'kb agent history list --agent-id=agent-abc --json',
        ],
      },
      {
        path: 'agent sessions list',
        category: 'Sessions',
        describe: 'List agent sessions',
        operationType: 'read' as const,
        handler: './cli/commands/sessions.js#sessionsListCommand',
        flags: defineCommandFlags({
          origin: { type: 'string', description: 'Filter by origin (studio, cli, workflow, trigger, subagent)' },
          status: { type: 'string', description: 'Filter by status' },
          archived: { type: 'boolean', description: 'Filter archived sessions' },
          limit: { type: 'number', description: 'Max sessions to return' },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
        examples: ['kb agent sessions list --origin=cli --json'],
      },
      {
        path: 'agent sessions show',
        category: 'Sessions',
        describe: 'Show agent session details',
        operationType: 'read' as const,
        handler: './cli/commands/sessions.js#sessionsShowCommand',
        flags: defineCommandFlags({
          'session-id': { type: 'string', description: 'Session ID' },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
        examples: ['kb agent sessions show --session-id <id> --json'],
      },
      {
        path: 'agent sessions archive',
        category: 'Sessions',
        describe: 'Archive an agent session',
        operationType: 'mutate' as const,
        handler: './cli/commands/sessions.js#sessionsArchiveCommand',
        flags: defineCommandFlags({
          'session-id': { type: 'string', description: 'Session ID' },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
      },
      {
        path: 'agent sessions restore',
        category: 'Sessions',
        describe: 'Restore an archived agent session',
        operationType: 'mutate' as const,
        handler: './cli/commands/sessions.js#sessionsRestoreCommand',
        flags: defineCommandFlags({
          'session-id': { type: 'string', description: 'Session ID' },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
      },
      {
        path: 'agent sessions delete',
        category: 'Sessions',
        describe: 'Delete an owned agent session',
        operationType: 'mutate' as const,
        handler: './cli/commands/sessions.js#sessionsDeleteCommand',
        flags: defineCommandFlags({
          'session-id': { type: 'string', description: 'Session ID' },
          yes: { type: 'boolean', description: 'Confirm permanent deletion', default: false },
          json: { type: 'boolean', description: 'Output JSON', default: false },
        }),
        examples: ['kb agent sessions delete --session-id <id> --yes --json'],
      },
      {
        path: 'agent diff',
        category: 'History',
        describe: 'Show diff for specific file change or aggregated session net-diff',
        operationType: 'read' as const,
        longDescription:
          'Display line-by-line diff for a specific file change or aggregated initial-vs-final net-diff for a session.',

        handler: './cli/commands/diff.js#default',

        flags: defineCommandFlags({
          'change-id': { type: 'string', description: 'Change ID to show diff for' },
          'session-id': { type: 'string', description: 'Session ID to inspect' },
          aggregate: { type: 'boolean', description: 'Return aggregated net-diff for the session', default: false },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent diff --change-id=change-abc123',
          'kb agent diff --session-id=session-123 --aggregate --json',
        ],
      },
      {
        path: 'agent rollback',
        category: 'History',
        describe: 'Rollback file changes made by agents',
        operationType: 'mutate' as const,
        longDescription:
          'Rollback file changes made by agents. ' +
          'Supports rollback by change ID, file path, agent ID, session, or timestamp. ' +
          'Use --dry-run to preview changes before applying.',

        handler: './cli/commands/rollback.js#default',

        flags: defineCommandFlags({
          'change-id': { type: 'string', description: 'Change ID to rollback' },
          file: { type: 'string', description: 'File path to rollback all changes for' },
          'agent-id': { type: 'string', description: 'Agent ID to rollback all changes by' },
          'session-id': { type: 'string', description: 'Session ID to rollback all changes in' },
          after: { type: 'string', description: 'Rollback all changes after timestamp (ISO 8601)' },
          force: { type: 'boolean', description: 'Force rollback even with conflicts', default: false },
          'dry-run': { type: 'boolean', description: 'Preview rollback without applying', default: false },
          json: { type: 'boolean', description: 'Output JSON for AI agents', default: false },
        }),

        examples: [
          'kb agent rollback --change-id=change-abc123',
          'kb agent rollback --file=src/index.ts --dry-run',
          'kb agent rollback --agent-id=agent-abc',
          'kb agent rollback --session-id=session-123',
          'kb agent rollback --after="2026-02-16T10:00:00Z" --json',
        ],
      },
    ],
  },

  capabilities: [],

  activityReferences: [{ kind: 'agent-session', permission: 'agents:read', route: '/sessions/:sessionId', href: '/p/agent?session={id}' }],
  permissions: pluginPermissions,
  // audit: F-PL-02 — declare Tier-2 RBAC permissions for privileged agent tool capabilities.
  rbac: {
    permissions: [
      {
        id: 'shell-exec',
        title: 'Execute shell commands',
        description: 'Allows agent runs to invoke shell_exec commands.',
        defaultGrant: 'developer',
      },
      {
        id: 'read',
        title: 'Read agent sessions and workspace diffs',
        description: 'Allows reading agent sessions, turns, runs, plans, context, and workspace diffs.',
        defaultGrant: 'member',
      },
      {
        id: 'fs-write',
        title: 'Modify workspace files',
        description: 'Allows agent runs to invoke mutating filesystem tools (fs_write, fs_patch, fs_replace, mass_replace).',
        defaultGrant: 'developer',
      },
      {
        id: 'mcp-manage',
        title: 'Manage MCP server configuration',
        description: 'Allows agent runs to propose MCP configuration changes (mcp_add, mcp_update, mcp_remove, plugin_propose_enable).',
        defaultGrant: 'admin',
      },
      {
        id: 'run',
        title: 'Start agent runs',
        description: 'Allows starting interactive agent turns and creating new chats.',
        defaultGrant: 'developer',
      },
      {
        id: 'sessions-delete',
        title: 'Delete agent sessions',
        description: 'Allows deleting owned studio/cli sessions (or shared automation sessions with plugins:write).',
        defaultGrant: 'developer',
      },
    ],
  },

  // REST API for Agent UI
  rest: {
    basePath: AGENTS_BASE_PATH,
    defaults: {
      timeoutMs: 1800000, // 30 min for long-running tasks
    },
    routes: [
      { method: 'GET', path: '/commands', description: 'List available agent chat commands',
        handler: './rest/handlers/slash-commands-handler.js#slashCommandsHandler', security: ['none'] },
      { method: 'GET', path: '/settings/tool-approvals', description: 'List approved project commands for current user',
        handler: './rest/handlers/tool-approvals-handler.js#listToolApprovals', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'POST', path: '/settings/tool-approvals', description: 'Approve an exact project command for current user',
        handler: './rest/handlers/tool-approvals-handler.js#addToolApproval', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:shell-exec'] },
      { method: 'DELETE', path: '/settings/tool-approvals/:id', description: 'Revoke a project command for current user',
        handler: './rest/handlers/tool-approvals-handler.js#removeToolApproval', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:shell-exec'] },
      { method: 'GET', path: '/sessions/:sessionId/approvals', description: 'List active session-scoped tool and edit approvals',
        handler: './rest/handlers/session-approvals-handler.js#listSessionApprovalsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'DELETE', path: '/sessions/:sessionId/approvals', description: 'Revoke session-scoped tool and edit approvals',
        handler: './rest/handlers/session-approvals-handler.js#deleteSessionApprovalsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'GET', path: '/settings/skills', description: 'skillsHandler',
        handler: './rest/handlers/project-settings-handler.js#skillsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'GET', path: '/settings/skills/:name', description: 'skillHandler',
        handler: './rest/handlers/project-settings-handler.js#skillHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'PUT', path: '/settings/skills/:name', description: 'setSkillHandler',
        handler: './rest/handlers/project-settings-handler.js#setSkillHandler', security: ['none'],
        requiredPermissions: ['plugins:write'] },
      { method: 'GET', path: '/settings/instructions', description: 'instructionsHandler',
        handler: './rest/handlers/project-settings-handler.js#instructionsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'GET', path: '/settings/instructions/file', description: 'instructionHandler',
        handler: './rest/handlers/project-settings-handler.js#instructionHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'PUT', path: '/settings/instructions/file', description: 'saveInstructionHandler',
        handler: './rest/handlers/project-settings-handler.js#saveInstructionHandler', security: ['none'],
        requiredPermissions: ['plugins:write'] },
      { method: 'GET', path: '/settings/instructions/effective', description: 'effectiveInstructionHandler',
        handler: './rest/handlers/project-settings-handler.js#effectiveInstructionHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      {
        method: 'POST',
        path: AGENTS_ROUTES.RUN,
        timeoutMs: 1_800_000,
        description: 'Start a new agent run',
        handler: './rest/handlers/run-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: '/run/:runId/diff',
        description: 'Inspect the isolated workspace diff for a run',
        handler: './rest/handlers/workspace-diff-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.RUN_STATUS,
        description: 'Get status of a run',
        handler: './rest/handlers/status-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.CORRECT,
        description: 'Send correction to running agent(s)',
        handler: './rest/handlers/correct-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.STOP,
        description: 'Stop a running agent',
        handler: './rest/handlers/stop-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      // Session management routes
      { method: 'GET', path: AGENTS_ROUTES.SESSION_CONTEXT, description: 'Inspect conversation context',
        handler: './rest/handlers/session-context-handler.js#contextHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'GET', path: AGENTS_ROUTES.SESSION_CONTEXT_SETTINGS, description: 'Read context settings',
        handler: './rest/handlers/session-context-handler.js#getContextSettingsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      { method: 'PATCH', path: AGENTS_ROUTES.SESSION_CONTEXT_SETTINGS, description: 'Save context settings',
        handler: './rest/handlers/session-context-handler.js#contextSettingsHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'POST', path: AGENTS_ROUTES.SESSION_COMPACTION, description: 'Propose conversation compaction',
        handler: './rest/handlers/session-context-handler.js#proposeCompactionHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'POST', path: AGENTS_ROUTES.SESSION_COMPACTION_DECISION, description: 'Apply or decline compaction',
        handler: './rest/handlers/session-context-handler.js#decideCompactionHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'POST', path: AGENTS_ROUTES.SESSION_BRANCH, description: 'Branch a conversation',
        handler: './rest/handlers/session-context-handler.js#branchHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'] },
      { method: 'GET', path: AGENTS_ROUTES.SESSION_USAGE, description: 'Read categorized run usage',
        handler: './rest/handlers/session-context-handler.js#usageHandler', security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'] },
      {
        method: 'GET',
        path: AGENTS_ROUTES.MODEL_CAPABILITIES,
        description: 'List supported model routing settings',
        handler: './rest/handlers/model-settings-handler.js#capabilitiesHandler',
        security: ['none'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.BACKENDS,
        description: 'List available agent execution backends and capabilities',
        handler: './rest/handlers/backends-handler.js#backendsHandler',
        security: ['none'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.BACKEND_VERIFY,
        description: 'Explicitly verify a local CLI execution backend (local-only, human operator)',
        handler: './rest/handlers/backends-verify-handler.js#backendsVerifyHandler',
        security: ['none'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.LIMITS,
        description: 'Read cached usage limits and effective bottleneck without spawning subprocesses',
        handler: './rest/handlers/limits-handler.js#limitsHandler',
        security: ['none'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.BACKEND_LIMITS_REFRESH,
        description: 'Explicitly refresh live usage limits for a local CLI execution backend',
        handler: './rest/handlers/backends-limits-refresh-handler.js#backendsLimitsRefreshHandler',
        security: ['none'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.WORKSPACE_CONTEXT,
        description: 'Read-only project workspace context summary for agent composer',
        handler: './rest/handlers/workspace-context-handler.js#workspaceContextHandler',
        security: ['none'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.WORKSPACE_MENTIONS,
        description: 'List safe @-mention candidates (files, folders, git context)',
        handler: './rest/handlers/workspace-mentions-handler.js#workspaceMentionsHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.ATTACHMENTS_UPLOAD,
        description: 'Upload an out-of-band attachment (image, PDF, or text)',
        handler: './rest/handlers/attachments-handler.js#uploadAttachmentHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.ATTACHMENT_GET,
        description: 'Read an owned attachment by ID',
        handler: './rest/handlers/attachments-handler.js#getAttachmentHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'DELETE',
        path: AGENTS_ROUTES.ATTACHMENT_DELETE,
        description: 'Delete an owned attachment by ID',
        handler: './rest/handlers/attachments-handler.js#deleteAttachmentHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_SETTINGS,
        description: 'Read chat model settings',
        handler: './rest/handlers/model-settings-handler.js#getSettingsHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'PATCH',
        path: AGENTS_ROUTES.SESSION_SETTINGS,
        description: 'Save chat model settings',
        handler: './rest/handlers/model-settings-handler.js#saveSettingsHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_UNREAD_COUNT,
        description: 'Count unread active chats',
        handler: './rest/handlers/session-organization-handler.js#unreadCountHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_ATTENTION_COUNT,
        description: 'Count actionable agent blockers (waitingApproval, failed, interrupted)',
        handler: './rest/handlers/session-organization-handler.js#attentionCountHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'DELETE',
        path: AGENTS_ROUTES.SESSION_DELETE,
        description: 'Delete an owned studio/cli session (or automation session for project admins)',
        handler: './rest/handlers/delete-session-handler.js#deleteSessionHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:sessions-delete'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_NET_DIFF,
        description: 'Aggregated initial-vs-final net diff for a session',
        handler: './rest/handlers/session-net-diff-handler.js#sessionNetDiffHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_FILE,
        description: 'Read a single workspace file for the session inspector',
        handler: './rest/handlers/session-workspace-files-handler.js#sessionFileHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_FILES,
        description: 'List workspace files respecting .gitignore and secret denylist',
        handler: './rest/handlers/session-workspace-files-handler.js#sessionFilesListHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_GIT_DIFF,
        description: 'Working-tree git diff across tracked and untracked files',
        handler: './rest/handlers/session-workspace-files-handler.js#sessionGitDiffHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_WORKTREE_APPLY,
        description: 'Apply isolated worktree net diff cleanly to target checkout',
        handler: './rest/handlers/worktree-lifecycle-handler.js#applyWorktreeHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:fs-write'],
      },
      {
        method: 'DELETE',
        path: AGENTS_ROUTES.SESSION_WORKTREE_DISCARD,
        description: 'Discard isolated worktree while preserving read-only history',
        handler: './rest/handlers/worktree-lifecycle-handler.js#discardWorktreeHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_HANDOFF,
        description: 'Create a linked human-owned interactive chat from an automation session',
        handler: './rest/handlers/handoff-session-handler.js#handoffSessionHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'PATCH',
        path: AGENTS_ROUTES.SESSION_ORGANIZATION,
        description: 'Organize a chat',
        handler: './rest/handlers/session-organization-handler.js#organizeHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_READ,
        description: 'Mark a chat as read',
        handler: './rest/handlers/session-organization-handler.js#readHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_RUNS,
        description: 'List the nested agent work in a chat',
        handler: './rest/handlers/session-runs-handler.js#listRunsHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_RUN,
        description: 'Inspect an agent run in a chat',
        handler: './rest/handlers/session-runs-handler.js#getRunHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_QUEUE,
        description: 'Queue a message for the running session',
        handler: './rest/handlers/session-queue-handler.js#enqueueHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'PATCH',
        path: AGENTS_ROUTES.SESSION_QUEUE_ITEM,
        description: 'Edit a pending message',
        handler: './rest/handlers/session-queue-handler.js#editHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'DELETE',
        path: AGENTS_ROUTES.SESSION_QUEUE_ITEM,
        description: 'Delete a pending message',
        handler: './rest/handlers/session-queue-handler.js#deleteHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSIONS_SEARCH,
        description: 'Search sessions by title, task, and persisted message text',
        handler: './rest/handlers/search-sessions-handler.js#searchSessionsHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSIONS_LIST,
        description: 'List all sessions',
        handler: './rest/handlers/list-sessions-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_GET,
        description: 'Get session details',
        handler: './rest/handlers/get-session-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_CREATE,
        description: 'Create a new session',
        handler: './rest/handlers/sessions-handler.js#createSessionHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_TURNS,
        description: 'Get session turns (turn-based UI)',
        handler: './rest/handlers/get-session-turns-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_TURN_EDIT_RERUN,
        description: 'Edit a user turn, truncate subsequent turns, and rerun',
        handler: './rest/handlers/edit-rerun-turn-handler.js#editRerunTurnHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_PLAN_GET,
        description: 'Get current session plan',
        handler: './rest/handlers/get-session-plan-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_APPROVE,
        description: 'Approve current session plan',
        handler: './rest/handlers/approve-session-plan-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_APPROVE_EXECUTE,
        description: 'Atomically approve and execute current session plan',
        handler: './rest/handlers/approve-and-execute-plan-handler.js#approveAndExecutePlanHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_FEEDBACK,
        description: 'Record plan revision feedback and start a plan revision run',
        handler: './rest/handlers/plan-feedback-handler.js#planFeedbackHandler',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_DECLINE,
        description: 'Revoke approval for a plan',
        handler: './rest/handlers/decline-session-plan-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_EXECUTE,
        description: 'Execute approved session plan',
        handler: './rest/handlers/execute-session-plan-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_PLAN_SPEC,
        description: 'Generate detailed spec from approved plan',
        handler: './rest/handlers/generate-spec-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_PLAN_SPEC_GET,
        description: 'Get current session spec',
        handler: './rest/handlers/get-spec-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      // File change history routes (rollback & approve)
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_CHANGES,
        description: 'List file changes for session (optionally filtered by runId)',
        handler: './rest/handlers/list-file-changes-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'GET',
        path: AGENTS_ROUTES.SESSION_CHANGE_DIFF,
        description: 'Get unified diff for a specific file change',
        handler: './rest/handlers/get-file-diff-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_ROLLBACK,
        description: 'Rollback file changes for a session/run',
        handler: './rest/handlers/rollback-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:fs-write'],
      },
      {
        method: 'POST',
        path: AGENTS_ROUTES.SESSION_APPROVE,
        description: 'Approve file changes for a session/run',
        handler: './rest/handlers/approve-handler.js',
        security: ['none'],
        requiredPermissions: ['plugin:@kb-labs/agents:run'],
      },
    ],
  },

  // WebSocket for real-time event streaming
  ws: {
    basePath: AGENTS_WS_BASE_PATH,
    defaults: {
      auth: 'none',
      idleTimeoutMs: 3600000, // 1 hour
    },
    channels: [
      {
        path: AGENTS_WS_CHANNELS.SESSION_STREAM,
        frameKeyParam: 'sessionId',
        description: 'Persistent session stream (all runs in session)',
        handler: './ws/session-stream-handler.js',
        auth: 'none',
        requiredPermissions: ['plugin:@kb-labs/agents:read'],
      },
    ],
  },

  artifacts: [
    {
      id: 'agent.memory.json',
      pathTemplate: '.agent-memory/memory.json',
      description: 'Persistent agent memory (facts, sessions, project context).',
    },
  ],

  studio: {
    version: 2 as const,
    remoteName: 'agentPlugin',
    navigation: { section: 'work' as const },
    panel: { entry: './NavigationPanel', attentionEntry: './Attention' },
    settings: { pageId: 'agent.overview', query: { view: 'settings' } },
    pages: [
      {
        id: 'agent.overview',
        title: 'Agent',
        icon: 'RobotOutlined',
        route: '/p/agent',
        entry: './AgentsPage',
        queryKeys: ['session', 'run', 'view', 'inspector'],
        order: 1,
      },
    ],
    menus: [
      {
        id: 'agent',
        label: 'Agent',
        icon: 'RobotOutlined',
        target: 'agent.overview',
        order: 30,
      },
    ],
  },
};
