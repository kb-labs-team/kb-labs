import { describe, expect, it } from 'vitest';
import type { ResolvedTool } from '../../src/contracts/index.js';
import { ToolCatalog, TOOL_SEARCH_DEFINITION } from '../../src/core/tools/tool-catalog.js';

function tool(name: string, extra: Partial<ResolvedTool> = {}): ResolvedTool {
  return {
    qualifiedName: name, shortName: name, namespace: 'core', packId: 'core',
    definition: { type: 'function', function: { name, description: 'Description for ' + name, parameters: { type: 'object', properties: {} } } },
    readOnly: true, concurrencySafe: true, execute: async () => ({ success: true }), ...extra,
  };
}

describe('per-run tool catalog', () => {
  // case: S-364.39
  it('returns recorded MCP identity for search results', () => {
    const catalog = new ToolCatalog([tool('mcp_kb_labs_cc1aeee3_search', {
      source: 'mcp', mcpServerId: 'kb-labs', mcpOperation: 'search',
    })]);
    expect(catalog.search('mcp_kb_labs_cc1aeee3_search').tools[0]).toMatchObject({
      name: 'mcp_kb_labs_cc1aeee3_search', metadata: { mcpServerId: 'kb-labs', mcpOperation: 'search' },
    });
  });
  // case: S-374.8
  it('diversifies broad MCP searches across workflow collections', () => {
    const deferredTools = [
      ...Array.from({ length: 20 }, (_, i) => ({ name: 'workflow__workflow_runs_action' + i, description: 'Workflow run action' })),
      { name: 'workflow__workflow_runs_list', description: 'List workflow runs' },
      { name: 'workflow__workflow_crons_list', description: 'List user and plugin workflow crons' },
    ];
    const catalog = new ToolCatalog([tool('mcp_example_search', { source: 'mcp', deferredTools })]);
    const names = catalog.search('MCP platform workflow commands execute start run KB Labs workflows').tools.map(t => t.name);
    expect(names).toContain('workflow__workflow_runs_list');
    expect(names).toContain('workflow__workflow_crons_list');
    expect(names.length).toBeLessThanOrEqual(12);
  });
  // case: S-370.9
  it('loads named and grouped tools for subsequent requests in stable order', () => {
    const tools = ['fs_read', 'fs_list', 'grep_search', 'shell_exec', 'ask_user', 'report', 'fs_replace', 'fs_write', 'memory_get'].map(name => tool(name, { capability: name.startsWith('fs_') ? 'filesystem' : 'general' }));
    const catalog = new ToolCatalog(tools);
    expect(catalog.getVisibleTools().map(t => t.shortName)).toEqual(['fs_read', 'fs_list', 'grep_search', 'shell_exec', 'ask_user', 'report']);
    expect(TOOL_SEARCH_DEFINITION.function.name).toBe('tool_search');
    const result = catalog.search('filesystem');
    expect(result.tools.map(t => t.name)).toContain('fs_replace');
    expect(JSON.stringify(result)).not.toContain('parameters');
    expect(catalog.isActive('fs_replace')).toBe(true);
    expect(catalog.isActive('memory_get')).toBe(false);
    expect(new ToolCatalog(tools).isActive('fs_replace')).toBe(false);
  });

  // case: S-370.10
  it('exposes only supplied authorized tools and respects role and MCP availability', () => {
    const tools = ['plan_write', 'plan_validate', 'ask_parent', 'task_submit', 'fs_read', 'fs_write', 'mcp_github_search', 'mcp_github_call'].map(name => tool(name, name.startsWith('mcp_') ? { source: 'mcp' } : {}));
    const plan = new ToolCatalog(tools.filter(t => t.shortName !== 'fs_write'), { eagerNames: ['plan_write', 'plan_validate'] });
    expect(plan.isActive('plan_write')).toBe(true);
    expect(plan.isActive('plan_validate')).toBe(true);
    expect(plan.isActive('mcp_github_search')).toBe(true);
    expect(plan.isActive('mcp_github_call')).toBe(true);
    expect(plan.search('fs_write').tools).toEqual([]);
    const regular = new ToolCatalog(tools);
    expect(regular.isActive('plan_write')).toBe(false);
    expect(regular.isActive('ask_parent')).toBe(false);
    expect(new ToolCatalog(tools, { eagerNames: ['ask_parent'] }).isActive('ask_parent')).toBe(true);
    expect(regular.isActive('task_submit')).toBe(false);
    expect(regular.search('task_submit').tools.map(t => t.name)).toContain('task_submit');
  });

  it('prioritizes exact names and capabilities and keeps the initial prefix stable', () => {
    const catalog = new ToolCatalog([
      tool('fs_read', { capability: 'filesystem' }),
      tool('fs_write', { capability: 'filesystem' }),
      tool('custom_action', { capability: 'custom' }),
      tool('other', { capability: 'custom' }),
    ]);
    const initial = catalog.getVisibleTools().map(t => t.qualifiedName);
    expect(catalog.search('fs_write').tools.map(t => t.name)).toEqual(['fs_write']);
    expect(catalog.search('custom').tools.map(t => t.name)).toEqual(['custom_action', 'other']);
    expect(catalog.getVisibleTools().map(t => t.qualifiedName).slice(0, initial.length)).toEqual(initial);
    expect(catalog.getGroups()).toEqual(['custom', 'filesystem']);
  });

  it('supports exact custom names and rejects reserved names and empty queries', () => {
    const catalog = new ToolCatalog([tool('custom_action'), tool('tool_search')]);
    expect(catalog.search('').tools).toEqual([]);
    expect(catalog.search('custom_action').tools.map(t => t.name)).toEqual(['custom_action']);
    expect(catalog.search('tool_search').tools).toEqual([]);
  });
});

// case: S-491.4
it('discovers permitted tool names inside a descriptive query', () => {
  const catalog = new ToolCatalog([tool('fs_replace'), tool('fs_write'), tool('memory_get')]);
  const result = catalog.search('filesystem edit replace file contents fs_replace fs_write fs_delete');
  expect(result.tools.map(item => item.name)).toEqual(['fs_replace', 'fs_write']);
  expect(catalog.getVisibleTools().map(item => item.shortName)).toEqual(['fs_replace', 'fs_write']);
});
