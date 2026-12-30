/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UpdatesPage } from '../updates-page';
import type { PlatformUpdatesStatus } from '@kb-labs/studio-data-client';

let mockStatus: PlatformUpdatesStatus;
let mockLoading = false;
let mockRestartOp: Record<string, unknown> | null = null;
let mockProbeHealth: (() => Promise<{ status: string; bootId?: string; platformVersion?: string }>) | undefined;
const mockApply = vi.fn(async () => ({
  operationId: 'upd_1',
  phase: 'staging',
  targetVersion: '3.0.0',
  installedVersion: '2.124.0',
  runningVersion: '2.124.0',
}));
const mockRestart = vi.fn(async () => ({
  operationId: 'rst_1',
  status: 'prepared',
  priorBootId: 'boot-1',
}));

vi.mock('@/providers/data-sources-provider', () => ({
  useDataSources: () => ({
    platform: {
      probeFreshHealth: mockProbeHealth,
    },
  }),
}));

vi.mock('@kb-labs/studio-data-client', async () => {
  const actual = await vi.importActual<typeof import('@kb-labs/studio-data-client')>('@kb-labs/studio-data-client');
  return {
    ...actual,
    usePlatformUpdates: () => ({
      data: mockStatus,
      isLoading: mockLoading,
      isError: false,
      refetch: vi.fn(),
    }),
    useCheckPlatformUpdates: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useApplyPlatformUpdate: () => ({ mutateAsync: mockApply, isPending: false }),
    useRestartHost: () => ({ mutateAsync: mockRestart, isPending: false }),
    useRestartOperation: () => ({ data: mockRestartOp }),
    useUpdateOperation: () => ({ data: null }),
  };
});

