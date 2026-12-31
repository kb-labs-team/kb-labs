/** @vitest-environment jsdom */
// cases: S-448.2, S-448.5
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WorkflowsTriggers from '../pages/WorkflowsTriggers';

const state = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'ru',
  projectId: 'prj_demo',
  crons: [] as Array<{ id: string; source: 'user' | 'plugin'; schedule: string; target: { workflow: string }; enabled: boolean }>,
  cronsError: null as Error | null,
  cronsRefetch: vi.fn(),
  fetchMock: vi.fn(),
}));

const RU_TEST_TRANSLATIONS: Record<string, string> = {
  'workflow.triggers.events.emptyTitle': 'Автоматизаций пока нет',
  'workflow.triggers.tabs.events': 'События',
  'workflow.triggers.tabs.schedules': 'Расписания',
  'workflow.triggers.tabs.proposals': 'Предложения',
  'workflow.triggers.tabs.deliveries': 'Доставки',
};

function mockTranslate(key: string, params?: Record<string, string | number>, fallback?: string): string {
  const template = (state.locale === 'ru' ? RU_TEST_TRANSLATIONS[key] : undefined) ?? fallback ?? key;
  return Object.entries(params ?? {}).reduce(
    (acc, [paramKey, val]) => acc.replaceAll(`{${paramKey}}`, String(val)),
    template,
  );
}

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk/studio')>();
  return {
    ...actual,
    studioFetch: (...args: unknown[]) => state.fetchMock(...args),
    useProjectScope: () => state.projectId,
    useData: () => ({
      data: state.cronsError ? undefined : { crons: state.crons },
      isLoading: false,
      isError: Boolean(state.cronsError),
      error: state.cronsError,
      refetch: state.cronsRefetch,
    }),
    useMutateData: () => ({ mutateAsync: vi.fn(), isLoading: false }),
    usePluginI18n: () => ({
      locale: state.locale,
      t: mockTranslate,
    }),
    useLocale: () => ({
      locale: state.locale,
      t: mockTranslate,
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
  const fetchMock = state.fetchMock;

  beforeEach(() => {
    state.locale = 'en';
    state.projectId = 'prj_demo';
    state.crons = [];
    state.cronsError = null;
    state.cronsRefetch.mockReset();
    fetchMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows 5 starter recipes in empty state and opens create drawer with derived permissions', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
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
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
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
      if (path.endsWith('/sub_ci/disable')) {return { ok: true };}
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
      if (path === '/v1/connections') {return { connections: [] };}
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

    // Deliveries tab with plain-language reason + collapsible Details + sibling-safe Replay confirmation
    fireEvent.click(screen.getByText('Deliveries'));
    expect(await screen.findByText('Stopped automatically to prevent a trigger loop.')).toBeTruthy();
    expect(screen.getByText('Details')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    expect(await screen.findByText(/Replay only CI Auto-Fix/i)).toBeTruthy();
    expect(screen.getByText(/Other subscriptions for this event will not run again\./i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Replay this trigger' }));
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
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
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
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {return { triggers: [] };}
      if (path === '/v1/projects/prj_demo/triggers' && init?.method === 'POST') {
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return { trigger: { subscriptionId: 'sub_new' } };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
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
    expect(capturedBody?.match).toEqual({
      'workflow_run.conclusion': 'failure',
      'workflow_run.event': 'pull_request',
      'workflow_run.name': 'CI (PR)',
    });
    expect(capturedBody?.inputMap).toEqual({
      owner: '{{event.data.repository.owner.login}}',
      repo: '{{event.data.repository.name}}',
      branch: '{{event.data.workflow_run.head_branch}}',
      failedSha: '{{event.data.workflow_run.head_sha}}',
      workflowRunId: '{{event.data.workflow_run.id}}',
      runAttempt: '{{event.data.workflow_run.run_attempt}}',
      headRepoId: '{{event.data.workflow_run.head_repository.id}}',
      baseRepoId: '{{event.data.repository.id}}',
      prNumber: '{{event.data.workflow_run.pull_requests.0.number}}',
      publishMode: 'pr',
    });
    expect(capturedBody?.idempotencyKeyTemplate).toBe(
      'ci-fix:{{event.data.repository.id}}:{{event.data.workflow_run.id}}:{{event.data.workflow_run.run_attempt}}',
    );
    expect(capturedBody?.concurrencyGroupTemplate).toBe(
      'ci-fix:{{event.data.repository.id}}:{{event.data.workflow_run.head_branch}}',
    );
    expect(capturedBody?.concurrencyPolicy).toBe('skip');
    expect(capturedBody?.cooldownMs).toBe(300000);
    expect(capturedBody?.maxRunsPerWindow).toBe(3);
    expect(capturedBody?.windowMs).toBe(3600000);
    expect(capturedBody?.derivedGrant).toEqual({
      allowedPluginIds: [],
      allowedPermissions: ['workflows:read', 'workflows:write', 'projects:read'],
      shell: {
        runtime: 'sandbox',
        allow: [
          'node .kb/workflows/scripts/ci-auto-fix-diagnose.mjs',
          'node .kb/workflows/scripts/ci-auto-fix-patch.mjs',
          'node .kb/workflows/scripts/ci-auto-fix-verify.mjs',
          'node .kb/workflows/scripts/ci-auto-fix-push.mjs',
          'node .kb/workflows/scripts/ci-auto-fix-finalize.mjs',
        ],
      },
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
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=schedules']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Last run failed')).toBeTruthy();
    expect(screen.getByText('Ops Fast Collect')).toBeTruthy();
    expect(screen.getByText(/\*\/5 \* \* \* \* UTC/)).toBeTruthy();
    const lastRunLink = screen.getByRole('link', { name: 'Last: Failed' });
    expect(lastRunLink.getAttribute('href')).toBe('/p/workflows/runs/run_fail');
  });

  it('sanitizes internal AutomationGrant error text and avoids “selected” placeholder in blank drawer', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {return { triggers: [] };}
      if (path === '/v1/projects/prj_demo/triggers' && init?.method === 'POST') {
        const err = Object.assign(new Error('Invalid permission "foo" in AutomationGrant.'), {
          body: { error: { message: 'Invalid permission "foo" in AutomationGrant.' } },
        });
        throw err;
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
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
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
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
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByText('Proposals (1)'));

    expect(await screen.findByText('Permissions:')).toBeTruthy();
    expect(screen.getByText('workflows:run')).toBeTruthy();
    expect(screen.getAllByText('connections:use')).toHaveLength(1);
    expect(screen.getByText('repo:read')).toBeTruthy();
  });

  it('hides Resolved inputs when dry-run verdict is Ignored and links drawer labels via htmlFor/id', async () => {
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
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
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
    expect(screen.getByText('Conditions (optional)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(screen.getByLabelText('Conditions (optional)')).toBeTruthy();
  });

  it('switches cleanly across all tabs and back to Events without URL/tab desync', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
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

  it('surfaces inline error state with Retry on partial proposal failure without hiding healthy triggers', async () => {
    let failProposals = true;
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_ok',
              name: 'Healthy Trigger',
              enabled: true,
              source: 'ops',
              event: 'ops.incident.opened',
              workflowRef: 'incident-triage',
            },
          ],
        };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {
        if (failProposals) {
          throw new Error('Proposals service unavailable');
        }
        return {
          proposals: [
            {
              proposalId: 'prop_retry',
              title: 'Recovered proposal',
              source: 'ops',
              event: 'ops.incident.opened',
              workflowRef: 'incident-triage',
              reason: 'Retry succeeded.',
            },
          ],
        };
      }
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();

    expect(await screen.findByText('Healthy Trigger')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /^Proposals/ }));
    expect(await screen.findByText('Proposals service unavailable')).toBeTruthy();
    expect(screen.queryByText('No pending proposals')).toBeNull();

    failProposals = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Recovered proposal')).toBeTruthy();
    expect(screen.queryByText('Proposals service unavailable')).toBeNull();
  });

  it('surfaces inline error state with Retry when schedules fail instead of showing No schedules yet', async () => {
    state.cronsError = new Error('Scheduler unavailable');
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=schedules']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Scheduler unavailable')).toBeTruthy();
    expect(screen.queryByText('No schedules yet')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(state.cronsRefetch).toHaveBeenCalledTimes(1);
  });

  it('does not fabricate conn:github, conn:argocd, or conn:sentry options when connections are empty', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /New trigger/i }));

    expect(await screen.findByText(/No external connections configured yet/i)).toBeTruthy();
    const configureLink = screen.getByRole('link', { name: /Configure connections/i });
    expect(configureLink.getAttribute('href')).toBe('/admin/platform/connections');

    const sourceSelect = screen.getByLabelText('Source');
    fireEvent.mouseDown(sourceSelect);

    await waitFor(() => {
      expect(document.body.textContent).toContain('Operations · Incident opened');
    });
    expect(document.body.textContent).not.toContain('Connection · GitHub');
    expect(document.body.textContent).not.toContain('Connection · ArgoCD');
    expect(document.body.textContent).not.toContain('Connection · Sentry');
    expect(document.body.innerHTML).not.toContain('conn:github');
    expect(document.body.innerHTML).not.toContain('conn:argocd');
    expect(document.body.innerHTML).not.toContain('conn:sentry');
  });

  it('prevents a stale loadAll response from overwriting a newer project after switching projectId', async () => {
    let resolveProjectATriggers!: (value: { triggers: Array<{ subscriptionId: string; name: string; enabled: boolean; source: string; event: string; workflowRef: string }> }) => void;
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/v1/projects/prj_a/triggers') {
        return new Promise((resolve) => {
          resolveProjectATriggers = resolve;
        });
      }
      if (path === '/v1/projects/prj_b/triggers') {
        return {
          triggers: [
            {
              subscriptionId: 'sub_b',
              name: 'Project B Trigger',
              enabled: true,
              source: 'ops',
              event: 'ops.incident.opened',
              workflowRef: 'wf-b',
            },
          ],
        };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    state.projectId = 'prj_a';
    const { rerender } = renderPage();

    state.projectId = 'prj_b';
    rerender(
      <MemoryRouter>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Project B Trigger')).toBeTruthy();

    // Even if project A resolves after project B (ignoring AbortSignal), it must be ignored
    resolveProjectATriggers({
      triggers: [
        {
          subscriptionId: 'sub_a',
          name: 'Stale Project A Trigger',
          enabled: true,
          source: 'ops',
          event: 'ops.incident.opened',
          workflowRef: 'wf-a',
        },
      ],
    });
    await waitFor(() => {
      expect(screen.getByText('Project B Trigger')).toBeTruthy();
      expect(screen.queryByText('Stale Project A Trigger')).toBeNull();
    });
  });

  it('prevents a slow earlier loadAll from overwriting a newer single-resource retry', async () => {
    let proposalsCallCount = 0;
    let resolveSlowFirstProposals!: (value: { proposals: Array<{ proposalId: string; title: string; source: string; event: string; workflowRef: string; reason: string }> }) => void;
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {
        proposalsCallCount += 1;
        if (proposalsCallCount === 1) {
          throw new Error('Temporary proposals error');
        }
        if (proposalsCallCount === 2) {
          // Slow refresh loadAll()
          return new Promise((resolve) => {
            resolveSlowFirstProposals = resolve;
          });
        }
        // Newer single-resource retry
        return {
          proposals: [
            {
              proposalId: 'prop_fresh',
              title: 'Fresh Retry Proposal',
              source: 'ops',
              event: 'ops.incident.opened',
              workflowRef: 'wf-fresh',
              reason: 'Newest response.',
            },
          ],
        };
      }
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: /^Proposals/ }));
    expect(await screen.findByText('Temporary proposals error')).toBeTruthy();

    // Trigger a slow loadAll via Refresh button
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    // Then trigger a newer single-resource retry via Retry button
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Fresh Retry Proposal')).toBeTruthy();

    // Resolve the slower earlier loadAll proposals request — must NOT overwrite Fresh Retry Proposal
    resolveSlowFirstProposals({
      proposals: [
        {
          proposalId: 'prop_stale',
          title: 'Stale LoadAll Proposal',
          source: 'ops',
          event: 'ops.incident.opened',
          workflowRef: 'wf-stale',
          reason: 'Old response.',
        },
      ],
    });
    await waitFor(() => {
      expect(screen.getByText('Fresh Retry Proposal')).toBeTruthy();
      expect(screen.queryByText('Stale LoadAll Proposal')).toBeNull();
    });
  });

  it('prevents a late mutation completion after switching projects from cancelling the new project requests', async () => {
    let resolveReplay!: (value: { ok: boolean }) => void;
    let projectBTriggersSignal: AbortSignal | undefined;
    let resolveProjectBTriggers!: (value: {
      triggers: Array<{ subscriptionId: string; name: string; enabled: boolean; source: string; event: string; workflowRef: string }>;
    }) => void;

    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_a/deliveries?limit=50') {
        return {
          deliveries: [
            {
              deliveryId: 'dlv_a',
              eventId: 'evt_a',
              subscriptionId: 'sub_a',
              status: 'dead_letter',
              createdAt: Date.now(),
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_a/deliveries/dlv_a/replay' && init?.method === 'POST') {
        return new Promise((resolve) => {
          resolveReplay = resolve;
        });
      }
      if (path === '/v1/projects/prj_b/triggers') {
        projectBTriggersSignal = init?.signal ?? undefined;
        return new Promise((resolve) => {
          resolveProjectBTriggers = resolve;
        });
      }
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    state.projectId = 'prj_a';
    const { rerender } = render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=deliveries']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Replay' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Replay this trigger' }));
    await waitFor(() => {
      expect(resolveReplay).toBeDefined();
    });

    // Switch to project B while project A's replay mutation is still in flight
    state.projectId = 'prj_b';
    rerender(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=deliveries']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(projectBTriggersSignal).toBeDefined();
    });

    // Project A's mutation finishes late — must NOT abort project B's loading requests or show project A's notice
    resolveReplay({ ok: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(projectBTriggersSignal?.aborted).toBe(false);
    expect(screen.queryByText('Replay queued.')).toBeNull();

    // Now finish project B's triggers request and verify it renders normally
    resolveProjectBTriggers({
      triggers: [
        {
          subscriptionId: 'sub_b',
          name: 'Project B Loaded Trigger',
          enabled: true,
          source: 'ops',
          event: 'ops.incident.opened',
          workflowRef: 'wf-b',
        },
      ],
    });
    fireEvent.click(screen.getByRole('tab', { name: /^Events$/ }));
    expect(await screen.findByText('Project B Loaded Trigger')).toBeTruthy();
  });

  it('groups live event catalog into Primary and Detailed events and honors ?source=plugin:...&create=1', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/v1/projects/prj_demo/event-catalog')) {
        return {
          events: [
            {
              source: 'plugin:@kb-labs/release',
              event: 'release.promoted',
              title: 'Release promoted',
              description: 'Once per channel update — recommended for deploys',
              version: '1',
              primary: true,
              schema: {
                type: 'object',
                required: ['version', 'channel'],
                properties: {
                  version: { type: 'string' },
                  channel: { type: 'string' },
                  package: { type: 'string' },
                },
              },
            },
            {
              source: 'plugin:@kb-labs/release',
              event: 'release.package.published',
              title: 'Package published',
              description: 'Once per individual package',
              version: '1',
              primary: false,
            },
          ],
        };
      }
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?source=plugin:@kb-labs/release&create=1']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Primary events')).toBeTruthy();
    expect(screen.getByText('Detailed events')).toBeTruthy();
    expect(screen.getByText('Once per channel update — recommended for deploys')).toBeTruthy();
    expect(screen.getByText('Once per individual package')).toBeTruthy();
    expect(screen.getByText(/no webhook connection required/i)).toBeTruthy();
    expect(screen.queryByText(/No external connections configured yet/i)).toBeNull();

    // Smart Auto-Map shows readable pills and hides raw {{event.data.*}} syntax while collapsed
    expect(screen.getByText('3 of 3 inputs mapped automatically')).toBeTruthy();
    expect(screen.getByText('Release · Version')).toBeTruthy();
    expect(screen.getByText('Release · Channel')).toBeTruthy();
    expect(screen.getByText('Release · Package')).toBeTruthy();
    expect(screen.queryByDisplayValue('{{event.data.version}}')).toBeNull();

    // Clicking Edit reveals raw mapping editor
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByDisplayValue('{{event.data.version}}')).toBeTruthy();
  });

  it('renders sampleVariants switcher and trust cue in dry-run drawer', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/v1/projects/prj_demo/event-catalog')) {
        return {
          events: [
            {
              source: 'plugin:@kb-labs/release',
              event: 'release.promoted',
              title: 'Release promoted',
              primary: true,
              sampleVariants: [
                { id: 'stable', label: 'stable', payload: { channel: 'stable', version: '2.0.0' } },
                { id: 'canary', label: 'canary', payload: { channel: 'canary', version: '2.1.0-canary.1' } },
              ],
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_rel',
              name: 'Deploy Release',
              enabled: true,
              source: 'plugin:@kb-labs/release',
              event: 'release.promoted',
              workflowRef: 'deploy-prod',
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers/sub_rel/test' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { payload?: { channel?: string } };
        expect(body.payload?.channel).toBe('canary');
        return { matched: true, inputs: { version: '2.1.0-canary.1', channel: 'canary' }, runsCreated: 0 };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Test event/i }));
    expect(await screen.findByText("Dry run — won't start a workflow")).toBeTruthy();

    fireEvent.click(screen.getByText('canary'));
    fireEvent.click(screen.getByRole('button', { name: 'Send test event' }));

    const result = await screen.findByTestId('dry-run-result');
    expect(result.textContent).toContain('Matches filter');
    expect(result.textContent).toContain('2 mapped inputs ready');
    expect(result.textContent).toContain('0 runs created');
  });

  it('requires both independent checkboxes in unified Needs review drawer and shows project attribution', async () => {
    let reviewBody: Record<string, unknown> | undefined;
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_rev',
              name: 'Release Deploy',
              projectName: 'Acme Payments',
              enabled: false,
              source: 'plugin:@kb-labs/release',
              event: 'release.promoted',
              workflowRef: 'deploy-prod',
              revision: 7,
              schemaReviewRequired: true,
              permissionsUpdated: true,
              schemaDiff: {
                fields: [
                  { field: 'channel', change: 'changed', previousType: 'string', nextType: 'enum' },
                  { field: 'trainId', change: 'added', nextType: 'string' },
                  { field: 'legacyTag', change: 'removed', previousType: 'string' },
                ],
              },
              newPermissions: ['deploy:prod'],
              inputMap: { channel: '{{event.data.channel}}' },
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers/sub_rev/review' && init?.method === 'POST') {
        reviewBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return { ok: true };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    expect(await screen.findByText('Needs review')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));

    expect(await screen.findByText('Project: Acme Payments')).toBeTruthy();
    expect(screen.getByText('Updated event fields')).toBeTruthy();
    expect(screen.getByText('New workflow permissions')).toBeTruthy();
    expect(screen.getByText('channel')).toBeTruthy();
    expect(screen.getByText('trainId')).toBeTruthy();
    expect(screen.getByText('legacyTag')).toBeTruthy();
    expect(screen.getByText('deploy:prod')).toBeTruthy();

    const confirmBtn = screen.getByRole('button', { name: 'Confirm & resume' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Checking only one gate keeps Confirm disabled
    fireEvent.click(screen.getByLabelText('I reviewed the updated event fields and mappings'));
    expect(confirmBtn.disabled).toBe(true);

    // Checking second gate enables Confirm
    fireEvent.click(screen.getByLabelText('I approve the updated workflow permissions'));
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(reviewBody).toBeDefined();
    });
    expect(reviewBody?.acknowledgeSchema).toBe(true);
    expect(reviewBody?.acknowledgePermissions).toBe(true);
    expect(reviewBody?.expectedRevision).toBe(7);
  });

  it('shows actionable Source unavailable recovery with Marketplace link and Remove trigger confirmation', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/v1/projects/prj_demo/triggers' && !init?.method) {
        return {
          triggers: [
            {
              subscriptionId: 'sub_missing',
              name: 'Orphan Trigger',
              enabled: false,
              source: 'plugin:@kb-labs/release',
              event: 'release.promoted',
              workflowRef: 'deploy-prod',
              sourceUnavailable: true,
            },
          ],
        };
      }
      if (path === '/v1/projects/prj_demo/triggers/sub_missing' && init?.method === 'DELETE') {
        return { ok: true };
      }
      if (path.includes('/deliveries')) {return { deliveries: [] };}
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    renderPage();
    expect(await screen.findByText('Source unavailable')).toBeTruthy();
    const marketplaceLink = screen.getByRole('link', { name: 'Open in Marketplace' });
    expect(marketplaceLink.getAttribute('href')).toBe('/marketplace/package/@kb-labs/release');

    fireEvent.click(screen.getByRole('button', { name: 'Remove trigger' }));
    expect(await screen.findByText(/Remove trigger “Orphan Trigger”\?/i)).toBeTruthy();
    const confirmButtons = screen.getAllByRole('button', { name: 'Remove trigger' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/projects/prj_demo/triggers/sub_missing',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
    expect(screen.queryByText('Orphan Trigger')).toBeNull();
  });

  it('renders plain-language explanations for all domain delivery reason codes', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/triggers')) {return { triggers: [] };}
      if (path.includes('/deliveries')) {
        return {
          deliveries: [
            { deliveryId: 'd1', eventId: 'e1', subscriptionId: 's1', status: 'suppressed', reason: 'concurrency_skip', createdAt: Date.now() },
            { deliveryId: 'd2', eventId: 'e2', subscriptionId: 's1', status: 'suppressed', reason: 'cooldown', createdAt: Date.now() },
            { deliveryId: 'd3', eventId: 'e3', subscriptionId: 's1', status: 'expired', reason: 'source_unavailable', createdAt: Date.now() },
            { deliveryId: 'd4', eventId: 'e4', subscriptionId: 's1', status: 'suppressed', reason: 'missed_while_paused', createdAt: Date.now() },
          ],
        };
      }
      if (path.endsWith('/trigger-proposals')) {return { proposals: [] };}
      if (path === '/v1/connections') {return { connections: [] };}
      return {};
    });

    render(
      <MemoryRouter initialEntries={['/p/workflows/triggers?tab=deliveries']}>
        <WorkflowsTriggers />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Skipped because another run for this group is already in progress.')).toBeTruthy();
    expect(screen.getByText('Skipped during the cooldown window to avoid duplicate runs.')).toBeTruthy();
    expect(screen.getByText('Event source plugin is unavailable or uninstalled.')).toBeTruthy();
    expect(screen.getByText('Missed while this trigger was paused. Replay if still needed.')).toBeTruthy();
  });
});
