import type { ToolPolicy } from '../sdk/runtime-extensions.js';
import type { ToolCapability } from '../contracts/index.js';

/** Tool capability categories */
export const CORE_CAPABILITIES: Readonly<Record<string, ToolCapability>> = {
  skill_read: 'filesystem',
  list_files: 'search',
  mcp_list: 'mcp_settings',
  mcp_add: 'mcp_settings',
  mcp_test: 'mcp_settings',
  mcp_tools: 'mcp_settings',
  mcp_update: 'mcp_settings',
  mcp_remove: 'mcp_settings',
  plugin_propose_enable: 'mcp_settings',
  thread_list: 'threads',
  thread_info: 'threads',
  thread_read: 'threads',
  thread_send: 'threads',
  thread_compact: 'threads',
  fs_read: 'filesystem',
  fs_write: 'filesystem',
  fs_patch: 'filesystem',
  fs_replace: 'filesystem',
  fs_list: 'filesystem',
  glob_search: 'search',
  grep_search: 'search',
  find_definition: 'code-navigation',
  code_stats: 'search',
  shell_exec: 'shell',
  memory_get: 'memory',
  memory_preference: 'memory',
  memory_constraint: 'memory',
  memory_finding: 'memory',
  memory_blocker: 'memory',
  memory_correction: 'memory',
  session_save: 'memory',
  archive_recall: 'memory',
  ask_user: 'interaction',
  ask_parent: 'reporting',
  report: 'reporting',
  plan_write: 'planning',
  plan_validate: 'planning',
  task_submit: 'delegation',
  task_status: 'delegation',
  task_collect: 'delegation',
  todo_create: 'todo',
  todo_update: 'todo',
  todo_get: 'todo',
  mass_replace: 'filesystem',
};

// Keep existing execution/audit categories, independent of SDK capability names.
export function executionCategory(name: string): string {
  const capability = CORE_CAPABILITIES[name];
  switch (capability) {
    case 'code-navigation': return 'search';
    case 'reporting': return 'interaction';
    case 'todo': return 'organization';
    default: return capability ?? 'general';
  }
}

export type ToolLimits = Pick<ToolPolicy, 'allowedToolNames' | 'allowedCapabilities' | 'blockedCapabilities'>;

export function capabilityFilter(policy?: ToolLimits) {
  const allowed = policy?.allowedCapabilities && new Set<string>(policy.allowedCapabilities);
  const blocked = new Set<string>(policy?.blockedCapabilities);
  return (capability?: string): boolean =>
    (!allowed || (capability !== undefined && allowed.has(capability))) &&
    (!capability || !blocked.has(capability));
}
