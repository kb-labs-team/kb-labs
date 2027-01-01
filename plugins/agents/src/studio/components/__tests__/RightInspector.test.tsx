// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioSurfaceAttention, StudioSurfaceDescriptor } from '@kb-labs/sdk/studio';
import { RightInspector } from '../RightInspector.js';

interface QueryEntry {
  data?: unknown;
  isLoading?: boolean;
  isError?: boolean;
  refetch: ReturnType<typeof vi.fn>;
}

const mockStore = vi.hoisted(() => ({
  queries: new Map<string, QueryEntry>(),
  mutateCalls: [] as Array<{ endpoint: string; input: unknown }>,
  mutateHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  lastSurfaceBridge: undefined as {
    insertDraft?: (text: string) => void;
    onAttentionChange?: (state: StudioSurfaceAttention) => void;
  } | undefined,
  messageSuccess: vi.fn(),
  messageError: vi.fn(),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    useData: (url: string) => mockStore.queries.get(url) ?? {
      data: undefined,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    },
    useMutateData: (endpoint: string | ((input: unknown) => string)) => ({
      isLoading: false,
      mutateAsync: async (input: unknown) => {
        const resolved = typeof endpoint === 'function' ? endpoint(input) : endpoint;
        mockStore.mutateCalls.push({ endpoint: resolved, input });
        const handler = mockStore.mutateHandlers.get(resolved);
        if (handler) {
          return handler(input);
        }
        return {};
      },
    }),
    useUIMessage: () => [
      { success: mockStore.messageSuccess, error: mockStore.messageError },
      null,
    ],
    UISurfaceSlot: ({ descriptor, bridge }: {
      descriptor: StudioSurfaceDescriptor;
      bridge?: {
        insertDraft?: (text: string) => void;
        onAttentionChange?: (state: StudioSurfaceAttention) => void;
      };
    }) => {
      mockStore.lastSurfaceBridge = bridge;
      return <div data-testid="surface-slot">{descriptor.fallback?.title ?? descriptor.surfaceId}</div>;
    },
  };
});

function setQuery(url: string, overrides: Partial<QueryEntry> = {}) {
  const entry: QueryEntry = {
    data: undefined,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    ...overrides,
  };
  mockStore.queries.set(url, entry);
  return entry;
}

