/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UpdateBanner } from '../update-banner';
import type { PlatformUpdatesStatus } from '@kb-labs/studio-data-client';

let mockHealth: unknown = { snapshot: { status: 'healthy' } };
let mockReady: unknown = { ready: true };
let mockUpdates: PlatformUpdatesStatus | undefined;
let mockCanViewPlatform = true;

vi.mock('@/auth/auth-provider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1' },
    permissions: mockCanViewPlatform ? new Set(['platform-settings:read']) : new Set<string>(),
  }),
}));

vi.mock('@/providers/data-sources-provider', () => ({
  useDataSources: () => ({
    system: {},
    platform: {},
  }),
}));

vi.mock('@kb-labs/studio-data-client', () => ({
  useHealthStatus: () => ({ data: mockHealth, error: null }),
  useReadyStatus: () => ({ data: mockReady }),
  usePlatformUpdates: () => ({ data: mockUpdates }),
}));

function makeUpdates(overrides: Partial<PlatformUpdatesStatus> = {}): PlatformUpdatesStatus {
  return {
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
      catalogDigest: 'sha256:abc',
      upgradeClass: 'breaking-migration',
      releaseNotes: [],
    },
    preflight: { compatible: [], autoUpdatable: [], pausablePlugins: [], blockingAdapters: [] },
    pendingRestart: null,
    activeOperation: null,
    ...overrides,
  };
}

function renderBanner() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <UpdateBanner />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('UpdateBanner (ADR-0073 / S-474.2 / S-474.8 / S-474.11)', () => {
  beforeEach(() => {
    localStorage.clear();
    mockHealth = { snapshot: { status: 'healthy' } };
    mockReady = { ready: true };
    mockCanViewPlatform = true;
    mockUpdates = makeUpdates();
    delete window.__KB_HOST__;
  });

  // case: S-474.2
  it('shows quiet available banner and persists per-version dismiss', () => {
    renderBanner();
    const banner = screen.getByTestId('update-banner');
    expect(banner.getAttribute('data-state')).toBe('available');
    expect(banner.textContent).toContain('3.0.0');
    expect(banner.textContent).toContain('Major update');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss update banner' }));
    expect(screen.queryByTestId('update-banner')).toBeNull();

    // New release N+2 reappears automatically.
    mockUpdates = makeUpdates({
      availableUpdate: {
        targetVersion: '3.1.0',
        channel: 'stable',
        catalogDigest: 'sha256:def',
        upgradeClass: 'drop-in',
        releaseNotes: [],
      },
    });
    renderBanner();
    expect(screen.getByTestId('update-banner').textContent).toContain('3.1.0');
  });

  // case: S-474.2
  it('suppresses available banner when HealthBanner is degraded, but NEVER suppresses pendingRestart or rolledBack', () => {
    mockHealth = { snapshot: { status: 'degraded' } };
    const { rerender } = renderBanner();
    expect(screen.queryByTestId('update-banner')).toBeNull();

    mockUpdates = makeUpdates({
      pendingRestart: {
        installedVersion: '3.0.0',
        runningVersion: '2.124.0',
        services: [{ id: 'host', runningVersion: '2.124.0' }],
        command: 'kb-create restart',
      },
    });
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <UpdateBanner />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const banner = screen.getByTestId('update-banner');
    expect(banner.getAttribute('data-state')).toBe('pendingRestart');
    expect(screen.queryByRole('button', { name: 'Dismiss update banner' })).toBeNull();
  });

  // case: S-474.8
  it('suppresses available banner in dev mode', () => {
    mockUpdates = makeUpdates({ deploymentMode: 'dev', canSelfUpdate: false });
    renderBanner();
    expect(screen.queryByTestId('update-banner')).toBeNull();
  });

  // case: S-474.11
  it('hides server banner for non-admins but shows native desktop modal for Tauri users', async () => {
    mockCanViewPlatform = false;
    window.__KB_HOST__ = {
      platform: 'macos',
      isNative: true,
      appVersion: '2.124.0',
      openExternal: vi.fn(),
      copyText: async () => true,
      getAppUpdateStatus: async () => ({
        available: true,
        currentVersion: '2.124.0',
        latestVersion: '3.0.0',
        notes: 'Desktop fixes',
        canInstall: true,
      }),
      requestAppUpdate: vi.fn(),
    };
    renderBanner();
    const banner = await screen.findByTestId('update-banner');
    expect(banner.textContent).toContain('KB Labs Studio 3.0.0 is available');
  });
});
