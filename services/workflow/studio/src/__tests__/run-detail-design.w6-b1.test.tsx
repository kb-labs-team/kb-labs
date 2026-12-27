// @vitest-environment jsdom
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { StepArtifact, StepRun, WorkflowRun } from '@kb-labs/workflow-contracts';

import { MemoryRouter } from 'react-router-dom';
import { DashboardView } from '../components/dashboard/DashboardView.js';
import { RunArtifacts } from '../components/artifacts/RunArtifacts.js';

const timestamp = '2026-12-15T10:00:00.000Z';

function run(
  status: 'success' | 'running' | 'failed',
  stepStatus: StepRun['status'],
  outputs: Record<string, unknown> = {},
  artifacts?: Record<string, StepArtifact>,
): WorkflowRun {
  return {
    id: 'run-component-fixture', tenantId: 'default', name: 'design-fixture', version: '1',
    status, eventSequence: 1, createdAt: timestamp, queuedAt: timestamp, startedAt: timestamp,
    ...(status === 'running' ? {} : { finishedAt: timestamp }), durationMs: 4000,
    trigger: { type: 'manual' },
    jobs: [{
      id: 'job-main', runId: 'run-component-fixture', tenantId: 'default', jobName: 'main',
      status, eventSequence: 1, runsOn: 'local', artifacts: {},
      queuedAt: timestamp, attempt: 0, hooks: {},
      steps: [{
        id: 'step-report', runId: 'run-component-fixture', jobId: 'job-main',
        name: 'Build report', index: 0, status: stepStatus, eventSequence: 1,
        queuedAt: timestamp, attempt: 0,
        spec: { id: 'step-report', name: 'Build report', uses: 'builtin:shell', summary: 'Build report', ...(artifacts ? { artifacts } : {}) },
        outputs,
        ...(stepStatus === 'failed' ? { error: { message: 'Fixture failure reason' } } : {}),
      }],
    }],
  };
}

describe('Workflow run detail presentation against real components', () => {
  // case: S-021.8
  it('selects a step and shows its captured output, with captured output distinct from artifacts', () => {
    const onOpenLogs = vi.fn();
    render(<MemoryRouter>
      <DashboardView run={run('success', 'success', { stdout: 'Report captured' })} events={[]} />
      <RunArtifacts run={run('success', 'success', { stdout: 'Report captured' })} onOpenLogs={onOpenLogs} />
    </MemoryRouter>);
    expect(screen.getByLabelText('Selected step result').textContent).toContain('Report captured');
    expect(screen.getByText('No declared artifacts')).toBeTruthy();
    expect(screen.getByText('Captured step output is not a published artifact.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View run logs' }));
    expect(onOpenLogs).toHaveBeenCalledOnce();
  });

  // case: S-021.11
  it('shows the running and failed step states with their corresponding output guidance', () => {
    const { rerender } = render(<MemoryRouter><DashboardView run={run('running', 'running')} events={[]} /></MemoryRouter>);
    expect(screen.getByText('Waiting for output…')).toBeTruthy();
    rerender(<MemoryRouter><DashboardView run={run('failed', 'failed')} events={[]} /></MemoryRouter>);
    expect(screen.getByRole('alert').textContent).toContain('Fixture failure reason');
  });

  // case: S-021.10
  it('keeps declared JSON results available when another artifact source is missing', () => {
    render(<RunArtifacts run={run('success', 'success', { report: { title: 'Run report', count: 3 } }, {
      report: { type: 'json', label: 'Report JSON', source: 'steps.step-report.outputs.report' },
      missing: { type: 'json', label: 'Missing JSON', source: 'steps.step-report.outputs.missing' },
    })} onOpenLogs={vi.fn()} />);
    expect(screen.getByText('Report JSON')).toBeTruthy();
    expect(screen.getAllByText('From Build report')).toHaveLength(2);
    expect(screen.getByText(/Source unavailable: steps.step-report.outputs.missing/)).toBeTruthy();
  });
});
