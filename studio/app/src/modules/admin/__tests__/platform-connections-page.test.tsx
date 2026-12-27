/** @vitest-environment jsdom */
// cases: S-448.1, S-448.5
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { _setAuthClientForTesting } from '@/auth/shared-client';
import { PlatformConnectionsPage, type RedactedConnection } from '../platform-connections-page';

const localeState = vi.hoisted(() => ({ current: 'en' as 'en' | 'ru' }));

vi.mock('@kb-labs/studio-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/studio-hooks')>();
  return {
    ...actual,
    useLocale: () => ({
      locale: localeState.current,
      t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key,
    }),
    useFormatters: () => ({
      locale: localeState.current,
      formatDate: (value?: string | number | Date | null) =>
        value ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') : '—',
      formatRelativeTime: () => 'just now',
      formatNumber: (value: number) => String(value),
      compareText: (a: string, b: string) => a.localeCompare(b),
    }),
  };
});

const JARGON_PATTERN = /Delivery Inbox|ExecutionAuthority|\bCAS\b|policyRevision|Outbox/i;

function makeConnection(overrides: Partial<RedactedConnection> = {}): RedactedConnection {
  return {
    connectionId: 'conn_gh_1',
    tenantId: 'default',
    provider: 'github',
    enabled: true,
    auth: { type: 'hmac', header: 'X-Hub-Signature-256', prefix: 'sha256=' },
    hasSecret: true,
    hasPreviousSecret: false,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...overrides,
  };
}

function renderPage() {
  return render(
    <MemoryRouter>
      <PlatformConnectionsPage />
    </MemoryRouter>,
  );
}

