import type { ToolRunScope } from '../../../contracts/tool-pack.js';
/**
 * Reporting tools - for sub-agents to communicate with parent agent
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  REPORT_OUTCOMES,
  type ClaimVerificationResult,
  type KernelState,
} from '../../../contracts/index.js';
import { fileRevision, revisionKey, validatePath } from '../../utils.js';
import type { Tool, ToolContext, ToolResponseRequirements } from '../../types.js';

// Consult only paths authorized by a previous tool, never a path guessed
// from prose. A receipt proves freshness, not the correctness of the result.
function currentRevision(context: ToolContext, file: string, revisions?: ReadonlyMap<string, string>): boolean {
  const key = revisionKey(context.workingDir, file);
  const observed = revisions?.get(key);
  if (!observed) { return false; }
  try {
    const current = validatePath(context.workingDir, key);
    return current.valid && fileRevision(fs.statSync(current.resolved)) === observed;
  } catch { return false; }
}

function hasPendingCorrectionCommit(kernel: KernelState | null | undefined): boolean {
  if (!kernel) {
    return false;
  }
  return kernel.memory.pendingActions.some((action) =>
    action.status !== 'done'
    && action.content.startsWith('Persist user correction via memory_correction:')
  );
}

function verifyEvidence(
  context: ToolContext,
  kernel: KernelState | null | undefined,
  policy: ToolResponseRequirements | null | undefined,
  input: Record<string, unknown>,
  scope?: ToolRunScope,
): ClaimVerificationResult {
  const evidence = kernel?.memory.evidence ?? [];
  const requirements = policy?.requirements ?? {
    allowsMemoryOnlyRecall: true,
    // Legacy session tools with no selector cannot assert an ungrounded result.
    needsDirectToolEvidence: Boolean(kernel),
    needsFileBackedClaims: false,
    allowsInference: true,
    maxUnsupportedClaims: 0,
  };
  const unsupportedClaims: string[] = [];
  const outputs = input.outputFiles;
  const hasOutputs = Array.isArray(outputs) && outputs.length > 0 && outputs.every(file =>
    typeof file === 'string' && currentRevision(context, file, scope?.writeRevisions ?? context.writeRevisions));
  if (outputs !== undefined && !hasOutputs) {
    unsupportedClaims.push('Each output file must be a current write from this run.');
  }
  const standalone = !scope && !context.currentTask && !kernel?.currentTask;
  const claimsWork = input.outcome === 'completed' || (standalone && !input.outcome);
  if (claimsWork && !hasOutputs && !evidence.length) {
    unsupportedClaims.push('Provide evidence for completed work or use guidance for proposed steps.');
  }
  if (requirements.needsFileBackedClaims || requirements.requiredFiles?.length) {
    const normalize = (file: string) => path.resolve(context.workingDir, file);
    const revisions = new Map(Array.from(context.filesReadHash ?? [], ([file, hash]) => [normalize(file), hash]));
    const reads = new Set<string>();
    for (const record of evidence) {
      if (record.toolName !== 'fs_read' || !record.toolInputSummary) { continue; }
      const file = normalize(record.toolInputSummary);
      if (!requirements.allowsMemoryOnlyRecall && context.filesReadHash &&
          (!revisions.has(file) || revisions.get(file) !== record.artifact?.contentHash)) { continue; }
      if (requirements.allowsMemoryOnlyRecall || !context.readRevisions || currentRevision(context, file, context.readRevisions)) { reads.add(file); }
    }
    const missing = requirements.requiredFiles?.filter(file => !reads.has(normalize(file)));
    if (missing?.length) {
      unsupportedClaims.push('Read the current version of: ' + missing.join(', '));
    } else if (!reads.size) {
      unsupportedClaims.push('Read the relevant project sources before reporting.');
    }
  } else if (requirements.needsDirectToolEvidence && !evidence.length) {
    unsupportedClaims.push('Required tool evidence is missing.');
  }
  return {
    verdict: unsupportedClaims.length ? 'block' : 'allow',
    rationale: unsupportedClaims.join(' ') || 'The declared evidence requirements are satisfied.',
    requirements, supportedClaims: [], unsupportedClaims,
  };
}

/**
 * Ask parent agent for help when stuck or uncertain.
 * Sub-agents use this to escalate to the main agent for guidance.
 */
