import { readPlanSteps } from '../planning/plan-steps.js';
import type { Phase, TaskPlan } from '../../contracts/index.js';
import type { ResultMapper, ResultMapperResult } from '../../sdk/index.js';

export interface PlanResultMapperOptions {
  task: string;
  complexity: 'simple' | 'medium' | 'complex';
  existingPlan?: TaskPlan | null;
  reviewedDraft?: () => string | undefined;
}

export function createPlanResultMapper(options: PlanResultMapperOptions): ResultMapper {
  return {
    id: 'plan-result-mapper',
    map(input) {
      const sessionId = input.sessionId ?? options.existingPlan?.sessionId ?? `session-${Date.now()}`;
      const { markdown, incomplete } = extractMarkdownPlan(
        options.reviewedDraft ? options.reviewedDraft() ?? '' : input.answer,
        options.task,
        options.existingPlan?.markdown,
      );
      const plan = buildTaskPlan({
        sessionId,
        task: options.task,
        complexity: options.complexity,
        markdown,
        existingPlan: options.existingPlan ?? null,
      });
      if (incomplete || !plan.phases.length) {
        plan.status = 'failed';
      }
      const result: ResultMapperResult = {
        taskResult: {
          plan,
          summary: markdown,
        },
        runtimeMetadata: {
          plan,
          planMarkdown: markdown,
        },
        summary: markdown,
      };
      return result;
    },
  };
}

function extractMarkdownPlan(summary: string, task: string, existingMarkdown?: string): { markdown: string; incomplete: boolean } {
  const text = (summary || '').trim();
  if (!text) {
    return { markdown: buildIncompleteMarkdown(task, existingMarkdown), incomplete: true };
  }

  const hasStructure = (value: string) => /^#{1,3}\s+/m.test(value) && value.split('\n').filter((line) => /^#{1,3}\s+/.test(line)).length >= 2;
  if (hasStructure(text)) {
    return { markdown: text, incomplete: false };
  }

  const fenced = /^```(?:markdown|md)\n([\s\S]*?)```\s*$/i.exec(text);
  const candidate = fenced?.[1]?.trim() || text;
  if (hasStructure(candidate)) {
    return { markdown: candidate, incomplete: false };
  }

  return { markdown: buildIncompleteMarkdown(task, candidate), incomplete: true };
}

function buildTaskPlan(input: {
  sessionId: string;
  task: string;
  complexity: 'simple' | 'medium' | 'complex';
  markdown: string;
  existingPlan: TaskPlan | null;
}): TaskPlan {
  const now = new Date().toISOString();
  const planId = input.existingPlan?.id || `plan-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const phases = parsePhasesFromMarkdown(input.markdown, planId);
  return {
    id: planId,
    sessionId: input.sessionId,
    task: input.task,
    mode: 'plan',
    phases,
    estimatedDuration: input.existingPlan?.estimatedDuration || 'Unknown',
    complexity: input.complexity,
    createdAt: input.existingPlan?.createdAt || now,
    updatedAt: now,
    status: 'draft',
    markdown: input.markdown,
  };
}

function parsePhasesFromMarkdown(markdown: string, planId?: string): Phase[] {
  const prefix = planId ? `${planId}:` : '';
  return readPlanSteps(markdown).map(({ title, actions, description }, idx) => {
    const phaseNum = idx + 1;
    return {
      id: `phase-${phaseNum}`,
      name: title,
      description: description || title,
      dependencies: idx === 0 ? [] : [`phase-${idx}`],
      status: 'pending',
      anchor: `${prefix}phase-${phaseNum}`,
      steps: actions.map((action, i) => ({
        id: `step-${phaseNum}-${i + 1}`,
        action,
        expectedOutcome: `Completed: ${action}`,
        status: 'pending',
        anchor: `${prefix}phase-${phaseNum}:step-${i + 1}`,
      })),
    };
  });
}

function buildIncompleteMarkdown(task: string, capturedText?: string): string {
  const details = (capturedText || '').trim();
  const researchNotes = details
    ? details.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 10)
    : [];

  return [
    `# Plan: ${task}`,
    '',
    '> **WARNING:** This is an incomplete plan. The agent could not generate a proper plan within the iteration budget.',
    '',
    '## Status: INCOMPLETE',
    '',
    '## Task',
    `- User request: ${task}`,
    '- The agent was unable to produce a concrete, actionable plan.',
    '',
    ...(researchNotes.length > 0
      ? [
          '## Research Notes (raw)',
          'The following notes were captured during exploration but do not constitute a plan:',
          '',
          ...researchNotes.map((line) => `- ${line}`),
          '',
        ]
      : []),
    '## Next Steps',
    '- Re-run plan mode with a more focused task description',
    '- Provide additional context or constraints to guide the agent',
    '- Consider breaking the task into smaller sub-tasks',
  ].join('\n');
}