describe('PlatformConnectionsPage', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    localeState.current = 'en';
    fetchMock.mockReset();
    _setAuthClientForTesting({ fetch: fetchMock });
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
  });

  it('renders provider presets and creates a connection showing copyable webhook URL and one-time secret', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/connections' && !init?.method) {
        return { connections: [] };
      }
      if (path === '/v1/connections' && init?.method === 'POST') {
        return {
          connection: makeConnection({ connectionId: 'gh-main' }),
          webhookUrl: 'https://studio.example.com/webhooks/v1/gh-main',
          secret: 'whsec_once_secret_123',
        };
      }
      return { deliveries: [] };
    });

    renderPage();

    expect(await screen.findByText('No connections yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: /GitHub/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /ArgoCD/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Sentry/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Custom Webhook/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /GitHub/i }));
    const idInput = await screen.findByPlaceholderText('e.g. github-main');
    fireEvent.change(idInput, { target: { value: 'gh-main' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create connection' }));

    const secretPanel = await screen.findByTestId('revealed-secret-panel');
    expect(secretPanel.textContent).toContain('https://studio.example.com/webhooks/v1/gh-main');
    expect(secretPanel.textContent).toContain('whsec_once_secret_123');
    expect(secretPanel.textContent).toContain('shown only once');
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('displays connection status badges and rotates secrets with grace period notice', { timeout: 30000 }, async () => {
    const expiresAt = Date.now() + 3_600_000;
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/connections' && !init?.method) {
        return {
          connections: [
            makeConnection({ connectionId: 'gh-wait' }),
            makeConnection({
              connectionId: 'gh-connected',
              sourceBindings: { repositoryIds: ['12345'] },
            }),
            makeConnection({ connectionId: 'argo-paused', provider: 'argocd', enabled: false }),
          ],
        };
      }
      if (path === '/v1/connections/gh-connected/rotate' && init?.method === 'POST') {
        return {
          connection: makeConnection({
            connectionId: 'gh-connected',
            sourceBindings: { repositoryIds: ['12345'] },
            hasPreviousSecret: true,
            previousExpiresAt: expiresAt,
          }),
          secret: ['whsec', 'rotated', '456'].join('_'),
          previousExpiresAt: expiresAt,
        };
      }
      return { deliveries: [] };
    });

    renderPage();

    expect(await screen.findByText('Waiting for ping…')).toBeTruthy();
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Paused')).toBeTruthy();

    const rotateButtons = screen.getAllByText('Rotate secret');
    fireEvent.click(rotateButtons[1]!);

    // P1-3: Confirm modal must appear before calling /rotate
    expect(await screen.findByText('Rotate signing secret?')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/v1/connections/gh-connected/rotate',
      expect.anything(),
    );
    const modalButtons = screen.getAllByRole('button', { name: 'Rotate secret' });
    fireEvent.click(modalButtons[modalButtons.length - 1]!);

    await waitFor(() => {
      expect(screen.getByTestId('revealed-secret-panel').textContent).toContain('whsec_rotated_456');
    });
    expect(screen.getByText('Rotation active')).toBeTruthy();
    expect(screen.getByText(/previous secret stays valid/i)).toBeTruthy();
  });

  it('renders plain-language delivery statuses on the Deliveries tab', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/v1/connections') {
        return { connections: [makeConnection({ connectionId: 'gh-1' })] };
      }
      if (path.startsWith('/v1/connections/gh-1/deliveries')) {
        return {
          deliveries: [
            { deliveryId: 'd1', eventId: 'e1', status: 'admitted', createdAt: Date.now() },
            { deliveryId: 'd2', eventId: 'e2', status: 'suppressed', createdAt: Date.now() },
            { deliveryId: 'd3', eventId: 'e3', status: 'rejected', reason: 'invalid_signature', createdAt: Date.now() },
            { deliveryId: 'd4', eventId: 'e4', status: 'rejected', reason: 'rate_limit_exceeded', createdAt: Date.now() },
          ],
        };
      }
      return {};
    });

    renderPage();
    await screen.findByText('/webhooks/v1/gh-1');
    fireEvent.click(screen.getByRole('tab', { name: 'Deliveries' }));

    expect(await screen.findByText('Delivered')).toBeTruthy();
    expect(screen.getByText('Filtered')).toBeTruthy();
    expect(screen.getByText('Invalid signature')).toBeTruthy();
    expect(screen.getByText('Rate limited')).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('preserves Gateway webhookUrl on card Copy URL and Rotate banner instead of Studio origin', { timeout: 30000 }, async () => {
    const gatewayUrl = 'http://localhost:4050/webhooks/v1/gh-gw';
    const rotatedGatewayUrl = 'http://localhost:4050/webhooks/v1/gh-gw';
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    try {
      fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/v1/connections' && !init?.method) {
          return {
            connections: [
              makeConnection({
                connectionId: 'gh-gw',
                webhookUrl: gatewayUrl,
              }),
            ],
          };
        }
        if (path === '/v1/connections/gh-gw/rotate' && init?.method === 'POST') {
          return {
            connection: makeConnection({
              connectionId: 'gh-gw',
              webhookUrl: rotatedGatewayUrl,
              hasPreviousSecret: true,
              previousExpiresAt: Date.now() + 3_600_000,
            }),
            secret: ['whsec', 'gw', 'rotated'].join('_'),
            previousExpiresAt: Date.now() + 3_600_000,
          };
        }
        return { deliveries: [] };
      });

      renderPage();

      expect(await screen.findByText(gatewayUrl)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Copy URL' }));
      await waitFor(() => {
        expect(writeTextMock).toHaveBeenCalledWith(gatewayUrl);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
      expect(await screen.findByText('Rotate signing secret?')).toBeTruthy();
      const modalButtons = screen.getAllByRole('button', { name: 'Rotate secret' });
      fireEvent.click(modalButtons[modalButtons.length - 1]!);

      const secretPanel = await screen.findByTestId('revealed-secret-panel');
      expect(secretPanel.textContent).toContain(rotatedGatewayUrl);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        value: originalClipboard,
        configurable: true,
      });
    }
  });

  it('localizes headings, presets, and empty states in Russian without raw jargon', async () => {
    localeState.current = 'ru';
    fetchMock.mockResolvedValue({ connections: [] });

    renderPage();

    expect(await screen.findByText('Подключений пока нет')).toBeTruthy();
    expect(screen.getAllByText('Новое подключение').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('tab', { name: 'Доставки' })).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });
});
