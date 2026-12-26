/**
 * Builds a node/edge graph of a job's steps for the Run Detail Graph view,
 * backed by the unified `@kb-labs/sdk/studio-canvas` (`UIGraphCanvas` + ELK) engine.
 */

import { useMemo } from 'react';
import type { UIGraphEdgeInput, UIGraphNodeInput } from '@kb-labs/sdk/studio-canvas';
import type { WorkflowRun, JobRun, StepRun } from '@kb-labs/workflow-contracts';

export type WorkflowGraphNodeType = 'shell' | 'approval' | 'gate' | 'fail';

export interface WorkflowGraphNodeData extends Record<string, unknown> {
  stepRun: StepRun;
  nodeType: WorkflowGraphNodeType;
  blockId: string | null;
  iterations?: number;
  maxIterations?: number;
  branchCount?: number;
}

export type WorkflowGraphEdgeKind = 'next' | 'skipTo' | 'restartFrom';

export interface WorkflowGraphEdgeData extends Record<string, unknown> {
  kind: WorkflowGraphEdgeKind;
}

export interface WorkflowGraphModel {
  nodes: UIGraphNodeInput<WorkflowGraphNodeData>[];
  edges: UIGraphEdgeInput<WorkflowGraphEdgeData>[];
}

export const RUN_STEP_NODE_WIDTH = 224;

type GateRouteAction =
  | 'continue'
  | 'fail'
  | { restartFrom: string; context?: Record<string, unknown> }
  | { skipTo: string };

function isGateStep(step: StepRun): boolean {
  return step.spec?.uses === 'builtin:gate';
}

function isApprovalStep(step: StepRun): boolean {
  return step.spec?.uses === 'builtin:approval';
}

function nodeTypeFor(step: StepRun): WorkflowGraphNodeType {
  if (isGateStep(step)) {
    return 'gate';
  }
  if (isApprovalStep(step)) {
    return 'approval';
  }
  return 'shell';
}

function resolveTargetIndex(steps: StepRun[], target: string): number {
  return steps.findIndex(
    (s) =>
      s.spec?.id === target ||
      s.id.endsWith(`:${target}`) ||
      s.name.toLowerCase() === target.toLowerCase(),
  );
}

function getRoutes(step: StepRun): Record<string, GateRouteAction> | null {
  const routes = step.spec?.with?.routes as Record<string, GateRouteAction> | undefined;
  return routes ?? null;
}

function getMaxIterations(step: StepRun): number | undefined {
  const max = step.spec?.with?.maxIterations;
  return typeof max === 'number' ? max : undefined;
}

function getIterations(step: StepRun): number | undefined {
  const meta = step.metadata as Record<string, unknown> | undefined;
  const value = meta?.iterations;
  return typeof value === 'number' ? value : undefined;
}

function computeBlocks(steps: StepRun[]): (string | null)[] {
  const blockIds: (string | null)[] = [];
  let currentIf: string | undefined;
  let currentBlockId: string | null = null;
  let blockCounter = 0;

  for (const step of steps) {
    const stepIf = step.spec?.if;
    if (stepIf && stepIf === currentIf) {
      blockIds.push(currentBlockId);
    } else if (stepIf) {
      blockCounter += 1;
      currentBlockId = `block-${blockCounter}`;
      currentIf = stepIf;
      blockIds.push(currentBlockId);
    } else {
      currentIf = undefined;
      currentBlockId = null;
      blockIds.push(null);
    }
  }
  return blockIds;
}

function estimateStepHeight(step: StepRun, maxIterations?: number): number {
  let height = 64;
  if (isGateStep(step) && maxIterations !== undefined) {
    height += 20;
  }
  const isSkipped = step.status === 'skipped' || step.status === 'cancelled';
  if (isSkipped && step.skipReason) {
    height += 20;
  }
  return height;
}

