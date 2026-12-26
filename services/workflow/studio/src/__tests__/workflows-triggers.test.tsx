/** @vitest-environment jsdom */
// cases: S-439.2, S-439.5
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { _setWorkflowFetchForTesting as _setAuthClientForTesting } from '../api/workflow-fetch';
import WorkflowsTriggers from '../pages/WorkflowsTriggers';

const state = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'ru',
  crons: [] as Array<{ id: string; source: 'user' | 'plugin'; schedule: string; target: { workflow: string }; enabled: boolean }>,
}));



vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    useProjectScope: () => 'prj_demo',
    useData: () => ({ data: { crons: state.crons }, isLoading: false, refetch: vi.fn() }),
    useMutateData: () => ({ mutateAsync: vi.fn(), isLoading: false }),
    usePluginI18n: () => ({
      locale: state.locale,
      t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key,
    }),
    useLocale: () => ({
      locale: state.locale,
      t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key,
    }),
    useFormatters: () => ({
      locale: state.locale,
      formatDate: (value?: string | number | Date | null) =>
        value ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') : '—',
      formatRelativeTime: () => 'just now',
      formatNumber: (value: number) => String(value),
      compareText: (a: string, b: string) => a.localeCompare(b),
    }),
  };
});

const JARGON_PATTERN = /Delivery Inbox|ExecutionAuthority|\bCAS\b|policyRevision|Outbox/i;

function renderPage() {
  return render(
    <MemoryRouter>
      <WorkflowsTriggers />
    </MemoryRouter>,
  );
}

