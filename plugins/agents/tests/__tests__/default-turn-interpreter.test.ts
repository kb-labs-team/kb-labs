import { describe, expect, it, vi } from 'vitest';
import { createDefaultTurnInterpreter } from '../../src/runtime/default-turn-interpreter.js';

const useLLM = vi.fn();
vi.mock('@kb-labs/sdk/hooks', () => ({ useLLM }));

describe('createDefaultTurnInterpreter', () => {
  // case: S-364.20
  it('records explicit lasting constraints without an auxiliary provider request', async () => {
    const result = await createDefaultTurnInterpreter().interpret({
      mode: 'assistant',
      message: 'From now on, do not touch files outside this package.',
      kernel: null,
    });
    expect(result).toMatchObject({ kind: 'constraint', shouldPersist: true, persistenceKind: 'constraint' });
    expect(useLLM).not.toHaveBeenCalled();
  });

  // case: S-364.20
  it('leaves ordinary questions out of persistent memory', async () => {
    const result = await createDefaultTurnInterpreter().interpret({
      mode: 'assistant', message: 'What is the current status?', kernel: null,
    });
    expect(result).toMatchObject({ shouldPersist: false });
    expect(useLLM).not.toHaveBeenCalled();
  });
});
