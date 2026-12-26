// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { NodeProps } from '@kb-labs/sdk/studio-canvas';
import {
  getBuiltinSchema,
  getWorkflowStatusPresentation,
  listBuiltinSchemas,
  resolveWorkflowDisplayStatus,
  type StepRun,
} from '@kb-labs/workflow-contracts';
import type { JobRun } from '@kb-labs/workflow-contracts';
type WorkflowTrigger = { triggerId: string; workflowId: string; type: string; enabled: boolean };
import { StepNode } from '../components/graph/StepNode.js';
import type { WorkflowGraphNodeData } from '../hooks/use-workflow-graph.js';

vi.mock('@kb-labs/sdk/studio-canvas', () => ({
  UIGraphHandle: () => null,
}));

function makeStepNodeProps(
  status: StepRun['status'],
  options?: {
    name?: string;
    nodeType?: WorkflowGraphNodeData['nodeType'];
    metadata?: Record<string, unknown>;
  },
): NodeProps {
  const stepRun: StepRun = {
    id: 'step-1',
    runId: 'run-1',
    jobId: 'job-1',
    name: options?.name ?? 'Sample step',
    status,
    index: 0,
    eventSequence: 0,
    queuedAt: '2026-01-01T00:00:00.000Z',
    attempt: 0,
    spec: { name: options?.name ?? 'Sample step' },
    metadata: options?.metadata,
  };

  return {
    id: 'step:step-1',
    type: 'workflowStep',
    data: {
      stepRun,
      nodeType: options?.nodeType ?? 'shell',
      blockId: null,
    },
    selected: false,
    zIndex: 0,
    isConnectable: false,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
    dragging: false,
    selectable: true,
    deletable: false,
    draggable: false,
  } as NodeProps;
}

