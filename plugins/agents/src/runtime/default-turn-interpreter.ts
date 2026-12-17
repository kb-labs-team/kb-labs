import type { TurnInterpretation, AgentMode, KernelState } from '../contracts/index.js';
import type { TurnInterpreter } from '../sdk/index.js';

type InterpreterInput = {
  sessionId?: string;
  mode: AgentMode | 'assistant' | 'autonomous';
  message: string;
  kernel: KernelState | null;
};

export function createDefaultTurnInterpreter(): TurnInterpreter {
  return {
    id: 'default-turn-interpreter',
    supports(_mode: AgentMode | 'assistant' | 'autonomous'): boolean {
      return true;
    },
    async interpret(input: InterpreterInput): Promise<TurnInterpretation | null> {
      const normalized = input.message.trim();
      if (!normalized) {
        return null;
      }

      return interpretHeuristic(input);
    },
  };
}

function interpretHeuristic(input: InterpreterInput): TurnInterpretation | null {
  const normalized = input.message.trim();
  if (!normalized) {
    return null;
  }
  const isConstraint = /(?:^|[.!?]\s*)(?:please\s+)?(?:from now on|going forward)(?:\s|,)|(?:^|[.!?]\s*)в дальнейшем(?:\s|,)|(?:^|[.!?]\s*)с этого момента(?:\s|,)|(?:^|[.!?]\s*)запомни(?:те)?[,:\s]/iu.test(normalized);
  const isCorrection = /^(?:correction|correcting that|исправление|уточнение)\s*:/iu.test(normalized);
  if (!isConstraint && !isCorrection) {
    return {
      kind: 'follow_up',
      shouldPersist: false,
      confidence: 0.2,
      rationale: 'No explicit lasting instruction or correction was found.',
    };
  }
  return {
    kind: isConstraint ? 'constraint' : 'correction',
    shouldPersist: true,
    persistenceKind: isConstraint ? 'constraint' : 'correction',
    content: normalized,
    invalidates: [],
    confidence: 0.55,
    rationale: 'The message contains an explicit lasting instruction or correction.',
  };
}
