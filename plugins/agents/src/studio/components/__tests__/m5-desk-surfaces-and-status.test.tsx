// @vitest-environment jsdom
import React, { useRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioSurfaceHostProvider, type StudioSurfaceDescriptor, type StudioSurfaceHostBridge } from '@kb-labs/sdk/studio';
import { draftKey, readDraft, writeDraft } from '../../chat-workspace';
import { ChatStatusBar } from '../ChatStatusBar';
import { ConversationView } from '../ConversationView';
import { RightInspector } from '../RightInspector';
import AgentsPage from '../../pages/AgentsPage';
import type { Turn } from '../../../contracts/index.js';

const data = new Map<string, unknown>();
const mutate = vi.fn<(method: string, url: string, input: unknown) => Promise<unknown>>();
let currentProjectScope = 'project-a';

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/studio')>()),
  useProjectScope: () => currentProjectScope,
  useNavigation: () => ({ navigate: vi.fn() }),
  useNotification: () => ({ info: vi.fn() }),
  useData: (url: string) => ({
    data: data.get(url),
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: async () => ({ data: data.get(url), isError: false }),
  }),
  useMutateData: (path: string | ((input: unknown) => string), options: string | { method: string; mapBody?: (input: unknown) => unknown }) => ({
    isLoading: false,
    mutateAsync: (input: unknown) => {
      const method = typeof options === 'string' ? options : options.method;
      const resolvedPath = typeof path === 'string' ? path : path(input);
      const body = typeof options === 'object' && options.mapBody ? options.mapBody(input) : input;
      return mutate(method, resolvedPath, body);
    },
  }),
  useWebSocket: () => ({ status: 'connected', connect: vi.fn() }),
}));

const deskSurface = (overrides: Partial<StudioSurfaceDescriptor> = {}): StudioSurfaceDescriptor => ({
  schema: 'kb.studio-surface/1',
  instanceId: 'agent-desk:br_1',
  provider: 'plugin',
  ownerId: '@kb-labs/agent-desk',
  surfaceId: 'session-card',
  propsVersion: 1,
  placement: 'inline',
  props: {},
  fallback: {
    title: 'Desk preview',
    summary: 'Browser session',
    destination: '/p/agent-desk/sessions/br_1',
  },
  ...overrides,
});

