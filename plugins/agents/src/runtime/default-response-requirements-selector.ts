import type { EvidenceRequirements, KernelState } from '../contracts/index.js';
import type { ResponseRequirementsSelector } from '../sdk/index.js';
import type { LLMMessage } from '@kb-labs/sdk';
import type { RuntimeResponseRequirements } from './response-requirements.js';

const DEFAULT_REQUIREMENTS: EvidenceRequirements = {
  allowsMemoryOnlyRecall: true,
  needsDirectToolEvidence: false,
  needsFileBackedClaims: false,
  allowsInference: true,
  maxUnsupportedClaims: 1,
};

export function createDefaultResponseRequirementsSelector(): ResponseRequirementsSelector {
  return {
    id: 'default-response-requirements-selector',
    async select(input: {
      state: KernelState | null;
      messages: LLMMessage[];
      task: string;
    }): Promise<RuntimeResponseRequirements> {
      return deterministicRequirements(input.task);
    },
  };
}

function deterministicRequirements(task: string): RuntimeResponseRequirements {
  const text = task.trim().toLowerCase();
  const recallSignal = /(which files|what files|which commands|what commands|did you inspect|did you read|used so far|previous run|previous shell command|latest shell command|какие файлы|что ты читал|какую команду)/i.test(text);
  if (recallSignal) {
    return {
      requirements: {
        allowsMemoryOnlyRecall: true,
        needsDirectToolEvidence: true,
        needsFileBackedClaims: false,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      rationale: 'Task looks like session recall and can be answered from recorded evidence.',
    };
  }

  const codeExplanationSignal = /(how .*work|explain|architecture|responsibilit|continuity|rollup|claim verification|risk|summary of .*src\/|inspect .*src\/)/i.test(text);
  if (codeExplanationSignal) {
    return {
      requirements: {
        allowsMemoryOnlyRecall: false,
        needsDirectToolEvidence: true,
        needsFileBackedClaims: true,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      rationale: 'Task looks like code or architecture explanation and requires file-backed evidence.',
    };
  }

  return {
    requirements: DEFAULT_REQUIREMENTS,
    rationale: 'Default requirements allow bounded inference unless the task is clearly evidence-heavy.',
  };
}
