// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskPlan } from '../../contracts/index.js';
import { PlanApprovalCard } from './PlanApprovalCard';

const mutate = vi.fn<(method: string, url: string, body: unknown) => Promise<unknown>>();

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/studio')>()),
  useMutateData: (url: string, method: string) => ({
    isLoading: false,
    mutateAsync: (body: unknown) => mutate(method, url, body),
  }),
}));

const samplePlan: TaskPlan = {
  id: 'plan-card-1',
  sessionId: 'chat-1',
  task: 'Add search endpoint',
  mode: 'plan',
  complexity: 'small',
  status: 'draft',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  phases: [
    {
      id: 'p1',
      name: 'Backend',
      description: 'Implement handler',
      dependencies: [],
      status: 'pending',
      steps: [
        { id: 's1', action: 'Add handler', status: 'pending', estimatedMinutes: 5 },
      ],
    },
  ],
};

beforeEach(() => {
  mutate.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('PlanApprovalCard (S-509.4)', () => {
  // case: S-509.4
  it('approves and executes in one click and sends inline revision feedback', async () => {
    const onStarted = vi.fn();
    const onChanged = vi.fn();
    mutate.mockResolvedValue({ runId: 'run-plan-1', revision: 'rev-2' });

    render(
      <PlanApprovalCard
        sessionId="chat-1"
        plan={samplePlan}
        revision="rev-1"
        disabled={false}
        access="ask"
        model={{ tier: 'medium', effort: 'default' }}
        onStarted={onStarted}
        onChanged={onChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Approve & Run' }));
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(
        'POST',
        '/v1/plugins/agents/sessions/chat-1/plan/approve-and-execute',
        expect.objectContaining({ revision: 'rev-1' }),
      );
      expect(onStarted).toHaveBeenCalledWith('run-plan-1');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    const input = screen.getByRole('textbox', { name: 'Plan revision feedback' });
    fireEvent.change(input, { target: { value: 'Add negative test cases' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send feedback' }));
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledWith(
        'POST',
        '/v1/plugins/agents/sessions/chat-1/plan/feedback',
        expect.objectContaining({ revision: 'rev-1', feedback: 'Add negative test cases' }),
      );
    });
  });
});
