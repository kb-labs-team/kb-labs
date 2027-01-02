// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey, writeDraft } from '../../chat-workspace';
import { ChatList } from '../../components/ChatList';
import { ConversationView } from '../../components/ConversationView';
import { PlanApprovalCard } from '../../components/PlanApprovalCard';
import AgentsPage from '../../pages/AgentsPage';
import type { TaskPlan, Turn } from '../../../contracts/index.js';

const data = new Map<string, unknown>();
const queriedUrls: string[] = [];
const mutate = vi.fn<(method: string, url: string, input: unknown) => Promise<unknown>>();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/studio')>()),
  useProjectScope: () => 'project-a',
  useNavigation: () => ({ navigate: vi.fn() }),
  useNotification: () => ({ info: vi.fn() }),
  useData: (url: string, options?: { enabled?: boolean }) => {
    if (options?.enabled !== false && url) {
      queriedUrls.push(url);
    }
    return {
      data: data.get(url),
      isLoading: false,
      isFetching: false,
      isError: false,
      refetch: async () => ({ data: data.get(url), isError: false }),
    };
  },
  useMutateData: (path: string | ((input: unknown) => string), options: string | { method: string; mapBody?: (input: unknown) => unknown }) => ({
    isLoading: false,
    mutateAsync: (input: unknown) => {
      const method = typeof options === 'string' ? options : options.method;
      const resolvedPath = typeof path === 'string' ? path : path(input);
      const body = typeof options === 'object' && options.mapBody ? options.mapBody(input) : input;
      return mutate(method, resolvedPath, body);
    },
  }),
  useWebSocket: () => ({ status: 'connected' }),
}));

