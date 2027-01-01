/**
 * plan_validate tool — LLM-based plan quality gate.
 *
 * Called by the plan-writer agent after drafting a plan to get structured
 * feedback before reporting it as ready. The LLM evaluator receives:
 *   - The original user task (so it can judge relevance)
 *   - The full plan markdown
 *   - The requested evaluation tier (default: small)
 *
 * Returns a human+agent-readable string with:
 *   - passed: yes/no
 *   - score: 0.0–1.0
 *   - Per-dimension breakdown (specificity, actionability, completeness, verification)
 *   - Concrete, actionable feedback for each failing dimension
 *
 * The agent uses this output to decide:
 *   1. passed=yes → call report() with the plan
 *   2. passed=no  → revise the plan based on feedback and call plan_validate again
 *   3. After 3 failed attempts → call ask_user() with the plan + issues
 */

import type { Tool, ToolContext } from '../../types.js';
import { useLLM } from '@kb-labs/sdk';
import { PlanOutputValidator } from '../../../core/modes/plan-output-validator.js';

const EVAL_SYSTEM_PROMPT = `You are a plan quality evaluator. Evaluate implementation plans written by AI agents.

You will receive the original user task and the plan markdown.

Score the plan on four dimensions (0.0–1.0 each):

**specificity** (weight 0.30)
- Does the plan reference real file paths from the codebase?
- Are function names, class names, or line numbers mentioned where relevant?
- For simple tasks (1-2 files), mentioning those files is sufficient for a high score.
- For complex tasks (many files), more paths are expected.

**actionability** (weight 0.35)
- Can each step be executed without guessing what to do?
- Steps should contain: what file to edit, what to change, or what command to run.
- "Edit X to add Y" is actionable. "Update the configuration" is not.

**completeness** (weight 0.15)
- Does the plan have: task description, steps, verification?
- Are sections substantive (not just headings)?

**verification** (weight 0.20)
- Does the plan include concrete commands to verify correctness?
- At least one build or test command expected.

Respond in EXACTLY this format (no other text before or after):
SCORE: 0.XX
SPECIFICITY: 0.XX
ACTIONABILITY: 0.XX
COMPLETENESS: 0.XX
VERIFICATION: 0.XX
FEEDBACK:
<One paragraph per dimension scoring below 0.7. Quote the weak part, explain the problem, give a fix example. If all dimensions ≥ 0.7, write "Plan meets quality threshold.">

IMPORTANT: Only output the format above. Do NOT output tool calls, code blocks, or any other format.`;

/**
 * Build the evaluation user message.
 */
function buildEvalPrompt(task: string, planMarkdown: string): string {
  return `## Original user task

${task}

## Plan to evaluate

${planMarkdown}`;
}

const PASS_THRESHOLD = 0.55;

function parseReview(raw: string) {
  const lines = raw.split('\n');
  const feedback = lines.findIndex(line => line.trim().toUpperCase().startsWith('FEEDBACK:'));
  const scores = feedback < 0 ? lines : lines.slice(0, feedback);
  const dimensions = ['SPECIFICITY', 'ACTIONABILITY', 'COMPLETENESS', 'VERIFICATION'];
  const values = dimensions.map(key => {
    const matches = scores.filter(line => line.trimStart().toUpperCase().startsWith(key + ':'));
    const value = matches[0]?.split(':').slice(1).join(':').trim();
    return matches.length === 1 && value ? Number(value) : NaN;
  });
  if (!values.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) { return undefined; }
  const weights = [0.30, 0.35, 0.15, 0.20];
  const score = values.reduce((sum, value, i) => sum + value * weights[i]!, 0);
  return {
    score, passed: score >= PASS_THRESHOLD,
    feedback: feedback < 0 ? '' : lines.slice(feedback).join('\n').trim(),
  };
}

export function createPlanValidateTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name: 'plan_validate',
        description: context.planReview
          ? 'Review the latest plan_write draft against the original request. Call without arguments. On success report a short handoff.'
          : `Evaluate a plan draft against quality criteria using an LLM judge.
Returns pass/fail, per-dimension scores, and concrete actionable feedback on what to fix.
Call this after writing a plan draft, before calling report().
If it fails, revise the plan based on the feedback and call plan_validate again.
After 3 consecutive failures, call ask_user() with the plan and the feedback to escalate to the human.`,
        parameters: context.planReview ? { type: 'object' as const, properties: {} } : {
          type: 'object' as const,
          properties: {
            task: {
              type: 'string' as const,
              description: 'The original user task/request that the plan is supposed to address. Copied verbatim — the evaluator needs this to judge relevance.',
            },
            plan_markdown: {
              type: 'string' as const,
              description: 'The full plan markdown to evaluate.',
            },
            tier: {
              type: 'string' as const,
              enum: ['small', 'medium', 'large'],
              description: 'LLM tier for evaluation. Default: small (fast, cheap). Use medium/large for complex plans or if small gives inconsistent results.',
            },
          },
          required: ['task', 'plan_markdown'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const draft = context.planReview?.draft;
      if (context.planReview && !draft) {
        return { success: false, output: 'Save a draft with plan_write before requesting review.' };
      }
      if (draft) { draft.passed = false; }
      const task = draft ? context.currentTask : typeof input.task === 'string' ? input.task : undefined;
      const planMarkdown = draft ? draft.markdown : typeof input.plan_markdown === 'string' ? input.plan_markdown : undefined;
      const tier = !draft && (input.tier === 'medium' || input.tier === 'large') ? input.tier : 'small';

      if (!task?.trim()) {
        return { success: false, output: 'ERROR: task is required — provide the original user request so the evaluator can judge plan relevance.' };
      }
      if (!planMarkdown?.trim()) {
        return { success: false, output: 'ERROR: plan_markdown is required — provide the full plan markdown to evaluate.' };
      }

      if (draft) {
        const structural = new PlanOutputValidator().validate(planMarkdown);
        if (!structural.passed) {
          return { success: false, output: structural.summary, metadata: { passed: false } };
        }
      }
      const llm = useLLM({ tier });
      if (!llm) {
        return { success: false, output: `ERROR: LLM tier "${tier}" is not available. Try a different tier or check platform configuration.` };
      }

      try {
        const response = await llm.complete(buildEvalPrompt(task, planMarkdown), {
          systemPrompt: EVAL_SYSTEM_PROMPT,
          maxTokens: 1500,
        });

        if (draft && context.planReview?.draft !== draft) {
          return { success: false, output: 'Draft changed during review. Run plan_validate again.' };
        }
        const result = parseReview(response.content);
        if (!result) {
          return { success: false, output: 'Invalid plan review. Retry plan_validate before submitting.' };
        }
        if (draft) { draft.passed = result.passed; }
        return {
          success: result.passed,
          output: [
            (result.passed ? '✅ PASSED' : '❌ FAILED') + ' — score ' + result.score.toFixed(2),
            result.feedback,
            result.passed && draft ? 'Report a short handoff. The reviewed draft will be used.' : '',
          ].filter(Boolean).join('\n'),
          metadata: { passed: result.passed, score: result.score },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, output: `ERROR: LLM evaluation failed: ${message}` };
      }
    },
  };
}
