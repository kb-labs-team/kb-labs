import { describe, expect, it } from 'vitest';
import type { ToolUseStep } from '../../src/contracts/index.js';
import { mcpPresentation, readableMcpAction, readableSearchResult } from '../../src/studio/mcp-presentation.js';

function step(toolName: string, input: Record<string, unknown> = {}): ToolUseStep {
  return { type: 'tool_use', id: 'step', timestamp: '2026-12-17T00:00:00Z', status: 'done', toolName, input };
}

describe('MCP presentation', () => {
  // case: S-364.39
  it('presents discovery, search and calls using recorded identity', () => {
    expect(mcpPresentation(step('tool_search', { query: 'workflow__workflow_runs_list' }))).toEqual({
      server: '', action: 'Tool Search', query: 'List workflow runs', kind: 'discovery',
    });
    expect(mcpPresentation({ ...step('generated_search', { query: 'workflow__workflow_runs_list' }),
      metadata: { mcpServerId: 'kb-labs', mcpOperation: 'search' } })).toEqual({
      server: 'KB Labs', action: 'Search tools', query: 'List workflow runs', kind: 'search',
    });
    expect(mcpPresentation({ ...step('generated_call', { name: 'workflow__workflow_runs_list' }),
      metadata: { mcpServerId: 'kb-labs', mcpOperation: 'call' } })).toEqual({
      server: 'KB Labs', action: 'List workflow runs', target: 'workflow__workflow_runs_list', kind: 'call',
    });
  });

  // case: S-364.39
  it('uses recorded server identity for direct tools and preserves the full ID', () => {
    expect(readableMcpAction('workflow__workflow_runs_list')).toBe('List workflow runs');
    expect(readableMcpAction('my_project__my_command_list')).toBe('List my command');
    expect(mcpPresentation({ ...step('get_status'), metadata: { mcpServerId: 'example_1234abcd', mcpOperation: 'direct' } }))
      .toEqual({ server: 'Example 1234abcd', action: 'Get status', kind: 'call' });
    expect(mcpPresentation({ ...step('generated_search'), input: null as unknown as Record<string, unknown>,
      metadata: { mcpServerId: 'example', mcpOperation: 'search' } }))
      .toEqual({ server: 'Example', action: 'Search tools', kind: 'search' });
  });

  // case: S-364.39
  it('leaves unmarked tools unchanged regardless of their names', () => {
    for (const name of ['fs_read', 'mcp_list', 'shell_exec', 'mcp_example_search', 'workflow__workflow_runs_list']) {
      expect(mcpPresentation(step(name))).toBeUndefined();
    }
  });

  // case: S-364.39
  it('labels search results using recorded metadata without exposing generated IDs', () => {
    expect(readableSearchResult('mcp_kb_labs_cc1aeee3_search', { mcpServerId: 'kb-labs', mcpOperation: 'search' }))
      .toBe('KB Labs · Search tools');
    expect(readableSearchResult('workflow__workflow_runs_list', { mcpServerId: 'kb-labs', mcpOperation: 'direct' }))
      .toBe('KB Labs · List workflow runs');
    expect(readableSearchResult('fs_read', undefined)).toBe('fs_read');
  });

  it('handles hyphenated and multi-__ MCP tool names cleanly', () => {
    expect(readableMcpAction('github__create-pull-request')).toBe('Create pull request');
    expect(readableMcpAction('kb-labs-steward__steward_commitment_done_set')).toBe('Steward commitment done set');
    expect(mcpPresentation(step('tool_search', { query: 'github__list-issues' }))).toEqual({
      server: '', action: 'Tool Search', query: 'List issues', kind: 'discovery',
    });
  });
});
