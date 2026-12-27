// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextBreakdown, ContextTimeline } from '../ContextBreakdown';
import { WorkspaceChoice, WorkspaceControls, type WorkspaceOptions, type ToolAccess } from '../WorkspaceControls';
import { AgentProjectSettings } from '../AgentProjectSettings';
import { ContextInspector } from '../ContextInspector';
import { MemoryRouter } from 'react-router-dom';

afterEach(cleanup);

const settingsFixture = vi.hoisted(() => ({
  data: new Map<string, unknown>(),
  mutations: [] as Array<{ input: unknown; endpoint: string }>,
  mutationResult: {} as unknown,
  refetches: [] as string[],
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  const key = (endpoint: string, options?: { params?: Record<string, string | number | boolean> }) =>
    endpoint + (options?.params ? `?${new URLSearchParams(Object.entries(options.params).map(([name, value]) => [name, String(value)]))}` : '');
  return {
    ...actual,
    useData: (endpoint: string, options?: { params?: Record<string, string | number | boolean> }) => ({
      data: settingsFixture.data.get(key(endpoint, options)), isLoading: false, isError: false, error: null,
      refetch: async () => { settingsFixture.refetches.push(key(endpoint, options)); return { data: settingsFixture.data.get(key(endpoint, options)) }; }, isFetching: false,
    }),
    useMutateData: (endpoint: string | ((input: { name?: string; enabled?: boolean; path?: string; content?: string }) => string)) => ({
      isLoading: false,
      mutateAsync: async (input: { name?: string; enabled?: boolean; path?: string; content?: string }) => {
        const target = typeof endpoint === 'string' ? endpoint : endpoint(input);
        settingsFixture.mutations.push({ input, endpoint: target });
        return settingsFixture.mutationResult;
      },
    }),
    useShellBack: () => undefined,
  };
});

function renderProjectSettings(section: string, onSection = vi.fn()) {
  return render(<MemoryRouter><AgentProjectSettings onBack={vi.fn()} section={section} onSection={onSection} /></MemoryRouter>);
}

function setProjectSettingsData() {
  settingsFixture.data.clear();
  settingsFixture.mutations.length = 0;
  settingsFixture.refetches.length = 0;
  settingsFixture.mutationResult = {};
  settingsFixture.data.set('/v1/plugins/agents/settings/skills', { skills: [{
    name: 'review', description: 'Review project changes', enabled: true,
    source: '.agents/skills/review/SKILL.md', tokenEstimate: 30,
    content: '---\nname: review\ndescription: Review project changes\n---\n# Review guide\n\nCheck **tests**.',
  }] });
  settingsFixture.data.set('/v1/plugins/agents/settings/skills/review', { skill: {
    name: 'review', description: 'Review project changes', enabled: true,
    source: '.agents/skills/review/SKILL.md', tokenEstimate: 30,
    content: '---\nname: review\ndescription: Review project changes\n---\n# Review guide\n\nCheck **tests**.',
  } });
  settingsFixture.data.set('/v1/plugins/agents/settings/instructions', { files: [
    { path: 'AGENTS.md', exists: true, tokenEstimate: 15 },
    { path: 'src/AGENTS.md', exists: true, tokenEstimate: 10 },
  ] });
  settingsFixture.data.set('/v1/plugins/agents/settings/instructions/file?path=src%2FAGENTS.md', {
    path: 'src/AGENTS.md', exists: true, tokenEstimate: 10, content: '# Source instructions\n\nUse **tests**.',
  });
  settingsFixture.data.set('/v1/plugins/agents/settings/instructions/effective?path=src', {
    content: '# Effective instructions\n\nUse **tests**.',
    files: [{ path: 'AGENTS.md', exists: true, tokenEstimate: 15 }, { path: 'src/AGENTS.md', exists: true, tokenEstimate: 10 }],
    tokenEstimate: 25,
  });
}

describe('agent context and workspace controls', () => {
  // case: S-370.2
  it('proposes compaction and preserves the explicit decline decision', async () => {
    setProjectSettingsData();
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context', {
      sources: [{ kind: 'chat', name: 'Conversation', tokens: 100 }], totalTokens: 100,
      modelWindowTokens: 2000, cache: { status: 'unknown' }, timeline: [],
    });
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context-settings', {
      contextSettings: { threshold: 1000, autoCompaction: true },
    });
    settingsFixture.mutationResult = { proposalId: 'proposal-1', summary: 'Condensed context', beforeTokens: 100, afterTokens: 40 };
    render(<ContextInspector sessionId="context-chat" onBranch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Context inspector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect context' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Compaction instructions' }), { target: { value: 'Keep decisions' } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose compaction' }));
    expect(await screen.findByText('Condensed context')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decline compaction' }));
    expect(settingsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/sessions/context-chat/compaction',
      input: { instructions: 'Keep decisions' },
    });
    expect(settingsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/sessions/context-chat/compaction/proposal-1',
      input: { id: 'proposal-1', apply: false },
    });
  });

  // case: S-370.4
  it('shows usage categories while retaining unknown provider costs', () => {
    setProjectSettingsData();
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context', {
      sources: [], totalTokens: null, modelWindowTokens: null, cache: { status: 'unknown' },
    });
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context-settings', {
      contextSettings: { threshold: 1000, autoCompaction: true },
    });
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/usage', { categories: {
      main: { inputTokens: 100, outputTokens: 10, cachedTokens: null, costUsd: null },
      child: { inputTokens: 20, outputTokens: 5, cachedTokens: null, costUsd: null },
      safety: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
      compaction: { inputTokens: 10, outputTokens: 3, cachedTokens: null, costUsd: null },
    }, totals: { inputTokens: 130, outputTokens: 18, cachedTokens: null, costUsd: null } });
    render(<ContextInspector sessionId="context-chat" onBranch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Context inspector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect context' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run usage' }));
    expect(screen.getByText('Safety checks · Unknown input · Unknown output · Unknown', { exact: true })).toBeTruthy();
    expect(screen.getByText('Main execution · 100 input · 10 output · Unknown', { exact: true })).toBeTruthy();
    expect(screen.getByText('Total · 130 input · 18 output · Unknown', { exact: true })).toBeTruthy();
  });

  // case: S-370.5
  it('explains an unavailable estimate and exposes a context retry', () => {
    setProjectSettingsData();
    render(<ContextInspector sessionId="context-chat" onBranch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Context inspector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect context' }));
    expect(screen.getAllByText('Estimated context · unknown').length).toBeGreaterThan(0);
    const retry = screen.getByRole('button', { name: 'Retry context' });
    fireEvent.click(retry);
    expect(settingsFixture.refetches).toContain('/v1/plugins/agents/sessions/context-chat/context');
  });

  // case: S-370.6
  it('labels an unknown model window and restores the pending compaction decision', () => {
    setProjectSettingsData();
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context', {
      sources: [{ kind: 'chat', name: 'Conversation', tokens: 100 }], totalTokens: 100,
      modelWindowTokens: null, cache: { status: 'unknown' }, timeline: [],
      proposal: { proposalId: 'proposal-2', summary: 'Existing review', beforeTokens: 100, afterTokens: 45 },
    });
    settingsFixture.data.set('/v1/plugins/agents/sessions/context-chat/context-settings', {
      contextSettings: { threshold: 1000, autoCompaction: true },
    });
    settingsFixture.mutationResult = { applied: false };
    render(<ContextInspector sessionId="context-chat" onBranch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Context inspector' }));
    expect(screen.getByText('Model window · Unknown')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect context' }));
    expect(screen.getByText('Existing review')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decline compaction' }));
    expect(settingsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/sessions/context-chat/compaction/proposal-2',
      input: { id: 'proposal-2', apply: false },
    });
  });
  // case: S-374.1
  it('renders project settings tabs and the platform MCP links', () => {
    setProjectSettingsData();
    const onSection = vi.fn();
    renderProjectSettings('skills', onSection);
    expect(screen.getByRole('heading', { name: 'Agent settings' })).toBeTruthy();
    for (const name of ['Skills', 'Instructions', 'Command permissions']) {
      expect(screen.getByRole('tab', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('tab', { name: 'Instructions' }));
    expect(onSection).toHaveBeenCalledWith('instructions');
    expect(screen.getByRole('button', { name: 'MCP servers →' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect external agent →' })).toBeTruthy();
  });

  // case: S-374.2
  it('opens skill Markdown without frontmatter and persists its availability toggle', async () => {
    setProjectSettingsData();
    renderProjectSettings('skills');
    fireEvent.click(screen.getByRole('button', { name: 'View skill review' }));
    const dialog = screen.getByRole('dialog', { name: /review/i });
    expect(within(dialog).getByRole('heading', { name: 'Review guide' })).toBeTruthy();
    expect(within(dialog).queryByText('description: Review project changes')).toBeNull();
    fireEvent.click(within(dialog).getByText('Close'));
    fireEvent.click(screen.getByRole('switch', { name: 'Enable review' }));
    expect(settingsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/settings/skills/review', input: { name: 'review', enabled: false },
    });
  });

  // case: S-374.5
  it('cancels instruction edits and sends raw Markdown when saving', async () => {
    setProjectSettingsData();
    renderProjectSettings('instructions');
    fireEvent.click(screen.getByRole('button', { name: 'src/AGENTS.md' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const editor = screen.getByLabelText('Instruction content');
    expect(editor).toHaveValue('# Source instructions\n\nUse **tests**.');
    fireEvent.change(editor, { target: { value: '# Updated instructions\n\nUse **checks**.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Instruction content')).toHaveValue('# Source instructions\n\nUse **tests**.');
    fireEvent.change(screen.getByLabelText('Instruction content'), { target: { value: '# Updated instructions\n\nUse **checks**.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(settingsFixture.mutations).toContainEqual({
      endpoint: '/v1/plugins/agents/settings/instructions/file',
      input: { path: 'src/AGENTS.md', content: '# Updated instructions\n\nUse **checks**.' },
    });
  });
  // case: S-370.1
  it('groups request sources and reveals repeated tool definition rows', () => {
    render(<ContextBreakdown total={71} sources={[
      { kind: 'file', name: 'src/example.ts', tokens: 40 },
      { kind: 'tool_definition', name: 'read_file', tokens: 10 },
      { kind: 'tool_definition', name: 'read_file', tokens: 10 },
      { kind: 'mcp_definition', name: 'search', tokens: 5 },
      { kind: 'tool_call', name: 'read_file', tokens: 4 },
      { kind: 'instructions', name: 'AGENTS.md', tokens: 2 },
    ]} />);

    fireEvent.click(screen.getByRole('button', { name: 'Source breakdown' }));
    expect(screen.getByText('Latest request. Definitions describe available tools, regardless of use.')).toBeTruthy();
    const tools = screen.getByRole('button', { name: /Tool definitions.*2.*20 tokens/ });
    fireEvent.click(tools);
    const repeated = screen.getByRole('button', { name: /read_file.*2.*20 tokens/ });
    fireEvent.click(repeated);
    expect(screen.getAllByText('10 tokens')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /MCP definitions.*5 tokens/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Tool calls.*4 tokens/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Instructions · AGENTS\.md.*1.*2 tokens/ })).toBeTruthy();
  });

  // case: S-370.7
  it('does not render invented percentages for an empty request snapshot', () => {
    render(<ContextBreakdown total={0} sources={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Source breakdown' }));
    expect(screen.getByText('Category percentages unavailable')).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Estimated input by category' })).toBeNull();
  });

  // case: S-370.11
  it('keeps core and runtime system prompt sources separately inspectable', () => {
    render(<ContextBreakdown total={14} sources={[
      { kind: 'system', name: 'Core instructions', tokens: 5 },
      { kind: 'system', name: 'Runtime guidance', tokens: 2 },
      { kind: 'instructions', name: 'AGENTS.md', tokens: 2 },
      { kind: 'skills', name: 'review', tokens: 3 },
      { kind: 'other', name: 'Metadata', tokens: 2 },
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Source breakdown' }));
    fireEvent.click(screen.getByRole('button', { name: /System · 2/ }));
    expect(screen.getByRole('button', { name: /Core instructions/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Runtime guidance/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Instructions · AGENTS\.md/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Skills/ })).toBeTruthy();
  });

  // case: S-370.10
  // case: S-370.9
  it('keeps base and dynamically loaded tools in separate source groups', () => {
    render(<ContextBreakdown total={16} sources={[
      { kind: 'base_tool_definition', name: 'fs_read', tokens: 7 },
      { kind: 'dynamic_tool_definition', name: 'selected_tool', tokens: 9 },
      { kind: 'mcp_definition', name: 'search', tokens: 5 },
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Source breakdown' }));
    expect(screen.getByRole('button', { name: /Base tool definitions.*7 tokens/ })).toBeTruthy();
    const dynamic = screen.getByRole('button', { name: /Dynamically loaded tools.*9 tokens/ });
    fireEvent.click(dynamic);
    expect(screen.getByRole('button', { name: /selected_tool/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /MCP definitions.*5 tokens/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Tool definitions/ })).toBeNull();
  });

  // case: S-370.8
  it('shows timeline token deltas and source-category changes', () => {
    render(<ContextTimeline timeline={[
      { iteration: 1, timestamp: '2026-12-15T10:00:00Z', totalTokens: 5000, deltaTokens: null,
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 4990 }, { kind: 'tool_definition', name: 'read_file', tokens: 10 }] },
      { iteration: 2, timestamp: '2026-12-15T10:01:00Z', totalTokens: 15000, deltaTokens: 10000,
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 2990 }, { kind: 'tool_definition', name: 'read_file', tokens: 10 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
      { iteration: 3, timestamp: '2026-12-15T10:02:00Z', totalTokens: 14900, deltaTokens: -100,
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 2900 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
      { iteration: 4, timestamp: '2026-12-15T10:03:00Z', totalTokens: 14900, deltaTokens: 0,
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 2900 }, { kind: 'tool_result', name: 'read_file', tokens: 12000 }] },
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Context timeline' }));
    expect(screen.getByText('+10,000 tokens')).toBeTruthy();
    expect(screen.getByText('-100 tokens')).toBeTruthy();
    expect(screen.getByText('Unchanged')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Iteration 2' }));
    expect(screen.getByText('Tool outputs · +12,000 tokens')).toBeTruthy();
    expect(screen.getByText('Chat · -2,000 tokens')).toBeTruthy();
    expect(screen.getByText('Tool definitions · Unchanged')).toBeTruthy();
  });

  // case: S-367.3
  // case: S-369.1
  it('offers workspace and tool access choices with their policy hints', () => {
    let workspace: WorkspaceOptions = { mode: 'local' };
    let access: ToolAccess = 'ask';
    const updateWorkspace = vi.fn((next: WorkspaceOptions) => { workspace = next; });
    const updateAccess = vi.fn((next: ToolAccess) => { access = next; });
    const view = () => <>
      <WorkspaceChoice workspace={workspace} onWorkspace={updateWorkspace} disabled={false} />
      <WorkspaceControls access={access} onAccess={updateAccess} disabled={false} onPermissions={vi.fn()} />
    </>;
    const { rerender } = render(view());

    fireEvent.click(screen.getByRole('button', { name: 'Workspace settings' }));
    fireEvent.click(screen.getByText('Isolated worktree', { exact: true }));
    expect(updateWorkspace).toHaveBeenLastCalledWith({ mode: 'worktree' });
    rerender(view());
    expect(screen.getByText('Changes will be made in an isolated worktree.')).toBeTruthy();
    expect(screen.getByLabelText('Source ref')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tool access' }));
    expect(screen.getByText(/Ask before running shell commands or changing files/)).toBeTruthy();
    fireEvent.click(screen.getByText('Full access', { exact: true }));
    expect(updateAccess).toHaveBeenLastCalledWith('full');
    rerender(view());
    expect(screen.getByText('Hard restrictions still apply.')).toBeTruthy();
  });
});