beforeEach(() => {
  mockStore.queries.clear();
  mockStore.mutateCalls.length = 0;
  mockStore.mutateHandlers.clear();
  mockStore.lastSurfaceBridge = undefined;
  mockStore.messageSuccess.mockReset();
  mockStore.messageError.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('RightInspector', () => {
  it('renders changes tab with net diff stats, conflict/binary badges, and worktree actions', async () => {
    const netDiff = setQuery('/v1/plugins/agents/sessions/s1/net-diff', {
      data: {
        diffStats: { files: 2, added: 5, removed: 1 },
        files: [
          {
            filePath: 'src/app.ts',
            added: 5,
            removed: 1,
            conflict: true,
            binary: false,
            diff: '@@ -1 +1 @@\n-old\n+new',
          },
          {
            filePath: 'assets/logo.png',
            added: 0,
            removed: 0,
            conflict: false,
            binary: true,
            diff: '',
          },
        ],
      },
    });

    const onClose = vi.fn();
    const onSelectTab = vi.fn();
    render(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        isWorktree
        onSelectTab={onSelectTab}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('2 files · +5 -1')).toBeInTheDocument();
    expect(screen.getByText('src/app.ts')).toBeInTheDocument();
    expect(screen.getByText('conflict')).toBeInTheDocument();
    expect(screen.getByText('assets/logo.png')).toBeInTheDocument();
    expect(screen.getByText('binary')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply to branch' }));
    await waitFor(() => {
      expect(mockStore.messageSuccess).toHaveBeenCalledWith('Worktree changes applied to branch');
    });
    expect(netDiff.refetch).toHaveBeenCalledTimes(1);

    mockStore.mutateHandlers.set('/v1/plugins/agents/sessions/s1/worktree', async () => {
      throw new Error('Discard blocked');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Discard worktree' }));
    await waitFor(() => {
      expect(mockStore.messageError).toHaveBeenCalledWith('Discard blocked');
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }));
    expect(onSelectTab).toHaveBeenCalledWith('plan');

    fireEvent.click(screen.getByRole('button', { name: 'Close inspector' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows empty and error states on changes, plan, and runs tabs and approves/declines plan', async () => {
    const planQuery = setQuery('/v1/plugins/agents/sessions/s1/plan', {
      data: {
        revision: 'r7',
        plan: { task: 'Ship feature', markdown: 'Step 1', steps: [] },
      },
    });
    const runsQuery = setQuery('/v1/plugins/agents/sessions/s1/runs', { isError: true });

    const { rerender } = render(
      <MemoryRouter>
        <RightInspector sessionId="s1" activeTab="plan" onSelectTab={vi.fn()} onClose={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByText('Ship feature')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve plan' }));
    await waitFor(() => {
      expect(mockStore.mutateCalls).toContainEqual({
        endpoint: '/v1/plugins/agents/sessions/s1/plan/approve',
        input: { revision: 'r7' },
      });
    });
    expect(planQuery.refetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Decline plan' }));
    await waitFor(() => {
      expect(mockStore.mutateCalls).toContainEqual({
        endpoint: '/v1/plugins/agents/sessions/s1/plan/decline',
        input: { revision: 'r7' },
      });
    });

    rerender(
      <MemoryRouter>
        <RightInspector sessionId="s1" activeTab="runs" onSelectTab={vi.fn()} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(runsQuery.refetch).toHaveBeenCalledTimes(1);

    setQuery('/v1/plugins/agents/sessions/s1/runs', {
      data: { runs: [{ id: 'run-1', task: 'Fix bug', status: 'completed', summary: 'All green' }] },
    });
    rerender(
      <MemoryRouter>
        <RightInspector sessionId="s1" activeTab="runs" onSelectTab={vi.fn()} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Fix bug')).toBeInTheDocument();
    // Normal completed runs stay calm without a heavy "Completed" badge in the flat list.
    expect(screen.queryByText('Completed')).toBeNull();
    expect(screen.getByText('All green')).toBeInTheDocument();
  });

  it('validates compaction threshold, proposes/applies compaction, and handles CLI-managed note', async () => {
    setQuery('/v1/plugins/agents/sessions/s1/context', {
      data: {
        sources: [{ kind: 'instructions', name: 'AGENTS.md', tokens: 500 }],
        totalTokens: 500,
        modelWindowTokens: 1_500_000,
      },
    });
    setQuery('/v1/plugins/agents/sessions/s1/context-settings', {
      data: { contextSettings: { autoCompaction: true, threshold: 40000 } },
    });
    mockStore.mutateHandlers.set('/v1/plugins/agents/sessions/s1/compaction', async () => ({
      proposalId: 'p1',
      summary: 'Compact old tool logs',
      beforeTokens: 500,
      afterTokens: 200,
    }));

    const { rerender } = render(
      <RightInspector sessionId="s1" activeTab="context" onSelectTab={vi.fn()} onClose={vi.fn()} />,
    );

    expect(screen.getByText('Context window: 1500K tokens')).toBeInTheDocument();
    const thresholdInput = screen.getByLabelText('Compaction threshold');
    expect(thresholdInput).toHaveValue(40000);

    fireEvent.change(thresholdInput, { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('between 1,000 and 1,000,000');

    fireEvent.change(thresholdInput, { target: { value: '60000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(mockStore.mutateCalls).toContainEqual({
        endpoint: '/v1/plugins/agents/sessions/s1/context-settings',
        input: { autoCompaction: true, threshold: 60000 },
      });
    });

    fireEvent.change(screen.getByLabelText('Compaction instructions'), { target: { value: 'Keep errors' } });
    fireEvent.click(screen.getByRole('button', { name: 'Propose compaction' }));
    expect(await screen.findByText('Compact old tool logs')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Apply compaction' }));
    await waitFor(() => {
      expect(mockStore.mutateCalls).toContainEqual({
        endpoint: '/v1/plugins/agents/sessions/s1/compaction/p1',
        input: { id: 'p1', apply: true },
      });
    });
    expect(screen.queryByText('Compact old tool logs')).toBeNull();

    setQuery('/v1/plugins/agents/sessions/s2/context', { data: { sources: [], totalTokens: null, modelWindowTokens: null } });
    rerender(
      <RightInspector
        sessionId="s2"
        activeTab="context"
        supportsCompaction={false}
        runnerLabel="Codex CLI"
        fallbackWindowTokens={128000}
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('Context window: 128K tokens')).toBeInTheDocument();
    expect(screen.getByText('Context compaction is managed by Codex CLI.')).toBeInTheDocument();
  });

  it('renders surface tabs, forwards valid attention states, and clears attention on unmount', () => {
    const surface: StudioSurfaceDescriptor = {
      schema: 'kb.studio-surface/1',
      provider: 'plugin',
      ownerId: '@kb-labs/agent-desk',
      surfaceId: 'session-card',
      instanceId: 'inst-1',
      placement: 'both',
      propsVersion: 1,
      props: {},
      fallback: { title: 'Desk Panel' },
    };
    const onSelectSurface = vi.fn();
    const onCloseSurface = vi.fn();
    const onSurfaceAttentionChange = vi.fn();

    const onSelectTab = vi.fn();
    const { unmount } = render(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        surfaces={[surface]}
        activeSurfaceId="inst-1"
        surfaceAttention={{ 'inst-1': 'needs_input' }}
        onSelectTab={onSelectTab}
        onClose={vi.fn()}
        onSelectSurface={onSelectSurface}
        onCloseSurface={onCloseSurface}
        onSurfaceAttentionChange={onSurfaceAttentionChange}
      />,
    );

    expect(screen.getByTestId('surface-slot')).toHaveTextContent('Desk Panel');
    expect(screen.getByRole('status', { name: 'Input needed' })).toBeInTheDocument();

    mockStore.lastSurfaceBridge?.onAttentionChange?.('needs_approval');
    expect(onSurfaceAttentionChange).toHaveBeenCalledWith('inst-1', 'needs_approval');

    fireEvent.click(screen.getByRole('tab', { name: /Changes/ }));
    expect(onSelectTab).toHaveBeenCalledWith('changes');

    const closeDeskBtn = screen.getByRole('button', { name: 'Close Desk Panel' });
    fireEvent.click(closeDeskBtn);
    expect(onCloseSurface).toHaveBeenCalledWith('inst-1');

    unmount();
    expect(onSurfaceAttentionChange).toHaveBeenCalledWith('inst-1', 'idle');
  });

  it('always shows all 4 core tabs on UIInspectorPanel with resize handle, drills down into Runs, and docks dynamic surfaces', async () => {
    const surface: StudioSurfaceDescriptor = {
      schema: 'kb.studio-surface/1',
      provider: 'plugin',
      ownerId: '@kb-labs/agent-desk',
      surfaceId: 'session-card',
      instanceId: 'desk-1',
      placement: 'both',
      propsVersion: 1,
      props: {},
      fallback: { title: 'Agent Desk' },
    };
    const agent = {
      runId: 'worker-42',
      title: 'Bundle Verifier',
      task: 'Build Rspack remote',
      status: 'failed' as const,
      summary: 'ERROR: missing token',
      error: 'ERROR: missing token',
    };
    const onSelectTabId = vi.fn();
    const onCloseTabId = vi.fn();
    const onOpenCoreTab = vi.fn();
    const onOpenAgentTab = vi.fn();
    const onInsertDraft = vi.fn();

    render(
      <MemoryRouter>
        <RightInspector
          sessionId="s1"
          activeTab="runs"
          onSelectTab={vi.fn()}
          onClose={vi.fn()}
          tabs={[
            { id: 'surface:desk-1', kind: 'surface', instanceId: 'desk-1', descriptor: surface },
          ]}
          activeTabId="runs"
          selectedRunId="worker-42"
          onSelectTabId={onSelectTabId}
          onCloseTabId={onCloseTabId}
          onOpenCoreTab={onOpenCoreTab}
          onOpenAgentTab={onOpenAgentTab}
          onOpenSurfaceTab={vi.fn()}
          availableAgents={[agent]}
          availableSurfaces={[surface]}
          onInsertDraft={onInsertDraft}
        />
      </MemoryRouter>,
    );

    // All 4 core tabs are always visible without any + menu; subagent is NOT a header tab.
    expect(screen.getByRole('tab', { name: 'Changes' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: 'Plan' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: 'Runs' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Context' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: /Agent Desk/ })).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByRole('tab', { name: 'Bundle Verifier' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open tab' })).toBeNull();

    // Canonical UIInspectorPanel drag-resize handle is rendered on desktop.
    expect(screen.getByRole('separator', { name: 'Resize inspector' })).toBeInTheDocument();

    // Subagent details render cleanly via drill-down inside Runs with Back to runs.
    expect(screen.getByText('Build Rspack remote')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('ERROR: missing token');
    expect(screen.getByRole('button', { name: /Back to runs/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mention in chat' }));
    expect(onInsertDraft).toHaveBeenCalledWith('@Bundle Verifier ');

    // Dynamic surface tab can be closed directly.
    fireEvent.click(screen.getByRole('button', { name: 'Close Agent Desk' }));
    expect(onCloseTabId).toHaveBeenCalledWith('surface:desk-1');

    // Switching core tab works in 1 click.
    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }));
    expect(onOpenCoreTab).toHaveBeenCalledWith('plan');
  });

  it('renders Markdown in run summary and shows a calm empty note when run diff is unavailable', () => {
    setQuery('/v1/plugins/agents/sessions/s1/runs/run-md', {
      data: {
        run: {
          runId: 'run-md',
          task: 'Open preview',
          status: 'completed',
          summary: 'Opened `http://localhost:3040/p/agent` (**KB Labs Studio**).',
          startedAt: '2027-01-01T00:00:00Z',
          completedAt: '2027-01-01T00:01:00Z',
        },
        events: [],
      },
    });
    setQuery('/v1/plugins/agents/run/run-md/diff', {
      data: {
        available: false,
        workspaceId: null,
        baseCommit: null,
        changedFiles: [],
        diff: '',
      },
    });

    render(
      <MemoryRouter>
        <RightInspector
          sessionId="s1"
          activeTab="runs"
          selectedRunId="run-md"
          onSelectTab={vi.fn()}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );

    const strong = screen.getByText('KB Labs Studio');
    expect(strong.tagName).toBe('STRONG');
    expect(screen.queryByText(/\*\*KB Labs Studio\*\*/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Workspace diff' }));
    expect(screen.getByText('No file changes were recorded in this run.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry workspace diff' })).toBeNull();
  });

  it('renders calm unavailable messages for unknown cache and all-null run usage, and compact em-dash for partial usage', () => {
    setQuery('/v1/plugins/agents/sessions/s-empty/context', {
      data: {
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 200 }],
        totalTokens: 200,
        modelWindowTokens: 128000,
        cache: { status: 'unknown' },
      },
    });
    setQuery('/v1/plugins/agents/sessions/s-empty/usage', {
      data: {
        categories: {
          main: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
          child: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
          safety: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
          compaction: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
        },
        totals: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
      },
    });

    const { rerender } = render(
      <RightInspector
        sessionId="s-empty"
        activeTab="context"
        supportsCompaction={false}
        runnerLabel="Antigravity (AGY)"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('Provider cache statistics unavailable.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cache details' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Run usage' }));
    expect(screen.getByText('Token usage and cost are not reported by Antigravity (AGY).')).toBeInTheDocument();
    expect(screen.queryByText(/Unknown/)).toBeNull();

    setQuery('/v1/plugins/agents/sessions/s-partial/context', {
      data: {
        sources: [{ kind: 'chat', name: 'Conversation', tokens: 200 }],
        totalTokens: 200,
        modelWindowTokens: 128000,
        cache: { status: 'reported', inputTokens: 200, cachedTokens: 80 },
      },
    });
    setQuery('/v1/plugins/agents/sessions/s-partial/usage', {
      data: {
        categories: {
          main: { inputTokens: 120, outputTokens: 40, cachedTokens: null, costUsd: null },
          child: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
          safety: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
          compaction: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null },
        },
        totals: { inputTokens: 120, outputTokens: 40, cachedTokens: null, costUsd: null },
      },
    });

    rerender(
      <RightInspector
        sessionId="s-partial"
        activeTab="context"
        supportsCompaction={false}
        runnerLabel="Codex CLI"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Cache details' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run usage' }));
    expect(screen.getByText('Main execution · 120 input · 40 output · —')).toBeInTheDocument();
    expect(screen.queryByText(/Child tasks/)).toBeNull();
    expect(screen.queryByText(/Safety checks/)).toBeNull();
    expect(screen.queryByText(/Compaction/)).toBeNull();
    expect(screen.getByText(/Total · 120 input · 40 output · —/)).toBeInTheDocument();
  });
});