beforeEach(() => {
  currentProjectScope = 'project-a';
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  data.clear();
  mutate.mockReset();
  localStorage.clear();
  writeDraft(draftKey('project-a', 'chat-1'), { text: '', attachments: [], contextRefs: [] });
  writeDraft(draftKey('project-b', 'chat-1'), { text: '', attachments: [], contextRefs: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M5 Desk Surfaces, Lifecycle, and Active Chat Status Bar (S-510)', () => {
  // case: S-510.1
  it('pins element from inline surface without auto-sending, refreshes duplicate metadata in-place, caps at 10 without render-phase warnings, isolates projects, and submits sanitized contextRefs', async () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const surface = deskSurface();
    const turnWithSurface: Turn = {
      id: 'turn-assistant-1',
      type: 'assistant',
      sequence: 1,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [
        {
          id: 'tool-1',
          type: 'tool_use',
          timestamp: new Date().toISOString(),
          toolName: 'agent-desk:open',
          input: {},
          status: 'done',
          success: true,
          metadata: { surfaces: [surface] },
        },
      ],
      metadata: { agentId: 'orchestrator' },
    };

    data.set('/v1/plugins/agents/sessions?limit=1000', {
      sessions: [{ id: 'chat-1', task: 'Inspect UI', status: 'completed', updatedAt: new Date().toISOString() }],
    });
    data.set('/v1/plugins/agents/sessions/chat-1/turns', { turns: [turnWithSurface], total: 1 });
    mutate.mockResolvedValue({
      runId: 'run-new',
      sessionId: 'chat-1',
      eventsPath: '/v1/ws/plugins/agents/session/chat-1',
      status: 'started',
      startedAt: new Date().toISOString(),
      userTurn: {
        id: 'turn-u2',
        type: 'user',
        sequence: 2,
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        status: 'completed',
        steps: [{ id: 's2', type: 'text', timestamp: new Date().toISOString(), role: 'user', content: 'Review button' }],
        metadata: { agentId: 'user' },
      },
    });

    const { rerender } = render(
      <StudioSurfaceHostProvider
        renderSurface={({ bridge }) => (
          <div>
            <button
              type="button"
              onClick={() => bridge?.pinContext?.({
                id: 'el-1',
                label: 'Submit button',
                kind: 'element',
                selector: 'button.submit',
                sourceUrl: 'https://user:pass@localhost:3040/p/agent?tok=1#frag',
                bounds: '120×36',
              })}
            >
              Pin element
            </button>
            <button
              type="button"
              onClick={() => bridge?.pinContext?.({
                id: 'el-1',
                label: 'Submit button updated',
                kind: 'element',
                selector: 'button.submit-v2',
                sourceUrl: '/%2e%2e/etc/passwd',
                bounds: '140×40',
              })}
            >
              Repin element
            </button>
            <button
              type="button"
              onClick={() => {
                for (let i = 0; i < 12; i++) {
                  bridge?.pinContext?.({
                    id: `bulk-${i}`,
                    label: `Item ${i}`,
                    kind: 'element',
                    selector: `.item-${i}`,
                  });
                }
              }}
            >
              Pin 12 items
            </button>
          </div>
        )}
      >
        <MemoryRouter initialEntries={['/p/agent?session=chat-1']}>
          <AgentsPage />
        </MemoryRouter>
      </StudioSurfaceHostProvider>,
    );

    const pinBtn = await screen.findByRole('button', { name: 'Pin element' });
    fireEvent.click(pinBtn);
    expect(mutate).not.toHaveBeenCalled();
    expect(await screen.findAllByText('@Submit button')).toHaveLength(1);

    // Re-pinning same id refreshes metadata in-place and drops unsafe percent-encoded traversal URL.
    fireEvent.click(screen.getByRole('button', { name: 'Repin element' }));
    expect(await screen.findAllByText('@Submit button updated')).toHaveLength(1);
    expect(screen.queryByText('@Submit button')).not.toBeInTheDocument();

    // Switching projectId MUST NOT overwrite project-b draft with project-a pinned refs.
    currentProjectScope = 'project-b';
    rerender(
      <StudioSurfaceHostProvider renderSurface={() => <div />}>
        <MemoryRouter initialEntries={['/p/agent?session=chat-1']}>
          <AgentsPage />
        </MemoryRouter>
      </StudioSurfaceHostProvider>,
    );
    await waitFor(() => {
      expect(readDraft(draftKey('project-b', 'chat-1')).contextRefs).toHaveLength(0);
    });
    expect(screen.queryByText('@Submit button updated')).not.toBeInTheDocument();

    // Switch back to project-a, burst pin 12 items, confirm cap-10 and NO render-phase console error.
    currentProjectScope = 'project-a';
    rerender(
      <StudioSurfaceHostProvider
        renderSurface={({ bridge }) => (
          <button
            type="button"
            onClick={() => {
              for (let i = 0; i < 12; i++) {
                bridge?.pinContext?.({
                  id: `bulk-${i}`,
                  label: `Item ${i}`,
                  kind: 'element',
                  selector: `.item-${i}`,
                });
              }
            }}
          >
            Pin 12 items
          </button>
        )}
      >
        <MemoryRouter initialEntries={['/p/agent?session=chat-1']}>
          <AgentsPage />
        </MemoryRouter>
      </StudioSurfaceHostProvider>,
    );
    const burstBtn = await screen.findByRole('button', { name: 'Pin 12 items' });
    fireEvent.click(burstBtn);
    await waitFor(() => {
      expect(screen.getByText('@Item 8')).toBeInTheDocument();
    });
    expect(screen.queryByText('@Item 9')).not.toBeInTheDocument();
    const renderPhaseErrors = consoleErr.mock.calls.filter((args) =>
      String(args[0]).includes('Cannot update a component'),
    );
    expect(renderPhaseErrors).toHaveLength(0);

    // Submitting sends sanitized element contextRefs (without unsafe traversal URL).
    const textarea = document.querySelector('textarea[data-agent-composer="true"]') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Review button' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith('POST', '/v1/plugins/agents/run', expect.objectContaining({
        contextRefs: expect.arrayContaining([
          expect.objectContaining({
            kind: 'element',
            value: 'el-1',
            label: 'Submit button updated',
            selector: 'button.submit-v2',
          }),
        ]),
      }));
    });
    const sentBody = mutate.mock.calls[0]?.[2] as { contextRefs?: Array<{ value: string; sourceUrl?: string }> };
    expect(sentBody.contextRefs?.find((r) => r.value === 'el-1')?.sourceUrl).toBeUndefined();

    // User turn with persisted element ref renders tooltip with selector & page.
    const userTurn: Turn = {
      id: 'turn-user-1',
      type: 'user',
      sequence: 2,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [{ id: 's-u', type: 'text', timestamp: new Date().toISOString(), role: 'user', content: 'Check button' }],
      metadata: {
        agentId: 'user',
        contextRefs: [
          {
            kind: 'element',
            value: 'el-1',
            label: 'Submit button',
            selector: 'button.submit',
            sourceUrl: 'https://localhost:3040/p/agent',
            bounds: '120×36',
          },
        ],
      },
    };
    render(<ConversationView turns={[userTurn]} />);
    const persisted = screen.getAllByText('@Submit button').at(-1);
    expect(persisted?.closest('[title]')).toHaveAttribute('title', 'button.submit · https://localhost:3040/p/agent · 120×36');
    consoleErr.mockRestore();
  });

  // case: S-510.2
  // case: S-510.3
  it('supports end-to-end surface lifecycle, Reload resetting error to Active, Close, and 1-click reopen from ChatStatusBar in AgentsPage', async () => {
    const surface = deskSurface();
    const mountCount = { value: 0 };

    function InspectorSurface({ bridge, placement }: { bridge?: StudioSurfaceHostBridge; placement?: string }) {
      const counted = useRef(false);
      if (placement === 'inspector' && !counted.current) {
        counted.current = true;
        mountCount.value += 1;
      }
      if (placement === 'inline') {
        return (
          <button type="button" onClick={() => bridge?.openInspector?.(surface)}>
            Open in inspector
          </button>
        );
      }
      return (
        <div>
          <span data-testid="inspector-mount-count">{mountCount.value}</span>
          <button type="button" onClick={() => bridge?.onLifecycleChange?.('error')}>Emit error</button>
        </div>
      );
    }

    const turnWithSurface: Turn = {
      id: 'turn-assistant-life',
      type: 'assistant',
      sequence: 1,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [
        {
          id: 'tool-life',
          type: 'tool_use',
          timestamp: new Date().toISOString(),
          toolName: 'agent-desk:open',
          input: {},
          status: 'done',
          success: true,
          metadata: { surfaces: [surface] },
        },
      ],
      metadata: { agentId: 'orchestrator' },
    };

    data.set('/v1/plugins/agents/sessions?limit=1000', {
      sessions: [{ id: 'chat-1', task: 'Lifecycle test', status: 'completed', updatedAt: new Date().toISOString() }],
    });
    data.set('/v1/plugins/agents/sessions/chat-1/turns', { turns: [turnWithSurface], total: 1 });

    render(
      <StudioSurfaceHostProvider renderSurface={({ bridge, placement }) => <InspectorSurface bridge={bridge} placement={placement} />}>
        <MemoryRouter initialEntries={['/p/agent?session=chat-1']}>
          <AgentsPage />
        </MemoryRouter>
      </StudioSurfaceHostProvider>,
    );

    // Open surface in RightInspector.
    fireEvent.click(await screen.findByRole('button', { name: 'Open in inspector' }));
    const toolbar = await screen.findByTestId('surface-lifecycle-toolbar');
    expect(toolbar).toHaveTextContent('Active');
    expect(screen.getByTestId('inspector-mount-count')).toHaveTextContent('1');

    // Emit error lifecycle and verify Reload remounts AND resets error -> Active.
    fireEvent.click(screen.getByRole('button', { name: 'Emit error' }));
    expect(toolbar).toHaveTextContent('Error');
    fireEvent.click(screen.getByRole('button', { name: 'Reload surface' }));
    expect(await screen.findByTestId('inspector-mount-count')).toHaveTextContent('2');
    expect(toolbar).toHaveTextContent('Active');

    // Close surface tab, then reopen in 1 click via ChatStatusBar launcher pill.
    fireEvent.click(screen.getByRole('button', { name: 'Close surface' }));
    await waitFor(() => {
      expect(screen.queryByTestId('surface-lifecycle-toolbar')).not.toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open Desk preview (Active)' }));
    expect(await screen.findByTestId('surface-lifecycle-toolbar')).toBeInTheDocument();
  });

  // case: S-510.2
  it('gates unsafe destination links and renders ChatStatusBar honestly without onOpenChanges', () => {
    const unsafeSurface = deskSurface({
      instanceId: 'agent-desk:unsafe',
      fallback: {
        title: 'Unsafe preview',
        summary: 'Unsafe dest',
        destination: 'javascript:alert(1)',
      },
    });
    render(
      <StudioSurfaceHostProvider renderSurface={() => <div data-testid="unsafe-mounted">ok</div>}>
        <MemoryRouter>
          <RightInspector
            sessionId="chat-1"
            activeTab="changes"
            onSelectTab={vi.fn()}
            onClose={vi.fn()}
            tabs={[{ id: `surface:${unsafeSurface.instanceId}`, kind: 'surface', instanceId: unsafeSurface.instanceId, descriptor: unsafeSurface }]}
            activeTabId={`surface:${unsafeSurface.instanceId}`}
          />
          <ChatStatusBar
            branchLabel="worktree/m5"
            isWorktree
            surfaces={[unsafeSurface]}
            surfaceAttention={{}}
            surfaceLifecycle={{}}
            statusMessage="Run stopped"
            onOpenSurface={vi.fn()}
          />
        </MemoryRouter>
      </StudioSurfaceHostProvider>,
    );

    expect(screen.queryByRole('link', { name: 'Open full view' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Run stopped');
    // Worktree tooltip includes both Worktree label and branch name.
    expect(screen.getByText('worktree/m5').closest('[title]')).toHaveAttribute('title', 'Worktree · worktree/m5');
  });
});
