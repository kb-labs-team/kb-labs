// @vitest-environment jsdom
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { WorkflowRun } from '@kb-labs/workflow-contracts';

const drawerSpy = vi.hoisted(() => ({ lastStepStatus: undefined as string | undefined }));

vi.mock('react-router-dom', () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  Link: ({ to, children }: { to: string; children?: React.ReactNode }) =>
    React.createElement('a', { href: to }, children),
}));

vi.mock('@kb-labs/sdk/studio', () => ({
  useFormatters: () => ({
    locale: 'en',
    formatDate: (v?: string | number | Date | null) => (v ? String(v) : '—'),
  }),
  useElapsedTimer: () => null,
  usePluginI18n: () => ({
    locale: 'en',
    t: (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key,
  }),
  UIAccordion: ({ items }: { items: Array<{ key: string; label: string; children: React.ReactNode }> }) =>
    React.createElement('div', null, items.map((item) => React.createElement('div', { key: item.key }, item.label, item.children))),
  UIAlert: ({ message }: { message: React.ReactNode }) => React.createElement('div', { role: 'alert' }, message),
  UIButton: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, children),
  UICard: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  UICodeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
  UITag: ({ children }: { children?: React.ReactNode }) => React.createElement('span', null, children),
}));

vi.mock('../components/pipeline/StepDetailDrawer', () => ({
  StepDetailDrawer: ({ step, open }: { step: { status: string } | null; open: boolean }) => {
    drawerSpy.lastStepStatus = open && step ? step.status : undefined;
    return open && step ? React.createElement('div', { 'data-testid': 'drawer-step-status' }, step.status) : null;
  },
}));

vi.mock('../components/shared/JobSelector', () => ({ JobSelector: () => null }));

import { PipelineView } from '../components/pipeline/PipelineView.js';

if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

describe('PipelineView status parity with StepDetailDrawer', () => {
  it('passes derived cancelled status (not raw queued) to StepDetailDrawer on a failed run', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const run: WorkflowRun = {
      id: 'run-failed-1',
      name: 'ci',
      tenantId: 'default',
      version: '1.0.0',
      status: 'failed',
      eventSequence: 0,
      createdAt: ts,
      queuedAt: ts,
      trigger: { type: 'manual' },
      jobs: [
        {
          id: 'job-1',
          runId: 'run-failed-1',
          tenantId: 'default',
          jobName: 'build',
          status: 'failed',
          eventSequence: 0,
          runsOn: 'local',
          queuedAt: ts,
          attempt: 0,
          hooks: {},
          steps: [
            {
              id: 'step-unstarted',
              runId: 'run-failed-1',
              jobId: 'job-1',
              name: 'Deploy',
              index: 0,
              status: 'queued',
              eventSequence: 0,
              queuedAt: ts,
              attempt: 0,
              spec: { name: 'Deploy', uses: 'builtin:shell' },
            },
          ],
        },
      ],
    };

    render(<PipelineView run={run} events={[]} />);
    expect(screen.getByText('Cancelled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByTestId('drawer-step-status').textContent).toBe('cancelled');
    expect(drawerSpy.lastStepStatus).toBe('cancelled');
  });
});