beforeEach(() => {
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
  queriedUrls.length = 0;
  mutate.mockReset();
  localStorage.clear();
  writeDraft(draftKey('project-a', null), { text: '', attachments: [], contextRefs: [] });
  data.set('/v1/plugins/agents/sessions?limit=1000', { sessions: [] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M4 Studio UI (S-509.1–S-509.5)', () => {
  // case: S-509.1
  it('uploads binary PNG out-of-band without blocking send and renders user-turn attachment preview', async () => {
    const pngId = 'att_0123456789abcdef01234567';
    mutate.mockImplementation(async (_method, url) => {
      if (url === '/v1/plugins/agents/attachments') {
        return {
          attachment: {
            id: pngId,
            name: 'shot.png',
            mimeType: 'image/png',
            kind: 'image',
            sizeBytes: 16,
            sha256: 'abc',
          },
        };
      }
      if (url === '/v1/plugins/agents/run') {
        return {
          runId: 'run-1',
          sessionId: 'chat-1',
          eventsPath: '/v1/ws/plugins/agents/session/chat-1',
          status: 'started',
          startedAt: new Date().toISOString(),
          userTurn: {
            id: 'turn-1',
            type: 'user',
            sequence: 1,
            startedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            status: 'completed',
            steps: [{ id: 's1', type: 'text', timestamp: new Date().toISOString(), role: 'user', content: 'Look at this' }],
            metadata: {
              agentId: 'user',
              attachments: [{ id: pngId, name: 'shot.png', mimeType: 'image/png', kind: 'image', sizeBytes: 16, sha256: 'abc' }],
            },
          },
        };
      }
      return {};
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/p/agent']}>
        <AgentsPage />
      </MemoryRouter>,
    );
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'shot.png', { type: 'image/png' });
    fireEvent.change(fileInput, { target: { files: [png] } });

    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(
        'POST',
        '/v1/plugins/agents/attachments',
        expect.objectContaining({ name: 'shot.png', mimeType: 'image/png' }),
      );
    });
    expect(screen.queryByText(/Image input is unavailable/i)).not.toBeInTheDocument();

    // User-turn chip preview opens modal with fetched image.
    data.set(`/v1/plugins/agents/attachments/${pngId}`, {
      attachment: {
        id: pngId,
        name: 'shot.png',
        mimeType: 'image/png',
        kind: 'image',
        sizeBytes: 16,
        sha256: 'abc',
        contentBase64: 'iVBORw0KGgo=',
      },
    });
    const turnWithAtt: Turn = {
      id: 'u-att',
      type: 'user',
      sequence: 1,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [{ id: 's1', type: 'text', timestamp: new Date().toISOString(), role: 'user', content: 'Inspect screenshot' }],
      metadata: {
        agentId: 'user',
        attachments: [{ id: pngId, name: 'shot.png', mimeType: 'image/png', kind: 'image', sizeBytes: 16, sha256: 'abc' }],
      },
    };
    const previewView = render(<ConversationView turns={[turnWithAtt]} sessionId="chat-1" />);
    const chip = previewView.container.querySelector('button[class*="turnAttachmentChip"]') as HTMLButtonElement;
    expect(chip).not.toBeNull();
    fireEvent.click(chip);
    expect(await screen.findByRole('img', { name: 'shot.png' })).toBeInTheDocument();
  });

  // case: S-509.2
  it('opens @-mention listbox on typing @, selects via keyboard Enter, and renders removable chip', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    data.set('/v1/plugins/agents/workspace/mentions?q=log', {
      items: [
        { kind: 'file', value: 'src/login.ts', label: 'src/login.ts' },
        { kind: 'git', value: 'diff', label: 'git:diff', description: 'Current working-tree git diff' },
      ],
      truncated: false,
    });

    render(
      <MemoryRouter initialEntries={['/p/agent']}>
        <AgentsPage />
      </MemoryRouter>,
    );
    const box = screen.getByPlaceholderText(/^Message the agent/);
    fireEvent.change(box, { target: { value: 'Check @log' } });
    vi.advanceTimersByTime(180);

    const listbox = await screen.findByRole('listbox', { name: /Context mentions/i });
    expect(listbox).toBeInTheDocument();
    fireEvent.keyDown(box, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('@src/login.ts')).toBeInTheDocument();
    });
  });

  // case: S-509.3
  it('supports inline Edit & Rerun on user turns with Cmd+Enter submit and Esc cancel', async () => {
    const onEditRerun = vi.fn().mockResolvedValue(undefined);
    const userTurn: Turn = {
      id: 'turn-u1',
      type: 'user',
      sequence: 1,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      steps: [{ id: 's1', type: 'text', timestamp: new Date().toISOString(), role: 'user', content: 'Old prompt' }],
      metadata: { agentId: 'user' },
    };

    render(
      <ConversationView
        turns={[userTurn]}
        sessionId="chat-1"
        canEditTurns
        onEditRerunTurn={onEditRerun}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Edit & Rerun/i }));
    const editor = screen.getByRole('textbox', { name: /Edit message/i });
    expect(editor).toHaveValue('Old prompt');
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: /Edit message/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Edit & Rerun/i }));
    const editor2 = screen.getByRole('textbox', { name: /Edit message/i });
    fireEvent.change(editor2, { target: { value: 'Updated prompt' } });
    fireEvent.keyDown(editor2, { key: 'Enter', metaKey: true });

    await waitFor(() => {
      expect(onEditRerun).toHaveBeenCalledWith(userTurn, 'Updated prompt');
    });
  });

  // case: S-509.4
  it('approves & runs in one click and sends inline revision feedback from PlanApprovalCard', async () => {
    const onStarted = vi.fn();
    const onChanged = vi.fn();
    const plan: TaskPlan = {
      id: 'plan-1',
      sessionId: 'chat-1',
      task: 'Implement search',
      mode: 'plan',
      complexity: 'medium',
      status: 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phases: [],
      markdown: '## Plan',
    };
    mutate.mockResolvedValue({ runId: 'run-plan-1', sessionId: 'chat-1', planId: 'plan-1', revision: 'rev-1', eventsPath: '/ws' });

    render(
      <PlanApprovalCard
        sessionId="chat-1"
        plan={plan}
        revision="rev-1"
        disabled={false}
        access="auto"
        model={{ tier: 'auto', effort: 'default' }}
        onStarted={onStarted}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Approve & Run/i }));
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(
        'POST',
        '/v1/plugins/agents/sessions/chat-1/plan/approve-and-execute',
        expect.objectContaining({ revision: 'rev-1', toolPolicy: { mode: 'auto' } }),
      );
      expect(onStarted).toHaveBeenCalledWith('run-plan-1');
    });

    fireEvent.click(screen.getByRole('button', { name: /Request changes/i }));
    const fbInput = screen.getByRole('textbox', { name: /Plan revision feedback/i });
    fireEvent.change(fbInput, { target: { value: 'Add secret redaction' } });
    fireEvent.click(screen.getByRole('button', { name: /Send feedback/i }));

    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(
        'POST',
        '/v1/plugins/agents/sessions/chat-1/plan/feedback',
        expect.objectContaining({ revision: 'rev-1', feedback: 'Add secret redaction' }),
      );
    });
  });

  // case: S-509.5
  it('debounces server-side search in ChatList and highlights matches safely without raw HTML injection', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const searchUrl = '/v1/plugins/agents/sessions/search?q=phoenix&archived=false&limit=30';
    data.set(searchUrl, {
      query: 'phoenix',
      total: 1,
      truncated: false,
      matches: [
        {
          sessionId: 'chat-phoenix',
          name: 'Phoenix rollout',
          task: 'Ship phoenix',
          archived: false,
          pinned: false,
          lastActivityAt: new Date().toISOString(),
          matchField: 'message',
          matchSnippet: 'Found phoenix <script>alert(1)</script> in logs',
          turnId: 't-1',
          score: 40,
        },
      ],
    });
    const onSelect = vi.fn();

    render(
      <ChatList
        selected={null}
        settingsSelected={false}
        onSelect={onSelect}
        onNew={vi.fn()}
        onSettings={vi.fn()}
      />,
    );

    const searchInput = screen.getByRole('textbox', { name: /Search chats/i });
    fireEvent.change(searchInput, { target: { value: 'phoenix' } });
    vi.advanceTimersByTime(260);

    const mark = await screen.findByText('phoenix', { selector: 'mark' });
    expect(mark).toBeInTheDocument();
    // Script tag MUST render as inert escaped text, never as a <script> element.
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByText(/<script>alert\(1\)<\/script>/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Phoenix rollout/i }));
    expect(onSelect).toHaveBeenCalledWith('chat-phoenix');
  });
});
