import type { KernelState, PromptContextSelection } from '../contracts/index.js';
import type { PromptContextSelector } from '../sdk/index.js';
import type { LLMMessage } from '@kb-labs/sdk';
import { createDefaultPromptContextSelection } from '../kernel/index.js';
import type { RuntimeResponseRequirements } from './response-requirements.js';

export function createDefaultPromptContextSelector(): PromptContextSelector {
  return {
    id: 'default-prompt-context-selector',
    async select(input: {
      state: KernelState;
      messages: LLMMessage[];
      responseRequirements?: RuntimeResponseRequirements;
    }): Promise<PromptContextSelection> {
      return deterministicPromptContextSelection(input.state, input.responseRequirements);
    },
  };
}

function deterministicPromptContextSelection(
  state: KernelState,
  responseRequirements?: RuntimeResponseRequirements,
): PromptContextSelection {
  const selection = createDefaultPromptContextSelection(state);
  if (responseRequirements?.requirements.allowsMemoryOnlyRecall && responseRequirements.requirements.needsDirectToolEvidence) {
    return {
      ...selection,
      includeSessionRollup: false,
      includeDecisions: false,
      includePreviousRunHandoff: false,
      includeWorkingSummary: false,
      includeEvidence: true,
      includePreviousRunToolUsage: true,
      evidenceWindow: Math.max(selection.evidenceWindow, 6),
      toolUsageWindow: Math.max(selection.toolUsageWindow, 5),
      rationale: responseRequirements.rationale,
    };
  }
  return selection;
}
