import type { IterationSnapshot } from '../../contracts/index.js';
import type {
  ArtifactWriter,
  OutputValidator,
  ResultMapper,
  RuntimeProfile,
  ResponseRequirementsSelector,
  PromptProjector,
  RunEvaluator,
} from '../../sdk/index.js';
import { PLAN_READ_ONLY_TOOL_NAMES } from '../../tools/index.js';
import type { SessionManager } from '../planning/session-manager.js';
import { PlanArtifactWriter } from './plan-artifact-writer.js';
import { PlanOutputValidator } from './plan-output-validator.js';
import type { TaskPlan } from '../../contracts/index.js';
import { createPlanResultMapper } from './plan-result-mapper.js';

const PLAN_SCOPED_TOOL_NAMES = [
  'skill_read',
  'fs_read',
  'fs_list',
  'glob_search',
  'grep_search',
  'find_definition',
  'code_stats',
  'memory_get',
  'archive_recall',
  'ask_user',
  'report',
  'plan_validate',
  'plan_write',
] as const;

const PLAN_RESPONSE_REQUIREMENTS_SELECTOR: ResponseRequirementsSelector = {
  id: 'plan-profile-response-requirements',
  select(input) {
    return {
      requirements: {
        allowsMemoryOnlyRecall: false,
        needsDirectToolEvidence: true,
        needsFileBackedClaims: true,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      rationale: `Plan profile requires repository-backed evidence before proposing implementation steps for: ${input.task}`,
    };
  },
};

function createPlanRunEvaluator(enableDelegation: boolean): RunEvaluator {
  return {
    id: enableDelegation ? 'plan-profile-evaluator-broad' : 'plan-profile-evaluator-scoped',
    evaluate(input) {
      const snapshot = input.snapshot;
      if (shouldSynthesizePlan(snapshot, enableDelegation)) {
        return {
          evidenceGain: snapshot.evidenceDelta,
          readinessScore: 0.9,
          repeatedStrategy: snapshot.repeatsWithoutEvidence > 0,
          recommendation: 'synthesize',
          rationale: enableDelegation
            ? 'Planning profile has enough repository evidence or has stopped gaining new evidence; synthesize the plan now.'
            : 'Scoped planning profile has enough grounded evidence for the main path; stop exploring and draft the plan now.',
        };
      }

      if (snapshot.repeatsWithoutEvidence > 0) {
        return {
          evidenceGain: snapshot.evidenceDelta,
          readinessScore: enableDelegation ? 0.72 : 0.82,
          repeatedStrategy: true,
          recommendation: snapshot.evidenceCount >= (enableDelegation ? 2 : 1) ? 'synthesize' : 'narrow',
          rationale: snapshot.evidenceCount >= (enableDelegation ? 2 : 1)
            ? 'Planning profile already has enough grounded context; stop low-yield exploration and draft the plan.'
            : 'Planning profile detected low-yield exploration; narrow the scope before continuing.',
        };
      }

      return {
        evidenceGain: snapshot.evidenceDelta,
        readinessScore: Math.min(enableDelegation ? 0.8 : 0.88, 0.22 + (snapshot.evidenceCount * (enableDelegation ? 0.1 : 0.16))),
        repeatedStrategy: false,
        recommendation: 'continue',
        rationale: enableDelegation
          ? 'Planning profile is still gathering repository evidence.'
          : 'Scoped planning profile is still collecting the minimum repository evidence required for an executable plan.',
      };
    },
  };
}

export function createPlanRuntimeProfile(options?: {
  workingDir?: string;
  sessionManager?: SessionManager;
  task?: string;
  complexity?: 'simple' | 'medium' | 'complex';
  existingPlan?: TaskPlan | null;
  reviewedDraft?: () => string | undefined;
}): RuntimeProfile {
  const resultMappers: ResultMapper[] = options?.task
    ? [createPlanResultMapper({
        task: options.task,
        reviewedDraft: options.reviewedDraft,
        complexity: options?.complexity ?? 'medium',
        existingPlan: options?.existingPlan ?? null,
      })]
    : [];
  const outputValidators: OutputValidator[] = options?.task
    ? [createPlanProfileOutputValidator(options.task, options.reviewedDraft)]
    : [];
  const artifactWriters: ArtifactWriter[] = options?.workingDir
    ? [createPlanProfileArtifactWriter(options.workingDir, options.sessionManager)]
    : [];
  const enableDelegation = options?.complexity === 'complex';

  return {
    id: 'plan-profile',
    mode: 'assistant',
    description: 'Planning-first profile with read-only tool access and stricter evidence requirements.',
    toolPolicy: {
      // A writer can save the session draft. Only explicitly named tools
      // belong here. A caller's read-only profile still takes precedence.
      access: 'restricted',
      allowedToolNames: enableDelegation
        ? Array.from(PLAN_READ_ONLY_TOOL_NAMES)
        : Array.from(PLAN_SCOPED_TOOL_NAMES),
    },
    responseRequirementsSelectors: [PLAN_RESPONSE_REQUIREMENTS_SELECTOR],
    promptProjectors: [createPlanPromptProjector(enableDelegation)],
    runEvaluators: [createPlanRunEvaluator(enableDelegation)],
    resultMappers,
    outputValidators,
    artifactWriters,
    completionPolicy: {
      requireReportTool: true,
      requireValidatorsToPass: outputValidators.length > 0,
    },
  };
}

function shouldSynthesizePlan(snapshot: IterationSnapshot, enableDelegation: boolean): boolean {
  if (!enableDelegation && snapshot.iteration >= 3 && snapshot.evidenceCount >= 2) {
    return true;
  }
  if (snapshot.iteration >= 4 && snapshot.evidenceCount >= 3) {
    return true;
  }
  if (snapshot.iteration >= Math.max(3, Math.ceil(snapshot.maxIterations * 0.5)) && snapshot.evidenceCount >= 4) {
    return true;
  }
  if (!enableDelegation && snapshot.repeatNoEvidenceCount >= 1 && snapshot.evidenceCount >= 2) {
    return true;
  }
  if (snapshot.evidenceCount >= 6 && snapshot.evidenceDelta === 0) {
    return true;
  }
  if (snapshot.repeatNoEvidenceCount >= 2 && snapshot.evidenceCount >= 3) {
    return true;
  }
  return false;
}

function createPlanPromptProjector(enableDelegation: boolean): PromptProjector {
  return {
    id: 'plan-profile-projector',
    project() {
      return [
        '# Planning',
        'Use read-only investigation. Ground each proposed change and check in project evidence.',
        enableDelegation
          ? 'Delegate independent research only when it saves time. Collect relevant findings before drafting.'
          : 'Investigate directly within the requested scope.',
      ].join('\n');
    },
  };
}

function createPlanProfileOutputValidator(task: string, reviewedDraft?: () => string | undefined): OutputValidator {
  const validator = new PlanOutputValidator();
  return {
    id: 'plan-profile-output-validator',
    validate(input) {
      const markdown = typeof input.metadata?.planMarkdown === 'string' && input.metadata.planMarkdown.trim().length > 0
        ? input.metadata.planMarkdown
        : input.answer;
      if (reviewedDraft && reviewedDraft()?.trim() !== markdown.trim()) {
        return { verdict: 'block', rationale: 'The current plan requires review.' };
      }
      const result = validator.validate(markdown);
      return {
        verdict: result.passed ? 'allow' : 'block',
        rationale: result.summary || `Plan validation completed for task: ${task}`,
      };
    },
  };
}

function createPlanProfileArtifactWriter(
  workingDir: string,
  sessionManager?: SessionManager,
): ArtifactWriter {
  const writer = new PlanArtifactWriter(workingDir, sessionManager);
  return {
    id: 'plan-profile-artifact-writer',
    async write(input) {
      const plan = input.metadata?.plan;
      if (!plan || typeof plan !== 'object') {
        return;
      }
      await writer.write(input.sessionId, plan as never);
    },
  };
}