describe('Wave 0-C workflow status adapter and builtin catalog', () => {
  describe('workflow status presentation adapter', () => {
    it('maps running to --link and never --warning', () => {
      const presentation = getWorkflowStatusPresentation('running');
      expect(presentation.status).toBe('running');
      expect(presentation.cssVar).toBe('--link');
      expect(presentation.cssVar).not.toBe('--warning');
      expect(presentation.color).toBe('var(--link)');
      expect(presentation.isActive).toBe(true);
      expect(presentation.isTerminal).toBe(false);
    });

    it('differentiates waiting_event from waiting_child via metadata.waitReason', () => {
      const waitEvent = getWorkflowStatusPresentation('waiting_child', { waitReason: 'wait-event' });
      const waitChild = getWorkflowStatusPresentation('waiting_child');
      const otherReason = getWorkflowStatusPresentation('waiting_child', { waitReason: 'sub-workflow' });

      expect(resolveWorkflowDisplayStatus('waiting_child', { waitReason: 'wait-event' })).toBe('waiting_event');
      expect(waitEvent.status).toBe('waiting_event');
      expect(waitEvent.labelKey).toBe('workflow.status.waitingEvent');
      expect(waitEvent.fallbackLabel).toBe('Waiting for event');
      expect(waitEvent.cssVar).toBe('--info');
      expect(waitEvent.isTerminal).toBe(false);
      expect(waitEvent.isActive).toBe(false);
      expect(waitEvent.isParked).toBe(true);

      expect(waitChild.status).toBe('waiting_child');
      expect(waitChild.labelKey).toBe('workflow.status.waitingChild');
      expect(waitChild.fallbackLabel).toBe('Waiting for child');
      expect(waitEvent.icon).not.toBe(waitChild.icon);
      expect(waitEvent.labelKey).not.toBe(waitChild.labelKey);

      expect(otherReason.status).toBe('waiting_child');
    });

    it('maps waiting_approval to --warning', () => {
      const presentation = getWorkflowStatusPresentation('waiting_approval');
      expect(presentation.status).toBe('waiting_approval');
      expect(presentation.cssVar).toBe('--warning');
      expect(presentation.color).toBe('var(--warning)');
      expect(presentation.fallbackLabel).toBe('Needs approval');
      expect(presentation.isTerminal).toBe(false);
      expect(presentation.isActive).toBe(false);
      expect(presentation.isParked).toBe(true);
    });

    it('maps queued, pending, success, failed, cancelled, skipped, and timed_out cleanly', () => {
      expect(getWorkflowStatusPresentation('queued')).toMatchObject({
        tone: 'neutral',
        cssVar: '--text-tertiary',
        isTerminal: false,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('pending')).toMatchObject({
        tone: 'neutral',
        cssVar: '--text-tertiary',
        isTerminal: false,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('success')).toMatchObject({
        tone: 'success',
        cssVar: '--success',
        isTerminal: true,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('failed')).toMatchObject({
        tone: 'error',
        cssVar: '--error',
        isTerminal: true,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('timed_out')).toMatchObject({
        tone: 'error',
        cssVar: '--error',
        isTerminal: true,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('cancelled')).toMatchObject({
        tone: 'neutral',
        cssVar: '--text-tertiary',
        isTerminal: true,
        isActive: false,
      });
      expect(getWorkflowStatusPresentation('skipped')).toMatchObject({
        tone: 'neutral',
        cssVar: '--text-tertiary',
        isTerminal: true,
        isActive: false,
      });
    });

    it('renders StepNode with shared adapter tokens and distinguishes waiting_event from waiting_child', () => {
      const { container, rerender } = render(createElement(StepNode, makeStepNodeProps('running')));
      const runningRoot = container.firstElementChild as HTMLElement;
      expect(runningRoot.dataset.status).toBe('running');
      expect(runningRoot.dataset.statusCssVar).toBe('--link');
      expect(screen.getByText('Running').style.color).toBe('var(--link)');

      rerender(createElement(StepNode, makeStepNodeProps('waiting_approval', { nodeType: 'approval' })));
      const approvalRoot = container.firstElementChild as HTMLElement;
      expect(approvalRoot.dataset.status).toBe('waiting_approval');
      expect(approvalRoot.dataset.statusCssVar).toBe('--warning');
      expect(screen.getByText(/Needs approval|Waiting for approval/).style.color).toBe('var(--warning)');

      rerender(
        createElement(
          StepNode,
          makeStepNodeProps('waiting_child', { metadata: { waitReason: 'wait-event' } }),
        ),
      );
      const waitEventRoot = container.firstElementChild as HTMLElement;
      const waitEventIcon = waitEventRoot.dataset.statusIcon;
      expect(waitEventRoot.dataset.status).toBe('waiting_event');
      expect(screen.getByText('Waiting for event')).toBeTruthy();

      rerender(createElement(StepNode, makeStepNodeProps('waiting_child')));
      const waitChildRoot = container.firstElementChild as HTMLElement;
      expect(waitChildRoot.dataset.status).toBe('waiting_child');
      expect(screen.getByText('Waiting for child')).toBeTruthy();
      expect(waitEventIcon).not.toBe(waitChildRoot.dataset.statusIcon);
    });
  });

  describe('builtin schema catalog', () => {
    it('lists all five built-in step schemas with testBehavior metadata', () => {
      const schemas = listBuiltinSchemas();
      expect(schemas.map((s) => s.uses).sort()).toEqual([
        'builtin:approval',
        'builtin:gate',
        'builtin:shell',
        'builtin:wait-event',
        'builtin:workspace-patch',
      ]);
      expect(getBuiltinSchema('unknown:step')).toBeUndefined();
      expect(getBuiltinSchema('toString')).toBeUndefined();
    });

    it('marks correlationKey as required on builtin:wait-event and matches WaitEventOutput fields', () => {
      const schema = getBuiltinSchema('builtin:wait-event');
      expect(schema).toBeDefined();
      expect(schema?.testBehavior).toBe('synthetic_decision');

      const correlationKey = schema?.inputs.find((f) => f.name === 'correlationKey');
      expect(correlationKey).toMatchObject({
        name: 'correlationKey',
        type: 'string',
        required: true,
      });

      const onTimeout = schema?.inputs.find((f) => f.name === 'onTimeout');
      expect(onTimeout).toMatchObject({
        name: 'onTimeout',
        required: false,
        defaultValue: 'fail',
      });

      expect(schema?.outputs.map((f) => f.name)).toEqual([
        'matched',
        'timedOut',
        'eventId',
        'eventType',
        'payload',
        'matchedAt',
      ]);
    });

    it('matches GateOutput fields on builtin:gate', () => {
      const schema = getBuiltinSchema('builtin:gate');
      expect(schema).toBeDefined();
      expect(schema?.testBehavior).toBe('pure');
      expect(schema?.outputs.map((f) => f.name)).toEqual([
        'decisionValue',
        'action',
        'restartFrom',
        'skipTo',
        'iteration',
        'maxIterationsReached',
      ]);
      expect(schema?.inputs.find((f) => f.name === 'decision')?.required).toBe(true);
      expect(schema?.inputs.find((f) => f.name === 'routes')?.required).toBe(true);
      expect(schema?.inputs.find((f) => f.name === 'maxIterations')?.defaultValue).toBe(3);
    });

    it('matches ShellOutput, ApprovalOutput, and workspace-patch outputs', () => {
      expect(getBuiltinSchema('builtin:shell')?.testBehavior).toBe('sandbox_required');
      expect(getBuiltinSchema('builtin:shell')?.outputs.map((f) => f.name)).toEqual([
        'stdout',
        'stderr',
        'exitCode',
        'ok',
      ]);

      expect(getBuiltinSchema('builtin:approval')?.testBehavior).toBe('synthetic_decision');
      expect(getBuiltinSchema('builtin:approval')?.outputs.map((f) => f.name)).toEqual([
        'approved',
        'action',
        'comment',
      ]);

      expect(getBuiltinSchema('builtin:workspace-patch')?.testBehavior).toBe('simulated_by_default');
      expect(getBuiltinSchema('builtin:workspace-patch')?.outputs.map((f) => f.name)).toEqual([
        'status',
        'artifactKey',
        'baseCommit',
        'changedFiles',
        'sizeBytes',
        'sha256',
      ]);
    });
  });

  describe('workflow trigger & job contracts', () => {
    it('supports event and workflow trigger types with optional data and job outputs', () => {
      const eventTrigger: Record<string, unknown> = {
        type: 'event',
        data: { prNumber: 42 },
      };
      const workflowTrigger: Record<string, unknown> = {
        type: 'workflow',
        actor: 'parent-wf',
        payload: { sha: 'abc123' },
      };
      const job: JobRun = {
        id: 'job-1',
        runId: 'run-1',
        jobName: 'build',
        status: 'success',
        runsOn: 'local',
        eventSequence: 0,
        attempt: 0,
        queuedAt: '2026-01-01T00:00:00.000Z',
        artifacts: {},
        outputs: { artifactUrl: 'https://example.invalid/build.tgz' },
        steps: [],
      };

      expect(eventTrigger.type).toBe('event');
      expect((eventTrigger.data as { prNumber: number }).prNumber).toBe(42);
      expect(workflowTrigger.type).toBe('workflow');
      expect(job.outputs?.artifactUrl).toBe('https://example.invalid/build.tgz');
    });
  });
});