export const createAskParentTool: (context: ToolContext) => Tool = () => {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name: 'ask_parent',
        description: `Ask the parent agent for help when stuck or need clarification.`,
        parameters: {
          type: 'object' as const,
          properties: {
            question: {
              type: 'string' as const,
              description: 'Your question for the parent agent. Be specific about what you need help with.',
            },
            reason: {
              type: 'string' as const,
              enum: ['stuck', 'uncertain', 'blocker', 'clarification'],
              description: 'Why are you asking? stuck=repeating tools, uncertain=unclear approach, blocker=cannot proceed, clarification=need more info',
            },
            context: {
              type: 'object' as const,
              description: 'Relevant context: tools tried, iteration number, what you attempted',
            },
          },
          required: ['question', 'reason'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const question = input.question as string;
      const reason = input.reason as string;
      const context = input.context as Record<string, unknown> | undefined;

      return {
        success: true,
        output: '', // Will be populated by parent agent
        metadata: {
          question,
          reason,
          context,
          needsParentHelp: true,
        },
      };
    },
  };
};

/**
 * Report findings and exit. Used by agents to provide synthesized answer
 * and signal early exit when task is complete.
 */
export function createReportTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name: 'report',
        description: `End the run with the final answer. For implementation tasks finish all feasible edits and checks first. Use progress text alongside an action for interim updates.`,
        parameters: {
          type: 'object' as const,
          properties: {
            answer: {
              type: 'string' as const,
              description: 'Final answer in the requested format. Include details and references only when compatible with the request.',
            },
            outputFiles: {
              type: 'array', items: { type: 'string' }, minItems: 1,
              description: 'Paths claimed as outputs of local file edits in this run. Omit for advice or inspection.',
            },
            alternativeTool: {
              type: 'string' as const,
              description: 'Only for an approved equivalent route to the same operation and inputs. Omit if unresolved.',
            },
            blocker: {
              type: 'string' as const,
              description: 'Only an external constraint such as missing permission or required input. Omit for outstanding work you can still perform.',
            },
            status: {
              type: 'string' as const,
              enum: ['complete', 'incomplete'],
              description: 'Continue working on a repairable failure. Use incomplete for unfinished work only when progress is blocked or a limit is imminent. Identify what remains unverified. After a denial, report incomplete unless the same operation succeeded with permission. Never work around a refusal.',
            },
            outcome: {
              type: 'string' as const,
              enum: [...REPORT_OUTCOMES],
              description: 'Use guidance for advice, completed for verified delegated work, blocked or failed otherwise.',
            },
            confidence: {
              type: 'number' as const,
              description: 'How confident you are in this answer (0.0-1.0). Use 0.8+ if you found concrete evidence, 0.5-0.7 if partial, <0.5 if uncertain.',
            },
          },
          required: ['answer'],
        },
      },
    },
    executor: async (input: Record<string, unknown>, scope?: ToolRunScope) => {
      const answer = input.answer as string;
      const confidence = typeof input.confidence === 'number' ? input.confidence : undefined;

      // In plan mode (plan_validate is in the allowed tool set), prefer
      // plan_validate before report — but don't hard-block if budget is exhausted.
      // If the agent wrote a plan file via plan_write, allow report as fallback.
      const inPlanMode = context.allowedTools?.has('plan_validate') ?? false;
      if (inPlanMode && !context.planValidationPassed) {
        // Check if plan file exists on disk (written via plan_write)
        const planPath = context.sessionId
          ? path.join(context.workingDir, '.kb', 'agents', 'sessions', context.sessionId, 'plan.md')
          : null;
        const hasPlanFile = planPath && fs.existsSync(planPath);

        if (!hasPlanFile) {
          return {
            success: false,
            output: 'BLOCKED: You must either (1) call plan_validate first, or (2) save your plan via plan_write and then call report. Call plan_write with your plan content now.',
          };
        }
        // Plan file exists — allow report even without validation (budget fallback)
      }

      const kernel = await context.sessionMemory?.loadKernelState();
      if (hasPendingCorrectionCommit(kernel)) {
        return {
          success: false,
          output: 'BLOCKED: You must call memory_correction before report because this session has an unpersisted user correction or active instruction. Persist it first, then report.',
          metadata: {
            code: 'PENDING_MEMORY_COMMIT',
          },
        };
      }

      let policy: ToolResponseRequirements | null | undefined;
      try {
        policy = await context.responseRequirementsResolver?.({
          task: scope?.task ?? context.currentTask, answer, kernel: kernel ?? null,
        });
        if (context.responseRequirementsResolver && !policy?.requirements) {
          throw new Error('Missing evidence requirements');
        }
      } catch {
        return {
          success: false, output: 'BLOCKED: Cannot determine the evidence required for this report.',
          metadata: { code: 'EVIDENCE_POLICY_UNAVAILABLE' },
        };
      }
      if (input.outcome === 'guidance' && !policy?.requirements.allowsInference) {
        return { success: false, output: 'The current task requires observed results.',
          metadata: { code: 'INSUFFICIENT_EVIDENCE' } };
      }
      const verification = verifyEvidence(context, kernel, policy, input, scope);
      if (verification.verdict === 'block') {
        return {
          success: false,
          output: `BLOCKED: Report claims are not sufficiently supported by session evidence. ${verification.rationale}`,
          metadata: { code: 'INSUFFICIENT_EVIDENCE', verification },
        };
      }

      return {
        success: true,
        output: '', // Intentionally empty - agent should exit after calling this
        metadata: {
          answer,
          outcome: input.outcome,
          confidence,
          earlyExit: true,
          verification,
        },
      };
    },
  };
}

