/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthState } from '@/auth/auth-provider';
import { FIRST_WIN_DISMISSED_KEY, FirstWinMissionCard } from '../FirstWinMissionCard';

function makeAuth(overrides: Partial<Extract<AuthState, { status: 'authenticated' }>> = {}): AuthState {
  return {
    status: 'authenticated',
    user: {
      userId: 'admin-1',
      email: 'admin@kblabs.dev',
      tenantId: 'tenant-a',
      ...(overrides.user ?? {}),
    },
    permissions: overrides.permissions ?? new Set(['platform-settings:read', 'platform-settings:write']),
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function mockFetchOnboarding(payload: unknown, ok = true, status = 200) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok,
    status,
    json: async () => payload,
  } as Response);
}

function renderCard(auth: AuthState = makeAuth()) {
  return render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter>
        <FirstWinMissionCard />
      </MemoryRouter>
    </AuthContext.Provider>,
  );
}

describe('FirstWinMissionCard', () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    window.localStorage.clear();
    writeText.mockClear();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // case: S-415.2
  it.each([
    ['custom-plugins', 'Build Custom Plugins', '/p/agent'],
    ['ai-control-plane', 'Full AI Control Plane', '/admin/platform/apps'],
    ['git-release', 'Safe Git, Review & Releases', '/marketplace'],
    ['team-gateway', 'Team Gateway', '/admin/platform/apps'],
    ['minimal', 'Minimal CLI', '/marketplace'],
  ] as const)(
    'renders preset-aware 3-step mission card for %s with expected links',
    async (preset, title, expectedHref) => {
      mockFetchOnboarding({
        ok: true,
        data: {
          schema: 'kb.create.onboarding/v1',
          preset,
          title,
          installedAt: '2026-12-25T05:00:00Z',
        },
      });

      renderCard();

      const card = screen.getByTestId('first-win-mission-card');
      await waitFor(() => expect(card.getAttribute('data-preset')).toBe(preset));

      const links = screen.getAllByRole('link');
      expect(links).toHaveLength(3);
      expect(links.some((link) => link.getAttribute('href') === expectedHref)).toBe(true);
      expect(links.some((link) => link.getAttribute('href') === '/p/activity')).toBe(true);
    },
  );

  // case: S-415.2
  it('falls back cleanly on null metadata or 404 response and copies starter prompt chips', async () => {
    mockFetchOnboarding(null, false, 404);
    renderCard();

    const card = await screen.findByTestId('first-win-mission-card');
    expect(card.getAttribute('data-preset')).toBe('default');

    const promptButtons = screen.getAllByRole('button').filter(
      (btn) => btn.getAttribute('title') && btn.getAttribute('aria-label') !== 'Dismiss',
    );
    expect(promptButtons.length).toBeGreaterThanOrEqual(2);

    const expectedText = promptButtons[0]!.getAttribute('title')!;
    fireEvent.click(promptButtons[0]!);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedText));
    expect(screen.getByRole('status').textContent).toContain('Prompt copied');
  });

  // case: S-415.3
  it('persists dismiss and restore state in localStorage across remounts', async () => {
    mockFetchOnboarding({
      ok: true,
      data: {
        schema: 'kb.create.onboarding/v1',
        preset: 'ai-control-plane',
        title: 'Full AI Control Plane',
        installedAt: '2026-12-25T05:00:00Z',
      },
    });

    const first = renderCard();
    await waitFor(() =>
      expect(screen.getByTestId('first-win-mission-card').getAttribute('data-preset')).toBe('ai-control-plane'),
    );

    fireEvent.click(screen.getByRole('button', { name: /Dismiss/i }));
    expect(window.localStorage.getItem(FIRST_WIN_DISMISSED_KEY)).toBe('1');
    expect(screen.getByTestId('first-win-restore-bar')).toBeTruthy();

    first.unmount();
    renderCard();

    expect(screen.getByTestId('first-win-restore-bar')).toBeTruthy();
    expect(screen.queryByTestId('first-win-mission-card')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Restore/i }));
    expect(window.localStorage.getItem(FIRST_WIN_DISMISSED_KEY)).toBeNull();
    expect(screen.getByTestId('first-win-mission-card')).toBeTruthy();
  });

  // case: S-415.2
  it('does not link to /admin/platform/apps in local mode or for non-admin users', async () => {
    mockFetchOnboarding({
      ok: true,
      data: {
        schema: 'kb.create.onboarding/v1',
        preset: 'team-gateway',
        title: 'Team Gateway',
        installedAt: '2026-12-25T05:00:00Z',
      },
    });

    const localRender = renderCard(makeAuth({
      user: {
        userId: 'local-admin',
        email: 'local-admin',
        tenantId: 'local',
        namespaceId: 'local',
        accessMode: 'local',
        principalKind: 'local',
      },
      permissions: new Set(['*']),
    }));
    await waitFor(() =>
      expect(screen.getByTestId('first-win-mission-card').getAttribute('data-preset')).toBe('team-gateway'),
    );
    expect(screen.getAllByRole('link').some((l) => l.getAttribute('href') === '/admin/platform/apps')).toBe(false);
    localRender.unmount();

    const nonAdminRender = renderCard(makeAuth({ permissions: new Set(['projects:read']) }));
    await waitFor(() =>
      expect(screen.getByTestId('first-win-mission-card').getAttribute('data-preset')).toBe('team-gateway'),
    );
    expect(screen.getAllByRole('link').some((l) => l.getAttribute('href') === '/admin/platform/apps')).toBe(false);
    nonAdminRender.unmount();

    mockFetchOnboarding(null, false, 404);
    renderCard(makeAuth({ permissions: new Set(['projects:read']) }));
    await waitFor(() =>
      expect(screen.getByTestId('first-win-mission-card').getAttribute('data-preset')).toBe('default'),
    );
    const defaultHrefs = screen.getAllByRole('link').map((l) => l.getAttribute('href'));
    expect(defaultHrefs).toHaveLength(2);
    expect(new Set(defaultHrefs).size).toBe(2);
    expect(defaultHrefs).toContain('/p/activity');
    expect(defaultHrefs).not.toContain('/admin/platform/apps');
    expect(defaultHrefs).not.toContain('/marketplace');
  });
});
