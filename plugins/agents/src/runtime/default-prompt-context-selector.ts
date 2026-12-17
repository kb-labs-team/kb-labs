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
      return deterministicPromptContextSelection(input.state, input.messages, input.responseRequirements);
    },
  };
}

function deterministicPromptContextSelection(
  state: KernelState,
  messages: LLMMessage[],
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
  const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user');
  const text = typeof lastUserMessage?.content === 'string' ? lastUserMessage.content.toLowerCase() : '';
  const recallSignal = /(which files|what files|inspected|read so far|previous run|previous shell command|latest shell command|used so far|what did you read|какие файлы|что ты читал|какую команду)/i.test(text);
  if (!recallSignal) {
    return selection;
  }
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
    rationale: 'Recall-oriented selection prefers direct evidence and tool usage over prose summaries.',
  };
}