/**
 * Reflection tool - agent reflects on progress and decides whether to continue.
 * Auto-triggers report when confidence is high and shouldContinue is false.
 */
export const createReflectOnProgressTool: (context: ToolContext) => Tool = () => {
  return {
    definition: {
      type: 'function' as const,
      function: {
        name: 'reflect_on_progress',
        description: `Reflect on progress and decide whether to continue or report. If confidence >= 0.7 and should_continue = false, auto-reports findings.`,
        parameters: {
          type: 'object' as const,
          properties: {
            findings_summary: {
              type: 'string' as const,
              description: 'Brief summary of what you accomplished so far (2-3 sentences)',
            },
            confidence: {
              type: 'number' as const,
              description: 'Confidence that task is complete (0.0-1.0). For implementation: 0.8+ only if artifacts created. For research: 0.8+ if answers found.',
              minimum: 0,
              maximum: 1,
            },
            questions_remaining: {
              type: 'array' as const,
              items: { type: 'string' as const },
              description: 'List of aspects still incomplete. Empty array if all done.',
            },
            should_continue: {
              type: 'boolean' as const,
              description: 'true = need more work, false = ready to report completion',
            },
            reason: {
              type: 'string' as const,
              description: 'Explanation for your continue/stop decision (1 sentence)',
            },
            evidence_of_completion: {
              type: 'string' as const,
              description: 'Concrete evidence of task completion (e.g., "Created 15 files", "Tests passing", "Found answer in 3 sources"). Required for high confidence.',
            },
          },
          required: ['findings_summary', 'confidence', 'questions_remaining', 'should_continue', 'reason', 'evidence_of_completion'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const reflection = {
        findingsSummary: input.findings_summary as string,
        confidence: input.confidence as number,
        questionsRemaining: input.questions_remaining as string[],
        shouldContinue: input.should_continue as boolean,
        reason: input.reason as string,
        evidenceOfCompletion: input.evidence_of_completion as string,
      };

      // Anti-hallucination check: If agent claims completion without evidence, reduce confidence
      const hasNoEvidence = !reflection.evidenceOfCompletion ||
                           reflection.evidenceOfCompletion.toLowerCase().includes('need to') ||
                           reflection.evidenceOfCompletion.toLowerCase().includes('will create') ||
                           reflection.evidenceOfCompletion.toLowerCase().includes('plan to');

      let adjustedConfidence = reflection.confidence;
      let adjustedShouldContinue = reflection.shouldContinue;
      let warningMessage = '';

      if (reflection.confidence >= 0.7 && !reflection.shouldContinue && hasNoEvidence) {
        adjustedConfidence = 0.3;
        adjustedShouldContinue = true;
        warningMessage = ' [ADJUSTED: No concrete evidence of completion - lowered confidence to 0.30, continue required]';
      }

      return {
        success: true,
        output: `Reflection recorded: confidence=${adjustedConfidence.toFixed(2)}, should_continue=${adjustedShouldContinue}${warningMessage}`,
        metadata: {
          reflection: {
            ...reflection,
            confidence: adjustedConfidence,
            shouldContinue: adjustedShouldContinue,
          },
          shouldAutoReport: adjustedConfidence >= 0.7 && !adjustedShouldContinue,
          adjusted: adjustedConfidence !== reflection.confidence,
        },
      };
    },
  };
};
