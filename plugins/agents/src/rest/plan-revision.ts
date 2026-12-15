import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { TaskPlan, TaskSpec } from '../contracts/index.js';

export function planRevision(plan: TaskPlan, spec?: unknown): string {
  const { status: _status, updatedAt: _updated, approvedAt: _approved,
    approvalComment: _comment, approvalRevision: _revision, ...content } = plan;
  return createHash('sha256').update(JSON.stringify({ plan: content, spec: spec ?? null })).digest('hex');
}

export function isApprovedRevision(plan: TaskPlan, revision: string | undefined, spec?: unknown): boolean {
  return plan.status === 'approved' && !!revision &&
    plan.approvalRevision === revision && planRevision(plan, spec) === revision;
}

export function approvePlan(plan: TaskPlan, spec: unknown, comment: string): TaskPlan {
  const approvedAt = new Date().toISOString();
  return {
    ...plan, status: 'approved', approvedAt, updatedAt: approvedAt,
    approvalComment: comment, approvalRevision: planRevision(plan, spec),
  };
}

export function approvedExecutionTask(plan: TaskPlan, revision: string | undefined, spec?: TaskSpec): string {
  if (!isApprovedRevision(plan, revision, spec)) {
    throw new Error('Plan approval is missing or stale. Approve the current plan and specification before execution.');
  }
  return spec?.markdown ? buildExecutionTaskWithSpec(plan, spec) : buildExecutionTask(plan);
}

export async function readPlanSpec(path: string): Promise<unknown | undefined> {
  try { return JSON.parse(await fs.readFile(path, 'utf8')) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return undefined; }
    throw error;
  }
}

const lockKey = '__kb_agent_plan_locks__';
export async function withPlanLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const global = globalThis as Record<string, unknown>;
  if (!global[lockKey]) { global[lockKey] = new Map<string, Promise<void>>(); }
  const locks = global[lockKey] as Map<string, Promise<void>>;
  const previous = locks.get(path) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const tail = current.then(() => undefined, () => undefined);
  locks.set(path, tail);
  try { return await current; }
  finally { if (locks.get(path) === tail) { locks.delete(path); } }
}

export function buildExecutionTask(plan: TaskPlan): string {
  const phaseLines = plan.phases.map((phase, idx) => {
    const steps = phase.steps
      .map((step, stepIdx) => {
        const tool = step.tool || 'n/a';
        return `    ${stepIdx + 1}. ${step.action} [tool: ${tool}]`;
      })
      .join('\n');
    return `${idx + 1}. ${phase.name}\n${steps || '    (no steps)'}`;
  }).join('\n');

  return [
    `Execute the approved implementation plan for task: ${plan.task}`,
    '',
    'Follow phase order and dependencies. Update progress with concrete results.',
    '',
    `Plan ID: ${plan.id}`,
    `Complexity: ${plan.complexity}`,
    `Estimated Duration: ${plan.estimatedDuration || 'Unknown'}`,
    '',
    'Approved plan text:',
    plan.markdown || '(No additional plan text)',
    '',
    'Phases:',
    phaseLines,
    '',
    'Requirements:',
    '- Execute plan steps pragmatically; adapt only when blocked.',
    '- Keep outputs concrete: changed files, commands run, verification results.',
  ].join('\n');
}

export function buildExecutionTaskWithSpec(plan: TaskPlan, spec: TaskSpec): string {
  return [
    `Execute the approved implementation plan for task: ${plan.task}`,
    '',
    `Plan ID: ${plan.id}`,
    `Complexity: ${plan.complexity}`,
    '',
    'Approved plan text:',
    plan.markdown || '(No additional plan text)',
    '',
    '## DETAILED SPECIFICATION (exact changes)',
    '',
    'A detailed spec was generated and verified. Apply these exact changes:',
    '',
    spec.markdown || '(no spec markdown available)',
    '',
    'Requirements:',
    '- Apply the before/after diffs from the spec as precisely as possible.',
    '- Verify each change after applying it.',
    '- If the spec code doesn\'t match the current file (file was modified since spec), adapt minimally.',
    '- Keep outputs concrete: changed files, commands run, verification results.',
  ].join('\n');
}

