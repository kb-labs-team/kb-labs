import { executionCategory } from '../../tools/capabilities.js';
import type { ToolRunScope } from '../../contracts/tool-pack.js';
/**
 * CoreToolPack — wraps the existing tool registry into a ToolPack.
 *
 * This provides backward compatibility: the current 22+ tools continue to
 * work through the new ToolManager, while new packs (kb-labs, MCP) can
 * be added alongside.
 *
 * The pack does NOT re-implement tools — it wraps the existing ToolRegistry.
 */

import type {
  ToolPack,
  PackedTool,
  ToolConflictPolicy,
  ToolPermissions,
  ToolResult,
} from '../../contracts/index.js';

/**
 * Minimal interface matching ToolRegistry from agent-tools.
 * Avoids direct import to keep agent-core independent.
 */
export interface LegacyToolRegistry {
  getDefinitions(): Array<{
    type: 'function';
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>;
  execute(name: string, input: Record<string, unknown>, scope?: ToolRunScope): Promise<ToolResult>;
  getToolNames(): string[];
}

/** Read-only tools that don't mutate state */
const READ_ONLY_TOOLS = new Set([
  'skill_read',
  'fs_read',
  'fs_list',
  'glob_search',
  'grep_search',
  'find_definition',
  'code_stats',
  'memory_get',
  'archive_recall',
  'todo_get',
  'ask_user',
  'ask_parent',
  'mcp_list',
  'mcp_tools',
  'thread_list',
  'thread_info',
  'thread_read',
]);

/**
 * Tools safe to execute concurrently (via Promise.all).
 * Criteria: no shared mutable state, no file writes, no side effects.
 * Conservative default: only read-only tools that don't interact with user.
 */
const CONCURRENT_SAFE_TOOLS = new Set([
  'skill_read',
  'fs_read',
  'fs_list',
  'glob_search',
  'grep_search',
  'find_definition',
  'code_stats',
  'memory_get',
  'archive_recall',
  'todo_get',
  'thread_list',
  'thread_info',
  'thread_read',
]);

/**
 * Create a CoreToolPack from an existing ToolRegistry.
 */
export function createCoreToolPack(registry: LegacyToolRegistry): ToolPack {
  const definitions = registry.getDefinitions();

  const tools: PackedTool[] = definitions.map((def) => {
    const name = def.function.name;
    return {
      definition: def as PackedTool['definition'],
      readOnly: READ_ONLY_TOOLS.has(name),
      concurrencySafe: CONCURRENT_SAFE_TOOLS.has(name),
      capability: executionCategory(name),
      execute: registry.execute.bind(registry, name),
    };
  });

  return {
    id: 'core',
    namespace: 'core',
    version: '1.0.0',
    priority: 100,
    conflictPolicy: 'override' as ToolConflictPolicy,
    tools,
    capabilities: ['filesystem', 'search', 'shell', 'memory', 'interaction', 'delegation', 'organization', 'threads'],
    permissions: {
      networkAllowed: true,
      auditTrail: false,
    } as ToolPermissions,
  };
}
