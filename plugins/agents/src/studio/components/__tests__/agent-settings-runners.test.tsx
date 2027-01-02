// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioSystemHostProvider, type StudioSystemBridge, type StudioSurfaceDescriptor } from '@kb-labs/sdk/studio';
import { AgentProjectSettings } from '../AgentProjectSettings';
import { RightInspector } from '../RightInspector';
import type { AgentHarnessState, BackendDescriptorDto } from '../../hooks/useAgentHarness';

const mockNavigate = vi.fn();
const dataMap = new Map<string, unknown>();

vi.mock('react-router-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mockNavigate,
}));

vi.mock('@kb-labs/sdk/studio', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk/studio')>(),
  useProjectScope: () => 'project-a',
  useData: (url: string) => ({
    data: dataMap.get(url),
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useMutateData: () => ({ mutateAsync: vi.fn(), isLoading: false }),
}));

const nativeRunner: BackendDescriptorDto = {
  id: 'native',
  label: 'KB Labs Native',
  kind: 'native',
  implemented: true,
  localOnly: false,
  available: true,
  enabled: true,
};

const codexRunner: BackendDescriptorDto = {
  id: 'codex',
  label: 'Codex CLI',
  kind: 'cli',
  implemented: true,
  localOnly: true,
  available: true,
  enabled: true,
  supportsModelSelection: true,
  supportsEffortSelection: true,
  defaultModel: 'gpt-5-codex',
  defaultEffort: 'medium',
  models: [
    { id: 'gpt-5-codex', label: 'GPT-5 Codex', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
  ],
};

function makeHarness(overrides: Partial<AgentHarnessState> = {}): AgentHarnessState {
  return {
    backendsQuery: {
      data: { securedMode: false, backends: [nativeRunner, codexRunner] },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    } as unknown as AgentHarnessState['backendsQuery'],
    securedMode: false,
    availableRunners: [nativeRunner, codexRunner],
    detectedCliHarness: codexRunner,
    effectiveDefaultBackend: 'native',
    persistedDefaultModel: undefined,
    persistedDefaultEffort: undefined,
    showOnboardingCard: false,
    onboardingDismissed: false,
    verifyState: null,
    verifyByBackend: {},
    isVerifying: false,
    verifyingBackendId: null,
    settingsError: null,
    verifyBackend: vi.fn(async () => null),
    chooseDefaultBackend: vi.fn(async () => undefined),
    chooseBackendPreferences: vi.fn(async () => undefined),
    dismissLater: vi.fn(),
    dismissPermanently: vi.fn(async () => undefined),
    resetOnboarding: vi.fn(async () => true),
    refetchSettings: vi.fn(async () => undefined),
    getRunnerCapabilities: (id) => [nativeRunner, codexRunner].find((r) => r.id === id),
    ...overrides,
  };
}

function makeWorkspaceContext(overrides: Partial<{
  data: { mcpServers: Array<{ id: string; name: string; enabled: boolean }> };
  isLoading: boolean;
  isError: boolean;
}> = {}) {
  return {
    data: {
      git: { branch: 'main', dirtyFiles: 0 },
      instructionsCount: 1,
      enabledSkillsCount: 2,
      mcpServers: [{ id: 'kb-labs', name: 'kb-labs', enabled: true }],
      llmReady: true,
      defaultBackend: 'native',
      ...overrides.data,
    },
    isLoading: overrides.isLoading ?? false,
    isError: overrides.isError ?? false,
    refetch: vi.fn(),
  };
}

describe('AgentProjectSettings Runners & Instructions overhaul (S-492.12, S-374.1)', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    dataMap.clear();
    dataMap.set('/v1/plugins/agents/settings/instructions', { files: [{ path: 'AGENTS.md', tokenEstimate: 120 }] });
  });

  afterEach(() => {
    cleanup();
  });

  it('verifies CLI runner without changing default, and persists default only on explicit action', () => {
    const harness = makeHarness();
    render(
      <MemoryRouter>
        <AgentProjectSettings
          onBack={vi.fn()}
          section="runners"
          onSection={vi.fn()}
          harness={harness}
          workspaceContext={makeWorkspaceContext()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect(harness.verifyBackend).toHaveBeenCalledWith('codex', { connectOnReady: false });
    expect(harness.chooseDefaultBackend).not.toHaveBeenCalled();
    expect(harness.chooseBackendPreferences).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Use as default' }));
    expect(harness.chooseBackendPreferences).toHaveBeenCalledWith({
      defaultBackend: 'codex',
      defaultModel: 'gpt-5-codex',
      defaultEffort: 'medium',
    });
  });

  it('allows resetting dismissed onboarding without changing defaults', () => {
    const harness = makeHarness({ onboardingDismissed: true, effectiveDefaultBackend: 'codex' });
    render(
      <MemoryRouter>
        <AgentProjectSettings
          onBack={vi.fn()}
          section="runners"
          onSection={vi.fn()}
          harness={harness}
          workspaceContext={makeWorkspaceContext()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Show again' }));
    expect(harness.resetOnboarding).toHaveBeenCalled();
    expect(harness.chooseDefaultBackend).not.toHaveBeenCalled();
  });

  it('fails closed in secured mode and hides local CLI controls', () => {
    const harness = makeHarness({
      securedMode: true,
      availableRunners: [nativeRunner],
      detectedCliHarness: null,
      effectiveDefaultBackend: 'native',
      backendsQuery: {
        data: { securedMode: true, backends: [nativeRunner, codexRunner] },
        isLoading: false,
        isError: false,
        error: null,
        refetch: vi.fn(),
      } as unknown as AgentHarnessState['backendsQuery'],
    });
    render(
      <MemoryRouter>
        <AgentProjectSettings
          onBack={vi.fn()}
          section="runners"
          onSection={vi.fn()}
          harness={harness}
          workspaceContext={makeWorkspaceContext()}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/Local CLI runners are disabled in secured mode/i)).toBeInTheDocument();
    expect(screen.queryByText('Codex CLI')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Verify' })).toBeNull();
  });

  it('surfaces conflict alert and routes personal & platform MCP through useStudioSystem', () => {
    const harness = makeHarness({ settingsError: 'KB_CONFIG_CONFLICT' });
    const open = vi.fn(() => ({ opened: true, mode: 'navigate' as const }));
    const bridge: StudioSystemBridge = { canOpen: () => true, open };
    render(
      <MemoryRouter>
        <StudioSystemHostProvider bridge={bridge}>
          <AgentProjectSettings
            onBack={vi.fn()}
            section="runners"
            onSection={vi.fn()}
            harness={harness}
            workspaceContext={makeWorkspaceContext()}
          />
        </StudioSystemHostProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText(/Settings changed elsewhere/i)).toBeInTheDocument();
    expect(screen.getByText('Available MCP servers')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Personal MCP servers/i }));
    expect(open).toHaveBeenCalledWith({ kind: 'account.connections', tab: 'servers' }, { presentation: 'navigate' });
    fireEvent.click(screen.getByRole('button', { name: /Platform MCP/i }));
    expect(open).toHaveBeenCalledWith({ kind: 'admin.mcp' }, { presentation: 'navigate' });
  });

  it('hides Platform MCP link for non-admin users and opens external MCP connect drawer in-place', () => {
    const codexNoInject: BackendDescriptorDto = { ...codexRunner, supportsMcpInjection: false };
    const open = vi.fn(() => ({ opened: true, mode: 'drawer' as const }));
    const bridge: StudioSystemBridge = {
      canOpen: (target) => target.kind === 'account.connections',
      open,
    };
    const harness = makeHarness({
      availableRunners: [nativeRunner, codexNoInject],
      effectiveDefaultBackend: 'codex',
      backendsQuery: {
        data: { securedMode: false, backends: [nativeRunner, codexNoInject] },
        isLoading: false,
        isError: false,
        error: null,
        refetch: vi.fn(),
      } as unknown as AgentHarnessState['backendsQuery'],
      getRunnerCapabilities: (id) => [nativeRunner, codexNoInject].find((r) => r.id === id),
    });
    render(
      <MemoryRouter>
        <StudioSystemHostProvider bridge={bridge}>
          <AgentProjectSettings
            onBack={vi.fn()}
            section="runners"
            onSection={vi.fn()}
            harness={harness}
            workspaceContext={makeWorkspaceContext()}
          />
        </StudioSystemHostProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: /Platform MCP/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Connect KB Labs MCP to Codex CLI/i }));
    expect(open).toHaveBeenCalledWith(
      { kind: 'account.connections', tab: 'connect', client: 'codex' },
      { presentation: 'drawer' },
    );
  });

  it('shows distinct preview button label in Instructions tab', () => {
    render(
      <MemoryRouter>
        <AgentProjectSettings
          onBack={vi.fn()}
          section="instructions"
          onSection={vi.fn()}
          harness={makeHarness()}
          workspaceContext={makeWorkspaceContext()}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('heading', { name: 'Effective instructions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview effective' })).toBeInTheDocument();
  });
});