export function buildStepGraph(job: JobRun): WorkflowGraphModel {
  const steps = job.steps;
  const blockIds = computeBlocks(steps);

  const nodes: UIGraphNodeInput<WorkflowGraphNodeData>[] = steps.map((step, i) => {
    const maxIterations = isGateStep(step) ? getMaxIterations(step) : undefined;
    return {
      id: `step:${step.id}`,
      type: 'workflowStep',
      width: RUN_STEP_NODE_WIDTH,
      height: estimateStepHeight(step, maxIterations),
      layerConstraint: i === 0 ? 'FIRST' : undefined,
      draggable: false,
      data: {
        stepRun: step,
        nodeType: nodeTypeFor(step),
        blockId: blockIds[i] ?? null,
        iterations: isGateStep(step) ? getIterations(step) : undefined,
        maxIterations,
      },
    };
  });

  const edges: UIGraphEdgeInput<WorkflowGraphEdgeData>[] = [];
  const branchCountByStepId = new Map<string, number>();
  let seq = 0;
  const nextEdgeId = () => `e${seq++}`;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step) {
      continue;
    }
    const sourceId = `step:${step.id}`;

    if (!isGateStep(step)) {
      const next = steps[i + 1];
      if (next) {
        edges.push({
          id: nextEdgeId(),
          source: sourceId,
          target: `step:${next.id}`,
          variant: 'default',
          data: { kind: 'next' },
        });
      }
      continue;
    }

    const routes = getRoutes(step);
    if (!routes || Object.keys(routes).length === 0) {
      const next = steps[i + 1];
      if (next) {
        edges.push({
          id: nextEdgeId(),
          source: sourceId,
          target: `step:${next.id}`,
          variant: 'default',
          data: { kind: 'next' },
        });
      }
      continue;
    }

    let continueEdgeAdded = false;

    for (const [decisionKey, action] of Object.entries(routes)) {
      if (action === 'continue') {
        if (continueEdgeAdded) {
          continue;
        }
        const next = steps[i + 1];
        if (next) {
          edges.push({
            id: nextEdgeId(),
            source: sourceId,
            target: `step:${next.id}`,
            variant: 'default',
            data: { kind: 'next' },
          });
          continueEdgeAdded = true;
        }
        continue;
      }
      if (action === 'fail') {
        continue;
      }
      if (typeof action === 'object' && action !== null && 'restartFrom' in action) {
        const targetIdx = resolveTargetIndex(steps, action.restartFrom);
        const target = steps[targetIdx];
        if (target) {
          edges.push({
            id: nextEdgeId(),
            source: sourceId,
            target: `step:${target.id}`,
            variant: 'loop',
            isBackEdge: true,
            layoutIgnore: true,
            label: `${decisionKey} → ${target.name}`,
            data: { kind: 'restartFrom' },
          });
          branchCountByStepId.set(step.id, (branchCountByStepId.get(step.id) ?? 0) + 1);
        }
        continue;
      }
      if (typeof action === 'object' && action !== null && 'skipTo' in action) {
        const targetIdx = resolveTargetIndex(steps, action.skipTo);
        const target = steps[targetIdx];
        if (target) {
          edges.push({
            id: nextEdgeId(),
            source: sourceId,
            target: `step:${target.id}`,
            variant: 'skip',
            layoutIgnore: true,
            label: `${decisionKey} → ${target.name}`,
            data: { kind: 'skipTo' },
          });
          branchCountByStepId.set(step.id, (branchCountByStepId.get(step.id) ?? 0) + 1);
        }
      }
    }
  }

  for (const node of nodes) {
    if (node.data.nodeType === 'gate') {
      node.data.branchCount = branchCountByStepId.get(node.data.stepRun.id) ?? 0;
    }
  }

  return { nodes, edges };
}

export function useWorkflowGraph(
  run: WorkflowRun | null | undefined,
  jobIndex = 0,
): WorkflowGraphModel {
  return useMemo(() => {
    const empty: WorkflowGraphModel = { nodes: [], edges: [] };
    const job = run?.jobs?.[jobIndex];
    if (!job?.steps.length) {
      return empty;
    }
    return buildStepGraph(job);
  }, [run, jobIndex]);
}
