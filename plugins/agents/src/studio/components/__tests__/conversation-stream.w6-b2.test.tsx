// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { applyDelta, loadProjection } from '../../turn-reducer';
import type { Turn, ToolUseStep } from '../../../contracts/index.js';
import { ConversationView } from '../ConversationView.js';

afterEach(cleanup);

const at = '2026-12-15T10:00:00Z';

function assistantTurn(steps: Turn['steps'], status: Turn['status'] = 'completed'): Turn {
  return {
    id: 'assistant-a', type: 'assistant', sequence: 2, startedAt: at,
    completedAt: status === 'streaming' ? null : at, status,
    metadata: { agentId: 'orchestrator' }, steps,
  };
}

function renderConversation(turns: Turn[]) {
  return render(<ConversationView turns={turns} />, { wrapper: MemoryRouter });
}

describe('ConversationView streamed transcript rendering', () => {
  // case: S-364.29
  it('keeps parallel tool outputs and their own durations distinct', () => {
    const alpha: ToolUseStep = { id: 'first', toolCallId: 'first', type: 'tool_use', timestamp: at,
      toolName: 'grep_search', input: { pattern: 'alpha' }, status: 'pending' };
    const beta: ToolUseStep = { ...alpha, id: 'second', toolCallId: 'second', input: { pattern: 'beta' } };
    const turn = assistantTurn([alpha, beta], 'streaming');
    const view = renderConversation([turn]);
    fireEvent.click(screen.getByRole('button', { name: /2 actions/ }));
    const first = within(screen.getByText('alpha').parentElement!);
    const second = within(screen.getByText('beta').parentElement!);
    let state = loadProjection([turn], 2);
    function finish(seq: number, step: ToolUseStep) {
      state = applyDelta(state, { kind: 'turn:step:updated', turnId: turn.id, step, seq }).state;
      view.rerender(<ConversationView turns={[...state.turnsById.values()]} />);
    }
    finish(3, { ...beta, status: 'done', success: false, output: 'beta failure', durationMs: 100 });
    expect(second.getByText('beta failure')).toBeTruthy();
    expect(second.getByText('100ms')).toBeTruthy();
    expect(first.queryByText(/ms$/)).toBeNull();
    finish(4, { ...alpha, status: 'done', success: true, output: 'alpha result', durationMs: 1200 });
    fireEvent.click(first.getByRole('button', { name: /Grep/ }));
    expect(first.getByText('alpha result')).toBeTruthy();
    expect(first.getByText('1.2s')).toBeTruthy();
    expect(second.getByText('100ms')).toBeTruthy();
    expect(second.getByText('beta failure')).toBeTruthy();
    expect(first.queryByText('beta failure')).toBeNull();
    expect(second.queryByText('alpha result')).toBeNull();
  });

  // case: S-364.23
  it('shows the corrected assistant answer and hides rejected report text', () => {
    const turn = assistantTurn([
      { id: 'rejected-text', type: 'text', timestamp: at, role: 'assistant', content: 'Rejected answer' },
      { id: 'rejected-report', type: 'tool_use', timestamp: at, toolName: 'report', input: { answer: 'Rejected answer' }, status: 'done', success: false },
      { id: 'corrected-text', type: 'text', timestamp: at, role: 'assistant', content: 'Corrected answer' },
      { id: 'accepted-report', type: 'tool_use', timestamp: at, toolName: 'report', input: { answer: 'Corrected answer' }, status: 'done', success: true },
    ]);
    renderConversation([turn]);

    expect(screen.getByText('Corrected answer')).toBeTruthy();
    expect(screen.queryByText('Rejected answer')).toBeNull();
  });

  // case: S-365.4
  it('renders the recovered transcript once when a snapshot replaces the streaming projection', () => {
    const live = assistantTurn([
      { id: 'text-a', type: 'text', timestamp: at, role: 'assistant', content: 'Output after reconnect' },
    ], 'streaming');
    const user: Turn = {
      id: 'user-a', type: 'user', sequence: 1, startedAt: at, completedAt: at, status: 'completed',
      metadata: { agentId: 'user' },
      steps: [{ id: 'user-text', type: 'text', timestamp: at, role: 'user', content: 'Inspect fixture' }],
    };
    const completed = { ...live, status: 'completed' as const, completedAt: at };
    const view = renderConversation([user, live]);
    view.rerender(<ConversationView turns={[user, completed]} />);

    expect(screen.getAllByText('Inspect fixture')).toHaveLength(1);
    expect(screen.getAllByText('Output after reconnect')).toHaveLength(1);
  });

  // case: S-364.22
  it('moves working feedback from thinking to tool activity and removes it on completion', () => {
    const user: Turn = {
      id: 'user-b', type: 'user', sequence: 1, startedAt: at, completedAt: at, status: 'completed',
      metadata: { agentId: 'user' },
      steps: [{ id: 'prompt', type: 'text', timestamp: at, role: 'user', content: 'Check the project' }],
    };
    const initial = assistantTurn([], 'streaming');
    const view = renderConversation([user, initial]);
    expect(screen.getByText('Thinking…', { exact: true })).toBeTruthy();

    const withTool = assistantTurn([
      { id: 'read', type: 'tool_use', timestamp: at, toolName: 'fs:read', input: { path: 'README.md' }, status: 'pending' },
    ], 'streaming');
    view.rerender(<ConversationView turns={[user, withTool]} />);
    expect(screen.getByText('Reading README.md', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Thinking…', { exact: true })).toBeNull();

    const finishedTool = assistantTurn([
      { id: 'read', type: 'tool_use', timestamp: at, toolName: 'fs:read', input: { path: 'README.md' }, status: 'done', success: true },
    ], 'streaming');
    view.rerender(<ConversationView turns={[user, finishedTool]} />);
    expect(screen.getByText('Read README.md · Continuing…')).toBeTruthy();
    const completed = { ...finishedTool, status: 'completed' as const, completedAt: at };
    view.rerender(<ConversationView turns={[user, completed]} />);
    expect(screen.queryByText('Thinking…', { exact: true })).toBeNull();
    expect(screen.queryByText(/Continuing…/)).toBeNull();
  });

  // case: S-364.24
  it('keeps the file-backed answer after an earlier report is rejected', () => {
    const turn = assistantTurn([
      { id: 'read', type: 'tool_use', timestamp: at, toolName: 'fs:read', input: { path: 'src/service.ts' }, status: 'done', success: true, output: 'service source' },
      { id: 'unsupported', type: 'text', timestamp: at, role: 'assistant', content: 'Unsupported finding' },
      { id: 'rejected-report', type: 'tool_use', timestamp: at, toolName: 'report', input: { answer: 'Unsupported finding' }, status: 'done', success: false },
      { id: 'supported', type: 'text', timestamp: at, role: 'assistant', content: 'Finding from the file' },
      { id: 'accepted-report', type: 'tool_use', timestamp: at, toolName: 'report', input: { answer: 'Finding from the file' }, status: 'done', success: true },
    ]);
    renderConversation([turn]);

    expect(screen.getByText('Finding from the file')).toBeTruthy();
    expect(screen.queryByText('Unsupported finding')).toBeNull();
  });

  // case: S-364.38
  it('preserves long Unicode text once when rendering a persisted turn', () => {
    const answer = 'Проверка 🌙\n\n`workflow`\n\n' + 'данные '.repeat(6000) + 'конец ответа';
    const turn = assistantTurn([
      { id: 'unicode', type: 'text', timestamp: at, role: 'assistant', content: answer },
    ]);
    renderConversation([turn]);

    expect(screen.getAllByText(/Проверка 🌙/)).toHaveLength(1);
    expect(screen.getByText(/конец ответа/)).toBeTruthy();
  });

  // case: S-364.27, S-364.32
  it('keeps public progress and the final report visible once', () => {
    const turn = assistantTurn([
      { id: 'progress', type: 'text', timestamp: at, role: 'assistant', purpose: 'progress', content: 'The cache configuration points to the local store. I will check initialization next.' },
      { id: 'read', type: 'tool_use', timestamp: at, toolName: 'fs:read', input: { path: 'src/cache.ts' }, status: 'done', success: true, output: 'export const cache = createCache();' },
      { id: 'report', type: 'tool_use', timestamp: at, toolName: 'report', input: { answer: 'The local store initializes correctly.' }, status: 'done', success: true },
    ]);
    renderConversation([turn]);

    expect(screen.getAllByText(/The cache configuration points to the local store/)).toHaveLength(1);
    expect(screen.getAllByText('The local store initializes correctly.')).toHaveLength(1);
  });

  // case: S-364.31
  it('shows a refusal and a real zero result count without inventing absent counters', () => {
    const turn = assistantTurn([
      { id: 'read', type: 'tool_use', timestamp: at, toolName: 'fs_read', input: { path: 'src/example.ts' }, status: 'done', success: true, output: 'source' },
      { id: 'list', type: 'tool_use', timestamp: at, toolName: 'fs_list', input: {}, status: 'done', success: true, metadata: { resultCount: 0 }, output: '[]' },
      { id: 'denied', type: 'tool_use', timestamp: at, toolName: 'shell_exec', input: { command: 'git status' }, status: 'done', success: false, output: 'Tool policy: Confirmation declined' },
    ]);
    renderConversation([turn]);

    fireEvent.click(screen.getByRole('button', { name: /3 actions/ }));
    expect(screen.getByRole('button', { name: /3 actions/ })).toBeTruthy();
    expect(screen.getByText('0 results', { exact: true })).toBeTruthy();
    expect(screen.getByText('Tool policy: Confirmation declined', { exact: true })).toBeTruthy();
    expect(screen.queryByText(/^exit \d+$/)).toBeNull();
  });

  // case: S-364.34
  it('keeps useful Bash diagnostics while excluding secret values from display', () => {
    const fakeCredential = crypto.randomUUID();
    const turn = assistantTurn([
      { id: 'failed', type: 'tool_use', timestamp: at, toolName: 'shell_exec', input: { command: 'check-run' }, status: 'done', success: false,
        output: 'NON_ZERO_EXIT: Command failed with exit code 1\nNext step: Inspect stderr/stdout below.',
        metadata: { exitCode: 1, stderr: `warning: deprecated option\nHTTP 404: run not found\nAuthorization: Bearer ${fakeCredential}`, stdout: 'Checking run 12' } },
    ]);
    renderConversation([turn]);

    fireEvent.click(screen.getByRole('button', { name: /1 action/ }));
    expect(screen.getByText(/HTTP 404: run not found/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Bash/ }));
    expect(screen.getByText(/Checking run 12/)).toBeTruthy();
    expect(screen.queryByText(new RegExp(fakeCredential))).toBeNull();
    expect(screen.queryByText(/NON_ZERO_EXIT/)).toBeNull();
  });

  // case: S-364.39
  it('summarizes MCP operations by server and shows readable results with technical details on demand', () => {
    const turn = assistantTurn([
      { id: 'search', type: 'tool_use', timestamp: at, toolName: 'mcp_kb_labs_123abc_search', input: { query: 'workflow__workflow_runs_list' }, status: 'done', success: true,
        metadata: { mcpServerId: 'kb-labs', mcpOperation: 'search' },
        output: JSON.stringify({ tools: [{ name: 'workflow__workflow_runs_list', description: 'List workflow runs', inputSchema: { type: 'object' } }], totalMatches: 1 }) },
      { id: 'call', type: 'tool_use', timestamp: at, toolName: 'mcp_kb_labs_123abc_call', input: { name: 'workflow__workflow_runs_list', arguments: { limit: 4 } }, status: 'done', success: true,
        metadata: { mcpServerId: 'kb-labs', mcpOperation: 'call' },
        output: JSON.stringify({ ok: true, data: { runs: [{ name: 'scheduled-report', status: 'failed' }], total: 1 } }) },
      { id: 'direct', type: 'tool_use', timestamp: at, toolName: 'files__files_list', status: 'done', input: {},
        metadata: { mcpServerId: 'example', mcpOperation: 'direct' }, output: '[]' },
      { id: 'empty', type: 'tool_use', timestamp: at, toolName: 'mcp_example_search', status: 'done', input: { query: 'unused' },
        metadata: { mcpServerId: 'example', mcpOperation: 'search' }, output: { tools: [] } },
      { id: 'failed', type: 'tool_use', timestamp: at, toolName: 'mcp_example_call', status: 'done', input: { name: 'docs__documents_list' },
        metadata: { mcpServerId: 'example', mcpOperation: 'call' }, success: false, output: 'Server unavailable' },
    ]);
    renderConversation([turn]);

    const group = screen.getByRole('button', { name: /5 actions/ });
    expect(group.textContent).toContain('KB Labs');
    expect(group.textContent).not.toContain('123abc');
    fireEvent.click(group);
    expect(screen.getByRole('button', { name: /List files.*Example/ })).toBeTruthy();
    expect(screen.getByText('Server unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Search tools.*Example/ }));
    expect(screen.getByText('No matching tools')).toBeTruthy();
    const search = screen.getByRole('button', { name: /Search tools.*KB Labs/ });
    expect(search).toBeTruthy();
    fireEvent.click(search);
    expect(within(search.parentElement!).getAllByText('List workflow runs').length).toBeGreaterThan(0);
    expect(screen.queryByText(/inputSchema/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /List workflow runs.*KB Labs/ }));
    expect(screen.getByText('scheduled-report')).toBeTruthy();
    fireEvent.click(screen.getAllByText('Technical details')[0]!);
    expect(screen.getByText(/inputSchema/)).toBeTruthy();
  });

  it('shows inline summary and structured fields on first expand for object MCP results', () => {
    const turn = assistantTurn([
      {
        id: 'logs',
        type: 'tool_use',
        timestamp: at,
        toolName: 'mcp.kb-labs.logs_summary',
        input: {},
        status: 'done',
        success: true,
        durationMs: 144,
        metadata: { mcpServerId: 'kb-labs', mcpOperation: 'direct' },
        output: {
          logSummary: {
            kind: 'log_summary',
            windowStartUtc: '2027-01-01T00:00:00Z',
            counts: { warn: 2, error: 1, fatal: 0 },
            topSources: ['host', 'agents'],
          },
        },
      },
    ]);
    renderConversation([turn]);
    fireEvent.click(screen.getByRole('button', { name: /1 action/ }));
    const rowBtn = screen.getByRole('button', { name: /Logs summary.*KB Labs/ });
    expect(screen.getByText('1 error · 2 warn')).toBeTruthy();
    fireEvent.click(rowBtn);
    const expanded = within(rowBtn.parentElement!);
    expect(expanded.getByText('host, agents')).toBeTruthy();
    expect(expanded.getByText('warn: 2 · error: 1 · fatal: 0')).toBeTruthy();
  });

  // case: S-413.7
  it('hides Inspect run for external subagents, disables empty-output expansion, and shows write output fallback', () => {
    const turn = assistantTurn([
      {
        id: 'ext-sub',
        type: 'subagent',
        timestamp: at,
        turnId: 'sub-conv-1',
        agentName: 'Repo Scanner',
        task: 'Inspect package.json',
        status: 'completed',
        summary: 'Found @kb-labs/monorepo',
        external: true,
      },
      {
        id: 'empty-tool',
        type: 'tool_use',
        timestamp: at,
        toolName: 'web_search',
        input: { query: 'kb labs' },
        status: 'done',
        success: true,
        output: '   ',
      },
      {
        id: 'write-out',
        type: 'tool_use',
        timestamp: at,
        toolName: 'file_change',
        input: { path: 'src/app.ts' },
        status: 'done',
        success: true,
        output: 'update src/app.ts',
      },
    ]);
    renderConversation([turn]);

    // External subagent card expands to show summary, without dead Inspect run button.
    fireEvent.click(screen.getByRole('button', { name: /Repo Scanner/ }));
    expect(screen.getByText('Found @kb-labs/monorepo')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Inspect run/ })).toBeNull();

    // Action group has the two tool steps.
    fireEvent.click(screen.getByRole('button', { name: /2 actions/ }));
    const emptyBtn = screen.getByRole('button', { name: /Web search/ });
    expect((emptyBtn as HTMLButtonElement).disabled).toBe(true);

    const writeBtn = screen.getByRole('button', { name: /Edit/ });
    expect((writeBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(writeBtn);
    expect(screen.getByText('update src/app.ts')).toBeTruthy();
  });

  // case: S-413.7
  it('renders localized active and completed actionLabel verbs for camelCase vendor tools in EN and RU', async () => {
    const { actionLabel } = await import('../ConversationView.js');
    const enMessages = (await import('../../../../locales/en.json')).default.ui as Record<string, string>;
    const ruMessages = (await import('../../../../locales/ru.json')).default.ui as Record<string, string>;
    const makeT = (dict: Record<string, string>) => (key: string, _values?: Record<string, string | number>, _fallback?: string) =>
      dict[key] ?? `__MISSING:${key}__`;
    const tEn = makeT(enMessages);
    const tRu = makeT(ruMessages);

    const makeStep = (toolName: string) => ({
      id: toolName, type: 'tool_use' as const, timestamp: at, toolName, input: {}, status: 'done' as const, success: true,
    });

    expect(actionLabel(makeStep('WebSearch'), tEn, false)).toBe('Searching web…');
    expect(actionLabel(makeStep('WebSearch'), tEn, true)).toBe('Searched web');
    expect(actionLabel(makeStep('WebSearch'), tRu, false)).toBe('Ищет в сети…');
    expect(actionLabel(makeStep('WebSearch'), tRu, true)).toBe('Поиск в сети завершён');

    expect(actionLabel(makeStep('WebFetch'), tEn, false)).toBe('Fetching page…');
    expect(actionLabel(makeStep('WebFetch'), tEn, true)).toBe('Fetched page');
    expect(actionLabel(makeStep('WebFetch'), tRu, false)).toBe('Открывает страницу…');
    expect(actionLabel(makeStep('WebFetch'), tRu, true)).toBe('Страница прочитана');

    expect(actionLabel(makeStep('MultiEdit'), tEn, false)).toBe('Editing files…');
    expect(actionLabel(makeStep('MultiEdit'), tEn, true)).toBe('Edited files');
    expect(actionLabel(makeStep('NotebookEdit'), tRu, false)).toBe('Редактирует файлы…');
    expect(actionLabel(makeStep('NotebookEdit'), tRu, true)).toBe('Файлы изменены');
  });
});