function renderPage(onReloadAssets?: () => void) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UpdatesPage onReloadAssets={onReloadAssets} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('UpdatesPage (ADR-0073 / S-474)', () => {
  beforeEach(() => {
    mockApply.mockClear();
    mockRestart.mockClear();
    mockLoading = false;
    mockRestartOp = null;
    mockProbeHealth = undefined;
  });

  // case: S-474.15
  it('shows loading skeleton without flashing up-to-date message', () => {
    mockLoading = true;
    renderPage();
    expect(screen.queryByTestId('updates-up-to-date-card')).toBeNull();
  });

  // case: S-474.9
  it('blocks update on incompatible required adapter and shows all 3 buckets', () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'local-managed',
      canSelfUpdate: true,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: {
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:v3',
        upgradeClass: 'breaking-migration',
        downloadBytes: 12 * 1024 * 1024,
        releaseNotes: [{ version: '3.0.0', notes: 'Major release notes', breaking: true }],
      },
      preflight: {
        compatible: [{ id: 'ok', name: 'OK Plugin', kind: 'plugin', version: '1.0.0' }],
        autoUpdatable: [{ id: 'agents', name: 'Agents', kind: 'plugin', fromVersion: '1.4.0', toVersion: '2.0.0' }],
        pausablePlugins: [{ id: 'clickup', name: 'ClickUp', version: '1.0.0', reason: 'requires platform ^2.0.0' }],
        blockingAdapters: [{ id: 'sqlite', name: 'SQLite', version: '1.0.0', reason: 'requires platform ^2.0.0' }],
      },
      pendingRestart: null,
      activeOperation: null,
    };
    renderPage();
    expect(screen.getByTestId('preflight-blocker-row').textContent).toContain('SQLite');
    expect(screen.getByTestId('preflight-pause-row').textContent).toContain('ClickUp');
    expect(screen.getByTestId('preflight-auto-row').textContent).toContain('Agents');
    expect((screen.getByRole('button', { name: 'Update to 3.0.0' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // case: S-474.9
  it('hard-blocks self-update with warning when pausable or auto-updatable plugins are present in PR #1', () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'local-managed',
      canSelfUpdate: true,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: {
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:v3-plugin-ops',
        upgradeClass: 'breaking-migration',
        releaseNotes: [{ version: '3.0.0', notes: 'Major release', breaking: true }],
      },
      preflight: {
        compatible: [],
        autoUpdatable: [{ id: 'agents', name: 'Agents', kind: 'plugin', fromVersion: '1.4.0', toVersion: '2.0.0' }],
        pausablePlugins: [{ id: 'clickup', name: 'ClickUp', version: '1.0.0', reason: 'requires platform ^2.0.0' }],
        blockingAdapters: [],
      },
      pendingRestart: null,
      activeOperation: null,
    };
    renderPage();
    expect(screen.getByText('Self-update unavailable for affected plugins')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Update to 3.0.0' }) as HTMLButtonElement).disabled).toBe(true);
  });

  // case: S-474.9
  it('gates major update apply behind acknowledgement checkbox in a single confirm modal', async () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'local-managed',
      canSelfUpdate: true,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: {
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:v3-clean',
        upgradeClass: 'breaking-migration',
        releaseNotes: [{ version: '3.0.0', notes: 'Major release', breaking: true }],
      },
      preflight: {
        compatible: [{ id: 'ok', name: 'OK Plugin', kind: 'plugin', version: '1.0.0' }],
        autoUpdatable: [],
        pausablePlugins: [],
        blockingAdapters: [],
      },
      pendingRestart: null,
      activeOperation: null,
    };
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Update to 3.0.0' }));
    const ack = await screen.findByRole('checkbox');
    const confirmButtons = screen.getAllByRole('button', { name: 'Update to 3.0.0' });
    const modalConfirm = confirmButtons[confirmButtons.length - 1] as HTMLButtonElement;
    expect(modalConfirm.disabled).toBe(true);

    fireEvent.click(ack);
    expect(modalConfirm.disabled).toBe(false);
    fireEvent.click(modalConfirm);

    await waitFor(() => {
      expect(mockApply).toHaveBeenCalledWith({
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:v3-clean',
        pauseIncompatiblePlugins: [],
      });
    });
  });

  // case: S-474.5
  it('verifies runningVersion, bootId, and fresh health before reloading assets after restart', async () => {
    const onReloadAssets = vi.fn();
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'local-managed',
      canSelfUpdate: true,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: null,
      preflight: null,
      pendingRestart: null,
      activeOperation: null,
    };
    mockRestartOp = {
      operationId: 'rst_ok',
      status: 'succeeded',
      priorBootId: 'boot-1',
      newBootId: 'boot-2',
      targetVersion: '3.0.0',
      runningVersion: '3.0.0',
    };
    mockProbeHealth = vi.fn(async () => ({
      status: 'healthy',
      bootId: 'boot-2',
      platformVersion: '3.0.0',
    }));

    const { unmount } = renderPage(onReloadAssets);
    await waitFor(() => {
      expect(mockProbeHealth).toHaveBeenCalledTimes(1);
      expect(onReloadAssets).toHaveBeenCalledTimes(1);
    });
    unmount();

    // Mismatched platformVersion from fresh health probe MUST NOT reload and MUST surface error.
    onReloadAssets.mockClear();
    mockProbeHealth = vi.fn(async () => ({
      status: 'healthy',
      bootId: 'boot-2',
      platformVersion: '2.124.0',
    }));
    const mismatchVer = renderPage(onReloadAssets);
    await waitFor(() => {
      expect(screen.getByText(/KB_UPDATE_VERIFY_FAILED/)).toBeTruthy();
    });
    expect(onReloadAssets).not.toHaveBeenCalled();
    mismatchVer.unmount();

    // Missing platformVersion from fresh health probe MUST NOT reload.
    onReloadAssets.mockClear();
    mockProbeHealth = vi.fn(async () => ({
      status: 'healthy',
      bootId: 'boot-2',
    }));
    const missingVer = renderPage(onReloadAssets);
    await waitFor(() => {
      expect(screen.getByText(/KB_UPDATE_VERIFY_FAILED/)).toBeTruthy();
    });
    expect(onReloadAssets).not.toHaveBeenCalled();
    missingVer.unmount();

    // Mismatched bootId vs op.newBootId MUST NOT reload.
    onReloadAssets.mockClear();
    mockProbeHealth = vi.fn(async () => ({
      status: 'healthy',
      bootId: 'boot-unexpected',
      platformVersion: '3.0.0',
    }));
    const mismatchBoot = renderPage(onReloadAssets);
    await waitFor(() => {
      expect(screen.getByText(/KB_UPDATE_VERIFY_FAILED/)).toBeTruthy();
    });
    expect(onReloadAssets).not.toHaveBeenCalled();
    mismatchBoot.unmount();

    // Missing probeFreshHealth MUST NOT reload.
    onReloadAssets.mockClear();
    mockProbeHealth = undefined;
    const noProbe = renderPage(onReloadAssets);
    await waitFor(() => {
      expect(screen.getByText(/KB_UPDATE_VERIFY_FAILED/)).toBeTruthy();
    });
    expect(onReloadAssets).not.toHaveBeenCalled();
    noProbe.unmount();

    // Missing op.newBootId MUST NOT reload even if health probe looks good.
    onReloadAssets.mockClear();
    mockRestartOp = {
      operationId: 'rst_no_boot',
      status: 'succeeded',
      priorBootId: 'boot-1',
      targetVersion: '3.0.0',
      runningVersion: '3.0.0',
    };
    mockProbeHealth = vi.fn(async () => ({
      status: 'healthy',
      bootId: 'boot-2',
      platformVersion: '3.0.0',
    }));
    renderPage(onReloadAssets);
    await waitFor(() => {
      expect(screen.getByText(/KB_UPDATE_VERIFY_FAILED/)).toBeTruthy();
    });
    expect(onReloadAssets).not.toHaveBeenCalled();
  });

  // case: S-474.7
  it('shows copy command and omits apply button in container mode', () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'container',
      canSelfUpdate: false,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: {
        targetVersion: '2.125.0',
        channel: 'stable',
        catalogDigest: 'sha256:v2125',
        upgradeClass: 'drop-in',
        releaseNotes: [{ version: '2.125.0', notes: 'Bug fixes' }],
        operatorCommands: {
          local: 'kb-create update --platform-version 2.125.0',
          container: 'docker compose pull && docker compose up -d',
        },
      },
      preflight: { compatible: [], autoUpdatable: [], pausablePlugins: [], blockingAdapters: [] },
      pendingRestart: null,
      activeOperation: null,
    };
    renderPage();
    expect(screen.queryByRole('button', { name: 'Update to 2.125.0' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy command' })).toBeTruthy();
    expect(screen.getByText('docker compose pull && docker compose up -d')).toBeTruthy();
  });

  // case: S-474.6
  it('displays rolled-back and blocked cards honestly and never claims up-to-date when disabled or failing', () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'local-managed',
      canSelfUpdate: true,
      checkEnabled: false,
      checkedAt: null,
      lastSuccessfulCheckAt: null,
      lastError: null,
      availableUpdate: null,
      preflight: null,
      pendingRestart: null,
      activeOperation: {
        operationId: 'upd_9',
        phase: 'rolledBack',
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:x',
        failureReason: 'Readiness probe failed',
        startedAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:01:00Z',
      },
    };
    renderPage();
    expect(screen.getByTestId('updates-rolled-back-card').textContent).toContain('Readiness probe failed');
    expect(screen.getByTestId('updates-disabled-card')).toBeTruthy();
    expect(screen.queryByTestId('updates-up-to-date-card')).toBeNull();
  });

  // case: S-474.9
  it('collapses overflow blocking adapters beyond 5 into an accordion showing 3 inline', () => {
    mockStatus = {
      currentVersion: '2.124.0',
      channel: 'stable',
      deploymentMode: 'container',
      canSelfUpdate: false,
      checkEnabled: true,
      checkedAt: '2026-12-29T00:00:00Z',
      lastSuccessfulCheckAt: '2026-12-29T00:00:00Z',
      lastError: null,
      availableUpdate: {
        targetVersion: '3.0.0',
        channel: 'stable',
        catalogDigest: 'sha256:v3-many',
        upgradeClass: 'breaking-migration',
        releaseNotes: [{ version: '3.0.0', notes: 'Major release notes', breaking: true }],
      },
      preflight: {
        compatible: [],
        autoUpdatable: [],
        pausablePlugins: [],
        blockingAdapters: Array.from({ length: 8 }, (_, idx) => ({
          id: `adapter-${idx + 1}`,
          name: `Adapter ${idx + 1}`,
          version: '2.124.0',
          reason: 'no compatibility range declared for 3.0.0',
        })),
      },
      pendingRestart: null,
      activeOperation: null,
    };
    renderPage();
    expect(screen.getAllByTestId('preflight-blocker-row')).toHaveLength(3);
    const expandBtn = screen.getByRole('button', { name: /Show 5 more blocking adapters/i });
    fireEvent.click(expandBtn);
    expect(screen.getAllByTestId('preflight-blocker-row')).toHaveLength(8);
  });
});
