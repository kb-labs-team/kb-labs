/**
 * Reporting tools - for sub-agents to communicate with parent agent
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { validatePath } from '../../utils.js';
import { FILESYSTEM_CONFIG } from '../../config.js';
import { computeHash } from '../filesystem/filesystem.js';
import {
  REPORT_OUTCOMES,
  type ClaimVerificationResult,
  type KernelState,
} from '../../../contracts/index.js';
import type { Tool, ToolContext, ToolResponseRequirements } from '../../types.js';

function hasPendingCorrectionCommit(kernel: KernelState | null | undefined): boolean {
  if (!kernel) {
    return false;
  }
  return kernel.memory.pendingActions.some((action) =>
    action.status !== 'done'
    && action.content.startsWith('Persist user correction via memory_correction:')
  );
}

async function resolveResponseRequirements(
  context: ToolContext,
  answer: string,
  kernel: KernelState | null | undefined,
): Promise<ToolResponseRequirements | null> {
  if (!context.responseRequirementsResolver) {
    return null;
  }
  try {
    return await context.responseRequirementsResolver({
      task: context.currentTask,
      answer,
      kernel: kernel ?? null,
    });
  } catch {
    return null;
  }
}

// The write tool remembers the exact bytes it produced. This evidence is
// local to this run and never substitutes for an explicitly required read.
function matchesCurrentFiles(context: ToolContext, answer: string): boolean {
  if (!context.filesReadHash?.size || /RuntimeEngine|projectKernelPrompt|compactKernelState|line \d+/i.test(answer)) {
    return false;
  }
  const paths = new Set(answer.match(/[\w./-]+\.(?:[cm]?[jt]sx?|json|css|scss|md)\b/g) ?? []);
  if (!paths.size || paths.size > 6) { return false; }
  for (const file of paths) {
    const saved = context.filesReadHash.get(file);
    if (!saved) { return false; }
    try {
      const target = validatePath(context.workingDir, file, { blockInternalKbState: true });
      if (!target.valid) { return false; }
      const stat = fs.statSync(target.resolved);
      if (!stat.isFile() || stat.size > FILESYSTEM_CONFIG.maxWriteSize ||
          computeHash(fs.readFileSync(target.resolved, 'utf8')) !== saved) { return false; }
    } catch { return false; }
  }
  return true;
}

function deterministicVerification(
  context: ToolContext,
  answer: string,
  kernel: KernelState | null | undefined,
  responseRequirements?: ToolResponseRequirements | null,
): ClaimVerificationResult {
  const evidence = kernel?.memory.evidence ?? [];
  const shellRecall = /shell command|previous shell command|used in this session|latest shell command/i.test(answer);
  const fileLikeClaims = /RuntimeEngine|projectKernelPrompt|compactKernelState|plugins\/|packages\/|\.ts\b|line \d+/i.test(answer);
  const hasFileEvidence = evidence.some((item) => item.toolName === 'fs_read');
  const hasShellEvidence = evidence.some((item) => item.toolName === 'shell_exec');
  const requirements = responseRequirements?.requirements;

  if (shellRecall && hasShellEvidence) {
    return {
      verdict: 'allow',
      rationale: 'Shell recall answer is grounded in stored shell_exec evidence.',
      requirements: {
        allowsMemoryOnlyRecall: true,
        needsDirectToolEvidence: false,
        needsFileBackedClaims: false,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      supportedClaims: ['Session shell recall supported by shell_exec evidence.'],
      unsupportedClaims: [],
    };
  }

  if (fileLikeClaims && !hasFileEvidence && !matchesCurrentFiles(context, answer)) {
    return {
      verdict: 'block',
      rationale: 'Read the referenced files with fs_read to report project state. For proposed steps only, use outcome=guidance.',
      requirements: {
        allowsMemoryOnlyRecall: false,
        needsDirectToolEvidence: true,
        needsFileBackedClaims: true,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      supportedClaims: [],
      unsupportedClaims: ['Answer makes file/code claims without fs_read evidence.'],
    };
  }

  return {
    verdict: 'allow',
    rationale: 'No unsupported claims were detected by deterministic fallback.',
    requirements: requirements ?? {
      allowsMemoryOnlyRecall: true,
      needsDirectToolEvidence: false,
      needsFileBackedClaims: false,
      allowsInference: true,
      maxUnsupportedClaims: 1,
    },
    supportedClaims: [],
    unsupportedClaims: [],
  };
}

function verifyEvidenceBackedRecall(
  answer: string,
  kernel: KernelState | null | undefined,
  responseRequirements: ToolResponseRequirements | null,
): ClaimVerificationResult | null {
  if (!responseRequirements?.requirements.allowsMemoryOnlyRecall) {
    return null;
  }

  const evidence = kernel?.memory.evidence ?? [];
  const fileEvidence = evidence
    .filter((item) => item.toolName === 'fs_read' && item.toolInputSummary)
    .map((item) => item.toolInputSummary as string);
  const mentionedFiles = extractMentionedFilePaths(answer);

  if (mentionedFiles.length > 0 && mentionedFiles.every((filePath) => fileEvidence.includes(filePath))) {
    return {
      verdict: 'allow',
      rationale: 'Answer is a direct recall of file evidence already recorded in the session.',
      requirements: responseRequirements.requirements,
      supportedClaims: mentionedFiles.map((filePath) => `Read evidence exists for ${filePath}.`),
      unsupportedClaims: [],
    };
  }

  return null;
}

function extractMentionedFilePaths(answer: string): string[] {
  const matches = answer.match(/plugins\/[^\s`*]+|packages\/[^\s`*]+/g) ?? [];
  return [...new Set(matches)];
}

/**
 * Ask parent agent for help when stuck or uncertain.
 * Sub-agents use this to escalate to the main agent for guidance.
 */
