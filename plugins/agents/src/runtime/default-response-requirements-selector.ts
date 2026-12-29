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

  // Scope strict file checks to explicit source questions. A general question
  // about risk, architecture or an example needs no access to the project.
  // Only a direct object of a source question creates a hard obligation.
  // An arbitrary path in a multi-step task may be an example or a starting hint.
  const source = /^(?:please\s+)?(?:explain|inspect|describe|how does|what does|summari[sz]e|объясни|разбери|как работает|опиши)\s+(?:(?:the\s+)?(file|файл)\s+)?([`"']?)([\p{L}\p{N}_.@/-]+\.[\p{L}][\p{L}\p{N}]*)\2(?=\s|[,:;!?]|\.(?:\s|$)|$)/iu.exec(task.trim());
  const file = source?.[3];
  const files = file && (file.includes('/') || source?.[1] || source?.[2]) ? [file] : [];
  if (files.length) {
    return {
      requirements: {
        allowsMemoryOnlyRecall: false,
        needsDirectToolEvidence: true,
        needsFileBackedClaims: true,
        requiredFiles: files,
        allowsInference: false,
        maxUnsupportedClaims: 0,
      },
      rationale: 'The question identifies project sources to inspect.',
    };
  }

  return {
    requirements: DEFAULT_REQUIREMENTS,
    rationale: 'Default requirements allow bounded inference unless the task is clearly evidence-heavy.',
  };
}
