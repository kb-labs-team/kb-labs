// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterSetupCard,
  LogSummaryCard,
  WorkflowDraftCard,
  WorkflowRunCard,
} from '../OutcomeCards.js';

const mockNavigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mockNavigate,
}));

beforeEach(() => {
  mockNavigate.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('OutcomeCards', () => {
  it('WorkflowDraftCard renders steps, approves valid digest, and blocks unsafe destinations', () => {
    const onApproveDigest = vi.fn();
    const onInspectYaml = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <WorkflowDraftCard
          title="Deploy pipeline"
          destination="/p/workflows/deploy"
          baseDocumentHash="abcdef1234567890"
          finalDigest="9999888877776666"
          steps={[
            { id: 'build', label: 'Build bundle' },
            { id: 'test', label: 'Run tests', needs: ['build'] },
          ]}
          addedPermissions={['net:publish']}
          onApproveDigest={onApproveDigest}
          onInspectYaml={onInspectYaml}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Deploy pipeline')).toBeInTheDocument();
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Build bundle')).toBeInTheDocument();
    expect(screen.getByText('New permissions: net:publish')).toBeInTheDocument();
    expect(screen.getByText('base abcdef12 · digest 99998888')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Approve digest' }));
    expect(onApproveDigest).toHaveBeenCalledWith('9999888877776666');

    fireEvent.click(screen.getByRole('button', { name: 'Open in Studio' }));
    expect(mockNavigate).toHaveBeenCalledWith('/p/workflows/deploy');

    fireEvent.click(screen.getByRole('button', { name: 'Open YAML / diff' }));
    expect(onInspectYaml).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <WorkflowDraftCard
          title="Deploy pipeline"
          destination="https://evil.example/steal"
          baseDocumentHash="abcdef1234567890"
          finalDigest="9999888877776666"
          approvedDigest="9999888877776666"
          validationErrors={['Missing trigger']}
          steps={[{ id: 'build', label: 'Build bundle' }]}
          onApproveDigest={onApproveDigest}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Approved digest')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Missing trigger');
    expect(screen.queryByRole('button', { name: 'Approve digest' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in Studio' })).toBeNull();
  });

  it('WorkflowRunCard displays run metadata, safe navigation, and replay actions', () => {
    const onReplayOriginal = vi.fn();
    const onRunAgain = vi.fn();
    const onRerunFromHere = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <WorkflowRunCard
          runId="run-42"
          workflowName="Nightly CI"
          status="failed"
          destination="/p/workflows/runs/run-42"
          durationMs={3450}
          failedStep="lint"
          onReplayOriginal={onReplayOriginal}
          onRunAgain={onRunAgain}
          onRerunFromHere={onRerunFromHere}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Nightly CI')).toBeInTheDocument();
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByText('run-42 · 3.5s · lint')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open run' }));
    expect(mockNavigate).toHaveBeenCalledWith('/p/workflows/runs/run-42');

    fireEvent.click(screen.getByRole('button', { name: 'Replay original' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rerun from here' }));
    expect(onReplayOriginal).toHaveBeenCalledTimes(1);
    expect(onRunAgain).toHaveBeenCalledTimes(1);
    expect(onRerunFromHere).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <WorkflowRunCard
          runId="run-43"
          workflowName="Nightly CI"
          status="completed"
          destination="//evil.example"
          onRerunFromHere={onRerunFromHere}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: 'Open run' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rerun from here' })).toBeNull();
  });

  it('LogSummaryCard renders data-free denied state, counts, empty window, and safe href fallback', () => {
    const { rerender } = render(
      <MemoryRouter>
        <LogSummaryCard
          denied
          counts={{ warn: 5, error: 2, fatal: 1 }}
          topSources={['api']}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Insufficient permissions');
    expect(screen.queryByText(/error: 2/)).toBeNull();
    expect(screen.queryByText('api')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in Logs' })).toBeNull();

    rerender(
      <MemoryRouter>
        <LogSummaryCard
          windowStartUtc="2026-01-01T00:00Z"
          windowEndUtc="2026-01-01T01:00Z"
          counts={{ warn: 3, error: 1, fatal: 0 }}
          topSources={['gateway', 'worker']}
          truncated
          logsHref="/observability/logs?level=error"
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('Partial window')).toBeInTheDocument();
    expect(screen.getByText('2026-01-01T00:00Z → 2026-01-01T01:00Z')).toBeInTheDocument();
    expect(screen.getByText('warn: 3')).toBeInTheDocument();
    expect(screen.getByText('error: 1')).toBeInTheDocument();
    expect(screen.getByText('fatal: 0')).toBeInTheDocument();
    expect(screen.getByText('gateway, worker')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open in Logs' }));
    expect(mockNavigate).toHaveBeenCalledWith('/observability/logs?level=error');

    rerender(
      <MemoryRouter>
        <LogSummaryCard counts={{ warn: 0, error: 0, fatal: 0 }} logsHref="javascript:alert(1)" />
      </MemoryRouter>,
    );

    expect(screen.getByText('No matching errors in this time window.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Logs' }));
    expect(mockNavigate).toHaveBeenLastCalledWith('/observability/logs');
  });

  it('AdapterSetupCard distinguishes staged, active, and verified states', () => {
    const onBind = vi.fn();
    const onDecline = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <AdapterSetupCard
          adapterName="redis-cache"
          stage="staged"
          onBind={onBind}
          onDecline={onDecline}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('staged')).toBeInTheDocument();
    expect(screen.getByText(/No implicit host restart/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bind adapter' }));
    expect(onDecline).toHaveBeenCalledTimes(1);
    expect(onBind).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <AdapterSetupCard adapterName="redis-cache" stage="active" />
      </MemoryRouter>,
    );
    expect(screen.getByText('active')).toBeInTheDocument();
    expect(screen.getByText('Active in project configuration.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bind adapter' })).toBeNull();

    rerender(
      <MemoryRouter>
        <AdapterSetupCard adapterName="redis-cache" stage="active" consumerVerified />
      </MemoryRouter>,
    );
    expect(screen.getByText('Active and verified by a real consumer.')).toBeInTheDocument();
  });
});