export function createAskParentTool(_context: ToolContext): Tool {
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
}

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
        description: `Report your answer and exit. Cite evidence for observed results. Use outcome=guidance for advice about future steps.`,
        parameters: {
          type: 'object' as const,
          properties: {
            answer: {
              type: 'string' as const,
              description: 'Concise, complete answer to the user.',
            },
            outcome: {
              type: 'string' as const,
              enum: [...REPORT_OUTCOMES],
              description: 'Use guidance for proposed steps only. Use completed only for verified work. Report blocked or failed when applicable.',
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
    executor: async (input: Record<string, unknown>) => {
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

      const requirements = await resolveResponseRequirements(context, answer, kernel);
      const required = requirements?.requirements;
      const evidence = kernel?.memory.evidence ?? [];
      if (required && ((required.needsDirectToolEvidence && evidence.length === 0)
        || (required.needsFileBackedClaims && !evidence.some(item => item.toolName === 'fs_read')))) {
        return {
          success: false,
          output: 'BLOCKED: Required tool or file evidence is missing. Read the relevant sources before reporting.',
          metadata: { code: 'INSUFFICIENT_EVIDENCE' },
        };
      }
      // Proposed paths are not observations about files in the checkout.
      // Only a permissive task policy can accept advice in place of a result.
      if (input.outcome === 'guidance') {
        if (!required?.allowsInference || required.needsFileBackedClaims || required.needsDirectToolEvidence) {
          return {
            success: false,
            output: 'This task requires evidence. Inspect the requested sources before reporting results.',
            metadata: { code: 'INSUFFICIENT_EVIDENCE' },
          };
        }
        return {
          success: true,
          output: '',
          metadata: { answer, confidence, outcome: 'guidance', earlyExit: true },
        };
      }
      const verification = verifyEvidenceBackedRecall(answer, kernel, requirements)
        ?? deterministicVerification(context, answer, kernel, requirements);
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
export function createReflectOnProgressTool(_context: ToolContext): Tool {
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
}