describe('WorkflowsTriggers', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    state.locale = 'en';
    state.crons = [];
    fetchMock.mockReset();
    _setAuthClientForTesting({ fetch: fetchMock });
  });

  afterEach(() => {
    cleanup();
    _setAuthClientForTesting(null);
  });

  it('shows 5 starter recipes in empty state and opens create drawer with derived permissions', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) return { triggers: [] };
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    expect(await screen.findByText('GitHub CI failure → Auto-fix PR')).toBeTruthy();
    expect(screen.getByText('ArgoCD sync failed → Incident triage')).toBeTruthy();
    expect(screen.getByText('Sentry error spike → Repro PR')).toBeTruthy();
    expect(screen.getByText('Marketplace candidate → Review & promote')).toBeTruthy();
    expect(screen.getByText('Weekly CVE reachability scan')).toBeTruthy();

    fireEvent.click(screen.getByText('GitHub CI failure → Auto-fix PR'));
    expect(await screen.findByText('Permissions required')).toBeTruthy();
    expect(screen.getByText('Auto-mapped inputs')).toBeTruthy();
    expect(screen.getByText('Enable trigger')).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('runs dry-run test event showing matched outcome and No workflow run was created banner', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_ci',
              name: 'CI Auto-Fix',
              enabled: true,
              source: 'conn:github',
              event: 'workflow_run.completed',
              workflowRef: 'ci-auto-fix',
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers/sub_ci/test' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body.dryRun).toBe(true);
        expect(body.payload).toBeTruthy();
        return {
          matched: true,
          inputs: { branch: 'main', repository: 'acme/web-app' },
          runsCreated: 0,
        };
      }
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    expect(await screen.findByText('CI Auto-Fix')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Test event/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send test event' }));

    const result = await screen.findByTestId('dry-run-result');
    expect(result.textContent).toContain('Matched');
    expect(result.textContent).toContain('No workflow run was created');
    expect(result.textContent).toContain('acme/web-app');
  });

  it('handles pause note, delivery replay, and proposal approval across tabs', { timeout: 30000 }, async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_ci',
              name: 'CI Auto-Fix',
              enabled: true,
              source: 'conn:github',
              event: 'workflow_run.completed',
              workflowRef: 'ci-auto-fix',
            },
          ],
        };
      }
      if (path.endsWith('/sub_ci/disable')) return { ok: true };
      if (path.includes('/deliveries?') || path.endsWith('/deliveries')) {
        return {
          deliveries: [
            {
              deliveryId: 'dlv_1',
              eventId: 'evt_1',
              subscriptionId: 'sub_ci',
              status: 'suppressed',
              reason: 'loop_detected',
              createdAt: Date.now(),
            },
          ],
        };
      }
      if (path.endsWith('/deliveries/dlv_1/replay') && init?.method === 'POST') {
        return { ok: true };
      }
      if (path.endsWith('/trigger-proposals')) {
        return {
          proposals: [
            {
              proposalId: 'prop_1',
              title: 'Auto-triage failed deploys',
              source: 'conn:argocd',
              event: 'argocd.sync.failed',
              workflowRef: 'incident-triage',
              reason: 'Repeated rollout failures overnight.',
              requestedPermissions: ['Read deployment events'],
            },
          ],
        };
      }
      if (path.endsWith('/trigger-proposals/prop_1/approve') && init?.method === 'POST') {
        return { ok: true };
      }
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    expect(await screen.findByText(/Missed events while paused are skipped/i)).toBeTruthy();

    fireEvent.click(screen.getByText('Pause'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/projects/prj_demo/triggers/sub_ci/disable',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Proposals tab with pending badge count
    fireEvent.click(screen.getByText('Proposals (1)'));
    expect(await screen.findByText('Auto-triage failed deploys')).toBeTruthy();
    fireEvent.click(screen.getByText('Approve & enable'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/projects/prj_demo/trigger-proposals/prop_1/approve',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Deliveries tab with plain-language reason + Replay
    fireEvent.click(screen.getByText('Deliveries'));
    expect(await screen.findByText('Stopped to prevent a trigger loop.')).toBeTruthy();
    fireEvent.click(screen.getByText('Replay'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/projects/prj_demo/deliveries/dlv_1/replay',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('localizes tabs and empty state in Russian without raw jargon', async () => {
    state.locale = 'ru';
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) return { triggers: [] };
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    expect(await screen.findByText('Автоматизаций пока нет')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'События' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Расписания' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Предложения' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Доставки' })).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('submits starter recipes with canonical permission IDs, resolved connection source, and real workflowRef', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) return { triggers: [] };
      if (path === '/v1/projects/prj_demo/triggers' && init?.method === 'POST') {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return { trigger: { subscriptionId: 'sub_new' } };
      }
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') {
        return {
          connections: [{ connectionId: 'qa-review-github', provider: 'github', enabled: true }],
        };
      }
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByText('GitHub CI failure → Auto-fix PR'));
    fireEvent.click(await screen.findByRole('button', { name: 'Enable trigger' }));

    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    expect(capturedBody?.source).toBe('conn:qa-review-github');
    expect(capturedBody?.workflowRef).toBe('ci-failure-auto-fix');
    expect(capturedBody?.derivedGrant).toEqual({
      allowedPluginIds: [],
      allowedPermissions: ['workflows:read', 'workflows:write', 'projects:read'],
    });
  });

  it('honors ?tab=schedules and surfaces last-run failure, UTC badge, and View schedule link for plugin crons', async () => {
    state.crons = [
      {
        id: 'plugin:@kb-labs/ops:ops-fast-collect',
        source: 'plugin',
        schedule: '*/5 * * * *',
        target: { workflow: 'ops-fast-collect' },
        enabled: true,
        lastRun: { id: 'run_fail', status: 'failed', time: '2026-12-26T02:20:00Z' },
      } as unknown as (typeof state.crons)[number],
    ];
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) return { triggers: [] };
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=schedules']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Last run failed')).toBeTruthy();
    expect(screen.getByText('UTC')).toBeTruthy();
    expect(screen.getByText('Last: failed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View schedule' })).toBeTruthy();
  });

  it('sanitizes internal AutomationGrant error text and avoids “selected” placeholder in blank drawer', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) return { triggers: [] };
      if (path === '/v1/projects/prj_demo/triggers' && init?.method === 'POST') {
        const err = Object.assign(new Error('Invalid permission "foo" in AutomationGrant.'), {
          body: { error: { message: 'Invalid permission "foo" in AutomationGrant.' } },
        });
        throw err;
      }
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') {
        return {
          connections: [{ connectionId: 'qa-review-github', provider: 'github', enabled: true }],
        };
      }
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /New trigger/i }));

    expect(await screen.findByText('Start the selected workflow')).toBeTruthy();
    expect(screen.getByDisplayValue('workflow_run.completed')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('ci-failure-auto-fix'), { target: { value: 'custom-wf' } });
    fireEvent.click(screen.getByRole('button', { name: 'Enable trigger' }));

    expect(await screen.findByText(/Invalid trigger permission configuration/i)).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(/AutomationGrant/i);
  });

  it('renders requiredPermissions and derivedPermissions chips on proposal cards without duplicates', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) return { triggers: [] };
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) {
        return {
          proposals: [
            {
              proposalId: 'prop_perms',
              title: 'Auto-repair CI',
              source: 'conn:gh-main',
              event: 'workflow_run.completed',
              workflowRef: 'ci-repair',
              reason: 'Master CI failed twice.',
              requiredPermissions: ['workflows:run', 'connections:use'],
              derivedPermissions: ['connections:use', 'repo:read'],
            },
          ],
        };
      }
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByText('Proposals (1)'));

    expect(await screen.findByText('Permissions:')).toBeTruthy();
    expect(screen.getByText('workflows:run')).toBeTruthy();
    expect(screen.getAllByText('connections:use')).toHaveLength(1);
    expect(screen.getByText('repo:read')).toBeTruthy();
  });

  it('hides Resolved inputs when dry-run verdict is Ignored and links drawer labels via htmlFor/id', { timeout: 15000 }, async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_ci',
              name: 'CI Auto-Fix',
              enabled: true,
              source: 'conn:github',
              event: 'workflow_run.completed',
              workflowRef: 'ci-auto-fix',
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers/sub_ci/test' && init?.method === 'POST') {
        return {
          matched: false,
          inputs: { branch: 'main', repository: 'acme/web-app' },
          runsCreated: 0,
        };
      }
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    expect(await screen.findByText('CI Auto-Fix')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Test event/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send test event' }));

    const result = await screen.findByTestId('dry-run-result');
    expect(result.textContent).toContain('Ignored');
    expect(result.textContent).not.toContain('Resolved inputs');
    expect(result.textContent).not.toContain('acme/web-app');

    // Close dry-run drawer and inspect Create trigger drawer label associations
    fireEvent.click(screen.getByRole('button', { name: /New trigger/i }));
    expect(await screen.findByLabelText('Name')).toBeTruthy();
    expect(screen.getByLabelText('Source')).toBeTruthy();
    expect(screen.getByLabelText('Event name')).toBeTruthy();
    expect(screen.getByLabelText('Target workflow')).toBeTruthy();
    expect(screen.getByLabelText('Filter (JSON, optional)')).toBeTruthy();
  });

  it('switches cleanly across all tabs and back to Events without URL/tab desync', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) return { triggers: [] };
      if (path.includes('/deliveries')) return { deliveries: [] };
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path === '/v1/connections') return { connections: [] };
      return {};
    });

    renderPage();

    const getTab = (label: RegExp) => screen.getByRole('tab', { name: label });
    await screen.findByText('Starter recipes');

    fireEvent.click(getTab(/^Schedules$/));
    expect(getTab(/^Schedules$/).getAttribute('aria-selected')).toBe('true');
    expect(getTab(/^Events$/).getAttribute('aria-selected')).toBe('false');

    fireEvent.click(getTab(/^Proposals/));
    expect(getTab(/^Proposals/).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(getTab(/^Deliveries$/));
    expect(getTab(/^Deliveries$/).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(getTab(/^Events$/));
    expect(getTab(/^Events$/).getAttribute('aria-selected')).toBe('true');
    expect(getTab(/^Deliveries$/).getAttribute('aria-selected')).toBe('false');
    expect(await screen.findByText('Starter recipes')).toBeTruthy();
  });
});