describe('RightInspector surface attention indicators (S-495.9)', () => {
  afterEach(() => {
    cleanup();
  });

  const surfaceA: StudioSurfaceDescriptor = {
    schema: 'kb.studio-surface/1',
    provider: 'plugin',
    ownerId: '@kb-labs/agent-desk',
    surfaceId: 'session-card',
    instanceId: 'br_a',
    placement: 'both',
    propsVersion: 1,
    props: { sessionId: 'br_a' },
    fallback: { title: 'Desk A' },
  };

  it('renders localized attention dot on widget tabs and clears on unmount/switch', () => {
    const onAttentionChange = vi.fn();
    const { rerender, unmount } = render(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        surfaces={[surfaceA]}
        activeSurfaceId="br_a"
        surfaceAttention={{ br_a: 'needs_approval' }}
        onSurfaceAttentionChange={onAttentionChange}
      />,
    );

    expect(screen.getByRole('status', { name: 'Approval needed' })).toBeInTheDocument();

    rerender(
      <RightInspector
        sessionId="s1"
        activeTab="changes"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        surfaces={[surfaceA]}
        activeSurfaceId={null}
        surfaceAttention={{}}
        onSurfaceAttentionChange={onAttentionChange}
      />,
    );

    expect(onAttentionChange).toHaveBeenCalledWith('br_a', 'idle');
    unmount();
  });
});
