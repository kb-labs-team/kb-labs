/** @vitest-environment jsdom */
// cases: S-434.5, S-436.3, S-439.5
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { _setAuthClientForTesting } from '@/auth/shared-client';
import { AsyncEvidencePanel } from '../components/AsyncEvidencePanel';

const localeState = vi.hoisted(() => ({ current: 'en' as 'en' | 'ru' }));

vi.mock('@kb-labs/studio-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/studio-hooks')>();
  return {
    ...actual,
    useLocale: () => ({
      locale: localeState.current,
      t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key,
    }),
  };
});

const JARGON_PATTERN = /Delivery Inbox|ExecutionAuthority|\bCAS\b|policyRevision|Outbox/i;

function renderPanel() {
  return render(
    <MemoryRouter>
      <AsyncEvidencePanel projectId="prj_demo" />
    </MemoryRouter>,
  );
}

describe('AsyncEvidencePanel', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    localeState.current = 'en';
    fetchMock.mockReset();
    _setAuthClientForTesting({ fetch: fetchMock });
  });

  afterEach(() => {
    _setAuthClientForTesting(null);
  });

  it('renders nothing when there are no pending proposals or campaign rollups', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path.endsWith('/correlations')) return { rollups: [] };
      return {};
    });

    const { container } = renderPanel();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(container.innerHTML).toBe('');
  });

  it('renders Needs decision evidence cards with summary chips, preview link, cost pill, and single primary Approve CTA', async () => {
    fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/trigger-proposals')) {
        return {
          proposals: [
            {
              proposalId: 'prop_ev_1',
              title: 'Verify PR #42',
              reason: 'All checks passed with regression test attached.',
              previewUrl: 'https://pr-42.preview.example.com',
              costUsd: 0.12,
              tokensUsed: 14200,
              pausedByBudgetGuard: true,
              artifacts: [
                { id: 'a1', label: 'Tests: 18 passed', showInSummary: true },
                { id: 'a2', label: 'Internal trace', showInSummary: false },
              ],
            },
          ],
        };
      }
      if (path.endsWith('/correlations')) return { rollups: [] };
      if (path.endsWith('/trigger-proposals/prop_ev_1/approve') && init?.method === 'POST') {
        return { ok: true };
      }
      return {};
    });

    renderPanel();

    const card = await screen.findByTestId('evidence-decision-card');
    expect(card.textContent).toContain('Verify PR #42');
    expect(card.textContent).toContain('Tests: 18 passed');
    expect(card.textContent).not.toContain('Internal trace');
    expect(card.textContent).toContain('$0.12 · 14.2k tokens');
    expect(card.textContent).toContain('Paused by budget guard');

    const previewLink = screen.getByRole('link', { name: /Open Preview/i });
    expect(previewLink.getAttribute('href')).toBe('https://pr-42.preview.example.com');

    // Enforce max 1 solid primary CTA per card
    const primaryButtons = card.querySelectorAll('.ant-btn-primary');
    expect(primaryButtons.length).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/projects/prj_demo/trigger-proposals/prop_ev_1/approve',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });

  it('renders Resolved overnight campaign rollups with progress, cost total, and expandable run links', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path.endsWith('/correlations')) {
        return {
          rollups: [
            {
              correlationId: 'camp_nightly',
              title: 'Overnight CI Sweep',
              totalRuns: 4,
              succeeded: 3,
              failed: 1,
              running: 0,
              totalCostUsd: 0.48,
              totalTokens: 52100,
              runs: [
                { runId: 'run_1', workflowId: 'ci-fix', status: 'succeeded', summary: 'Fixed lint in api' },
                { runId: 'run_2', workflowId: 'ci-fix', status: 'failed', summary: 'Needs manual review' },
              ],
            },
          ],
        };
      }
      return {};
    });

    renderPanel();

    const rollup = await screen.findByTestId('campaign-rollup-card');
    expect(rollup.textContent).toContain('Overnight CI Sweep');
    expect(rollup.textContent).toContain('3 / 4 succeeded');
    expect(rollup.textContent).toContain('$0.48 · 52.1k tokens');

    fireEvent.click(screen.getByRole('button', { name: /Overnight CI Sweep/i }));
    const runLink = await screen.findByRole('link', { name: 'Fixed lint in api' });
    expect(runLink.getAttribute('href')).toBe('/p/workflows/runs/run_1');
  });

  it('normalizes Gateway { correlations: [...] } payloads into campaign rollups', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-proposals')) return { proposals: [] };
      if (path.endsWith('/correlations')) {
        return {
          ok: true,
          correlations: [
            {
              correlationId: 'corr_gw_42',
              tenantId: 'ten_demo',
              totalRuns: 3,
              succeeded: 2,
              failed: 1,
              running: 0,
              waitingApproval: 0,
              totalTokens: 18400,
              totalNodeActiveSeconds: 45,
              totalCostUsd: 0.24,
              runs: [
                {
                  runId: 'run_gw_1',
                  workflowId: 'ci-failure-auto-fix',
                  status: 'succeeded',
                  summary: 'Repaired flaky test',
                  costUsd: 0.14,
                  tokensUsed: 10400,
                  startedAt: '2026-12-26T02:00:00.000Z',
                },
                {
                  runId: 'run_gw_2',
                  workflowId: 'pr-evidence-verification',
                  status: 'failed',
                  costUsd: 0.1,
                  tokensUsed: 8000,
                  startedAt: '2026-12-26T02:05:00.000Z',
                },
              ],
            },
          ],
        };
      }
      return {};
    });

    renderPanel();

    const rollup = await screen.findByTestId('campaign-rollup-card');
    expect(rollup.textContent).toContain('corr_gw_42');
    expect(rollup.textContent).toContain('2 / 3 succeeded');
    expect(rollup.textContent).toContain('1 failed');
    expect(rollup.textContent).toContain('$0.24 · 18.4k tokens');

    fireEvent.click(screen.getByRole('button', { name: /corr_gw_42/i }));
    const firstLink = await screen.findByRole('link', { name: 'Repaired flaky test' });
    expect(firstLink.getAttribute('href')).toBe('/p/workflows/runs/run_gw_1');
    const secondLink = await screen.findByRole('link', { name: 'pr-evidence-verification' });
    expect(secondLink.getAttribute('href')).toBe('/p/workflows/runs/run_gw_2');
    expect(rollup.textContent).toContain('$0.14 · 10.4k tokens');
  });

  it('renders source, event, workflowRef, and requiredPermissions/derivedPermissions on Needs decision cards', async () => {
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-proposals')) {
        return {
          proposals: [
            {
              proposalId: 'prop_perm_card',
              title: 'Auto-fix broken CI',
              reason: 'Repeated failures on master.',
              source: 'conn:gh-main',
              event: 'workflow_run.completed',
              workflowRef: 'ci-failure-auto-fix',
              requiredPermissions: ['workflows:run', 'connections:use'],
              derivedPermissions: ['connections:use', 'repo:read'],
            },
          ],
        };
      }
      if (path.endsWith('/correlations')) return { rollups: [] };
      return {};
    });

    renderPanel();

    const card = await screen.findByTestId('evidence-decision-card');
    expect(card.textContent).toContain('conn:gh-main');
    expect(card.textContent).toContain('workflow_run.completed');
    expect(card.textContent).toContain('→ ci-failure-auto-fix');
    expect(card.textContent).toContain('Permissions:');
    expect(card.textContent).toContain('workflows:run');
    expect(card.textContent).toContain('connections:use');
    expect(card.textContent).toContain('repo:read');
    expect(screen.getAllByText('connections:use')).toHaveLength(1);
  });

  it('localizes headings and actions in Russian without raw jargon', async () => {
    localeState.current = 'ru';
    fetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/trigger-proposals')) {
        return {
          proposals: [
            {
              proposalId: 'prop_ru',
              title: 'Проверка PR',
              reason: 'Все проверки пройдены.',
            },
          ],
        };
      }
      if (path.endsWith('/correlations')) {
        return {
          rollups: [
            {
              correlationId: 'camp_ru',
              title: 'Ночная проверка',
              totalRuns: 2,
              succeeded: 2,
              failed: 0,
              running: 0,
              runs: [],
            },
          ],
        };
      }
      return {};
    });

    renderPanel();

    expect(await screen.findByText('Требуется решение')).toBeTruthy();
    expect(screen.getByText('Решено за ночь')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Одобрить' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отклонить' })).toBeTruthy();
    expect(document.body.textContent ?? '').not.toMatch(JARGON_PATTERN);
  });
});
