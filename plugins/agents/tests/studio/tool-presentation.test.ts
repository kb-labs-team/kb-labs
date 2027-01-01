import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ToolUseStep, TurnStep } from '../../src/contracts/index.js';
import {
  extractOutcomeCard,
  extractRunPlanSteps,
  formatOutputWithTruncation,
  formatPolicyDenialMessage,
  formatToolName,
  getToolMeta,
  getToolVisibility,
  groupDisplaySteps,
  isPolicyDenial,
  isReadExplorationTool,
  isVerificationTool,
  isWriteLikeTool,
  summarizeToolLabels,
  toolIconName,
} from '../../src/studio/tool-presentation.js';

const t = (_key: string, values?: Record<string, string | number>, fallback?: string): string => {
  if (!fallback) {
    return _key;
  }
  return fallback.replace(/\{(\w+)\}/g, (_m, name: string) => String(values?.[name] ?? ''));
};

function makeStep(overrides: Partial<ToolUseStep> & { toolName: string }): ToolUseStep {
  return {
    id: 'step-1',
    type: 'tool_use',
    timestamp: '2027-01-01T00:00:00Z',
    input: {},
    status: 'done',
    success: true,
    ...overrides,
  };
}

function loadRegisteredStudioIcons(): Set<string> {
  const iconsPath = path.resolve(process.cwd(), '../../studio/app/src/components/ui/icons.tsx');
  const source = fs.readFileSync(iconsPath, 'utf8');
  const blockMatch = source.match(/export const AVAILABLE_ICONS[^{]*\{([\s\S]*?)\n\};/);
  if (!blockMatch?.[1]) {
    throw new Error('Could not parse AVAILABLE_ICONS from icons.tsx');
  }
  const names = new Set<string>();
  for (const line of blockMatch[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//')) { continue; }
    const quoted = trimmed.match(/^'([^']+)'\s*:/);
    if (quoted?.[1]) { names.add(quoted[1]); continue; }
    const keyed = trimmed.match(/^([A-Za-z0-9_]+)\s*[:,]/);
    if (keyed?.[1]) { names.add(keyed[1]); }
  }
  return names;
}

describe('tool-presentation', () => {
  it('preserves English fallbacks for core tools and names all extended tools', () => {
    expect(formatToolName('fs_read', t)).toBe('Read');
    expect(formatToolName('fs_write', t)).toBe('Write');
    expect(formatToolName('fs_patch', t)).toBe('Edit');
    expect(formatToolName('fs_delete', t)).toBe('Delete');
    expect(formatToolName('glob_search', t)).toBe('Glob');
    expect(formatToolName('grep_search', t)).toBe('Grep');
    expect(formatToolName('shell_exec', t)).toBe('Bash');
    expect(formatToolName('todo_update', t)).toBe('TodoWrite');
    expect(formatToolName('fs_list', t)).toBe('List files');
    expect(formatToolName('fs_replace', t)).toBe('Replace');
    expect(formatToolName('mass_replace', t)).toBe('Mass replace');
    expect(formatToolName('plugin_source_batch', t)).toBe('Batch write');
    expect(formatToolName('skill_read', t)).toBe('Skill');
    expect(formatToolName('verify_go', t)).toBe('Go check');
    expect(formatToolName('verify_node', t)).toBe('Node check');
    expect(formatToolName('agent-desk:open', t)).toBe('Open preview');
    expect(formatToolName('thread_send', t)).toBe('Message agent');
    expect(formatToolName('ask_parent', t)).toBe('Escalate to coordinator');
  });

  it('assigns valid registered Studio icons for every tool family', () => {
    const registered = loadRegisteredStudioIcons();
    const sampleTools = [
      'fs_read',
      'fs_write',
      'fs_patch',
      'fs_replace',
      'mass_replace',
      'plugin_source_batch',
      'fs_delete',
      'fs_list',
      'glob_search',
      'grep_search',
      'find_definition',
      'project_structure',
      'code_stats',
      'skill_read',
      'shell_exec',
      'verify_go',
      'verify_node',
      'task_submit',
      'task_status',
      'task_collect',
      'todo_update',
      'plan_write',
      'plan_validate',
      'update_plan',
      'memory_get',
      'memory_finding',
      'session_save',
      'archive_recall',
      'context_retrieve',
      'ask_user',
      'ask_parent',
      'reflect_on_progress',
      'assess_tool_risk',
      'thread_send',
      'agent-desk:open',
      'mind_rag',
      'subagent',
      'unknown_custom_tool',
    ];
    for (const tool of sampleTools) {
      const icon = toolIconName(tool);
      expect(registered.has(icon), `Icon "${icon}" for tool "${tool}" is not registered in AVAILABLE_ICONS`).toBe(true);
    }
    expect(toolIconName('fs_read')).toBe('file-text');
    expect(toolIconName('fs_write')).toBe('file-code');
    expect(toolIconName('verify_go')).toBe('shield-check');
    expect(toolIconName('agent-desk:open')).toBe('monitor');
    expect(toolIconName('shell_exec')).toBe('terminal');
  });

  it('fixes fs_read offset/limit range off-by-one and extracts summaries across tool families', () => {
    expect(getToolMeta(makeStep({ toolName: 'fs_read', input: { path: 'src/a.ts', offset: 1, limit: 120 } }), t)).toEqual({
      summary: 'a.ts',
      filePath: 'src/a.ts',
      badge: 'L1–120',
    });
    expect(getToolMeta(makeStep({ toolName: 'skill_read', input: { name: 'kb-labs-studio-visual' } }), t)).toEqual({
      summary: 'kb-labs-studio-visual',
    });
    expect(getToolMeta(makeStep({ toolName: 'find_definition', input: { symbol: 'SDKAgentRunner' } }), t)).toEqual({
      summary: 'SDKAgentRunner',
    });
    expect(getToolMeta(makeStep({ toolName: 'mass_replace', input: { pattern: 'foo', files: ['a', 'b', 'c'] } }), t)).toEqual({
      summary: 'foo',
      badge: '3 files',
    });
    expect(getToolMeta(makeStep({
      toolName: 'task_status',
      input: { taskId: 'tsk_1' },
      output: JSON.stringify({ status: 'running' }),
    }), t)).toEqual({
      summary: 'tsk_1',
      badge: 'running',
    });
    expect(getToolMeta(makeStep({ toolName: 'memory_finding', input: { key: 'badge', summary: 'Removed lines were green' } }), t)).toEqual({
      summary: 'badge — Removed lines were green',
    });
  });

  it('classifies write, verification, visibility, exploration, and policy denials accurately', () => {
    expect(isWriteLikeTool('plugin_source_batch')).toBe(true);
    expect(isWriteLikeTool('fs_replace')).toBe(true);
    expect(isWriteLikeTool('fs_read')).toBe(false);
    expect(isVerificationTool('verify_go')).toBe(true);
    expect(isVerificationTool('plan_validate')).toBe(true);
    expect(isVerificationTool('shell_exec')).toBe(false);
    expect(getToolVisibility('memory_finding')).toBe('internal');
    expect(getToolVisibility('reflect_on_progress')).toBe('internal');
    expect(getToolVisibility('assess_tool_risk')).toBe('internal');
    expect(getToolVisibility('tool_search')).toBe('internal');
    expect(getToolVisibility('fs_read')).toBe('primary');
    expect(getToolVisibility('shell_exec')).toBe('primary');
    expect(isReadExplorationTool('grep_search')).toBe(true);
    expect(isReadExplorationTool('skill_read')).toBe(true);
    expect(isReadExplorationTool('fs_write')).toBe(false);
    expect(isPolicyDenial(makeStep({ toolName: 'shell_exec', success: false, output: 'Tool policy: Confirmation declined' }))).toBe(true);
    expect(isPolicyDenial(makeStep({ toolName: 'shell_exec', success: false, output: 'exit code 1' }))).toBe(false);
    expect(formatPolicyDenialMessage('Tool policy: Confirmation declined', t)).toBe('Tool policy: Confirmation declined');
  });

  it('merges background task lifecycle, clusters exploration, folds internal steps, and extracts ask_user', () => {
    const steps: TurnStep[] = [
      makeStep({ id: 'e1', toolName: 'glob_search', input: { pattern: '*.ts' }, durationMs: 10 }),
      makeStep({ id: 'e2', toolName: 'fs_read', input: { path: 'src/a.ts' }, durationMs: 20 }),
      makeStep({ id: 'e3', toolName: 'skill_read', input: { name: 'kb-labs-studio-visual' }, durationMs: 15 }),
      makeStep({ id: 't1', toolName: 'task_submit', input: { command: 'kb-devkit run build' }, output: JSON.stringify({ taskId: 'tsk_1', status: 'queued' }), durationMs: 100 }),
      makeStep({ id: 't2', toolName: 'task_status', input: { taskId: 'tsk_1' }, output: JSON.stringify({ status: 'running' }), durationMs: 40 }),
      makeStep({ id: 't3', toolName: 'task_collect', input: { taskId: 'tsk_1' }, output: JSON.stringify({ status: 'completed', stdout: 'ok' }), durationMs: 60 }),
      makeStep({ id: 'm1', toolName: 'memory_get', input: { key: 'a' }, durationMs: 5 }),
      makeStep({ id: 'm2', toolName: 'memory_finding', input: { key: 'b', summary: 'x' }, durationMs: 7 }),
      makeStep({ id: 'q1', toolName: 'ask_user', input: { question: 'Proceed?' }, output: 'Yes', durationMs: 1200 }),
    ];

    const grouped = groupDisplaySteps(steps, false);
    expect(grouped).toHaveLength(4);
    expect(grouped[0]).toMatchObject({ kind: 'exploration_cluster', searchCount: 1, fileCount: 1, skillCount: 1, durationMs: 45 });
    expect(grouped[1]).toMatchObject({ kind: 'task_lifecycle', taskId: 'tsk_1', command: 'kb-devkit run build', status: 'completed', durationMs: 200 });
    expect(grouped[2]).toMatchObject({ kind: 'internal_group', failedCount: 0, durationMs: 12 });
    expect(grouped[3]).toMatchObject({ kind: 'ask_user', question: 'Proceed?', answer: 'Yes' });

    // Streaming parallel read/search steps must NOT be clustered (S-364.29).
    const parallelPending: TurnStep[] = [
      makeStep({ id: 'p1', toolName: 'grep_search', status: 'pending', input: { pattern: 'alpha' } }),
      makeStep({ id: 'p2', toolName: 'grep_search', status: 'pending', input: { pattern: 'beta' } }),
      makeStep({ id: 'p3', toolName: 'grep_search', status: 'pending', input: { pattern: 'gamma' } }),
    ];
    expect(groupDisplaySteps(parallelPending, true).every((item) => item.kind === 'step')).toBe(true);
  });

  it('extracts all four OutcomeCard descriptors from structured outputs', () => {
    expect(extractOutcomeCard(makeStep({
      toolName: 'mcp_kb_labs_call',
      output: JSON.stringify({
        baseDocumentHash: '111122223333',
        finalDigest: 'aaaabbbbcccc',
        title: 'Nightly CI',
        steps: [{ id: 'test', label: 'Run tests' }],
      }),
    }))).toMatchObject({ kind: 'workflow_draft', title: 'Nightly CI' });

    expect(extractOutcomeCard(makeStep({
      toolName: 'mcp_kb_labs_call',
      output: JSON.stringify({ runId: 'run_42', workflowName: 'release-check', status: 'failed', failedStep: 'lint' }),
    }))).toMatchObject({ kind: 'workflow_run', runId: 'run_42', workflowName: 'release-check', status: 'failed' });

    expect(extractOutcomeCard(makeStep({
      toolName: 'mcp_kb_labs_call',
      output: JSON.stringify({ counts: { warn: 2, error: 5, fatal: 0 }, topSources: ['rest'], truncated: true }),
    }))).toMatchObject({ kind: 'log_summary', counts: { warn: 2, error: 5, fatal: 0 }, truncated: true });

    expect(extractOutcomeCard(makeStep({
      toolName: 'mcp_kb_labs_call',
      output: JSON.stringify({ adapterName: 'redis-cache', stage: 'staged' }),
    }))).toMatchObject({ kind: 'adapter_setup', adapterName: 'redis-cache', stage: 'staged' });
  });

  it('caps group summary labels and reports truncation metadata honestly', () => {
    const summary = summarizeToolLabels({ Read: 2, Grep: 1, Edit: 3, Bash: 1, Skill: 1 }, t, 3);
    expect(summary).toBe('Read ×2 · Grep · Edit ×3 · +2 more');

    const shortOut = formatOutputWithTruncation('hello', 10);
    expect(shortOut).toEqual({ text: 'hello', truncated: false, totalChars: 5 });

    const longOut = formatOutputWithTruncation('a'.repeat(50), 10);
    expect(longOut).toEqual({ text: 'a'.repeat(10), truncated: true, totalChars: 50 });
  });

  it('extracts structured update_plan steps', () => {
    const steps = extractRunPlanSteps(makeStep({
      toolName: 'update_plan',
      input: {
        steps: [
          { step: 'Inventory tools', status: 'completed' },
          { label: 'Fix diff badge', status: 'in_progress' },
          { title: 'Verify screenshots', status: 'pending' },
        ],
      },
    }));
    expect(steps).toEqual([
      { label: 'Inventory tools', status: 'completed' },
      { label: 'Fix diff badge', status: 'in_progress' },
      { label: 'Verify screenshots', status: 'pending' },
    ]);
  });

  // case: S-492.15
  it('normalizes vendor tool families (AGY, Codex, Claude) to uniform icons, labels, clustering, and PascalCase metadata', () => {
    const registered = loadRegisteredStudioIcons();
    const vendorTools = [
      'read_file', 'Read',
      'write_file', 'Write',
      'edit_file', 'Edit', 'multi_replace_file_content', 'file_change',
      'list_dir', 'LS',
      'find_by_name', 'Glob', 'Grep',
      'search_web', 'web_search', 'WebSearch',
      'read_url_content', 'web_fetch', 'WebFetch',
      'browser_subagent', 'open_browser_url',
      'run_command', 'run_workflow', 'invoke_subagent',
    ];
    for (const tool of vendorTools) {
      const icon = toolIconName(tool);
      expect(registered.has(icon), `Missing Studio icon "${icon}" for vendor tool "${tool}"`).toBe(true);
    }

    expect(formatToolName('Read', t)).toBe('Read');
    expect(formatToolName('Write', t)).toBe('Write');
    expect(formatToolName('file_change', t)).toBe('Edit');
    expect(formatToolName('list_dir', t)).toBe('List files');
    expect(formatToolName('LS', t)).toBe('List files');
    expect(formatToolName('find_by_name', t)).toBe('Glob');
    expect(formatToolName('search_web', t)).toBe('Web search');
    expect(formatToolName('WebSearch', t)).toBe('Web search');
    expect(formatToolName('read_url_content', t)).toBe('Web fetch');
    expect(formatToolName('WebFetch', t)).toBe('Web fetch');
    expect(formatToolName('browser_subagent', t)).toBe('Browser');
    expect(formatToolName('run_workflow', t)).toBe('Workflow');
    expect(formatToolName('invoke_subagent', t)).toBe('Subagent');

    expect(toolIconName('search_web')).toBe('globe');
    expect(toolIconName('WebFetch')).toBe('globe');
    expect(toolIconName('file_change')).toBe('edit-3');
    expect(toolIconName('list_dir')).toBe('folder-open');
    expect(toolIconName('browser_subagent')).toBe('monitor');
    expect(isWriteLikeTool('file_change')).toBe(true);
    expect(isWriteLikeTool('multi_replace_file_content')).toBe(true);
    expect(isReadExplorationTool('list_dir')).toBe(true);
    expect(isReadExplorationTool('search_web')).toBe(true);
    expect(isReadExplorationTool('Read')).toBe(true);

    expect(getToolMeta(makeStep({
      toolName: 'read_file',
      input: { Path: '/repo/src/index.ts', StartLine: 5, EndLine: 25 },
    }), t)).toEqual({
      summary: 'index.ts',
      filePath: '/repo/src/index.ts',
      badge: 'L5–25',
    });
    expect(getToolMeta(makeStep({
      toolName: 'run_command',
      input: { CommandLine: 'pnpm test' },
    }), t)).toEqual({
      summary: 'pnpm test',
    });
    expect(getToolMeta(makeStep({
      toolName: 'fs_patch',
      input: { path: 'src/a.ts', files: ['src/a.ts', 'src/b.ts'] },
    }), t)).toMatchObject({ summary: 'a.ts', filePath: 'src/a.ts' });
  });
});
