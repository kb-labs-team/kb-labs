import { describe, expect, it } from 'vitest';
import { initialQueue, updateQueue, updateCorrection } from '../../src/studio/control-state';

describe('studio controls', () => {
  // case: S-365.2
  it('ignores stale queue responses and another session', () => {
    let queue = initialQueue('a');
    queue = updateQueue(queue, { sessionId: 'a', queueRevision: 3, pendingMessages: [{ id: 'm', text: 'edited' }] });
    queue = updateQueue(queue, { sessionId: 'a', queueRevision: 2, pendingMessages: [{ id: 'm', text: 'old' }] });
    queue = updateQueue(queue, { sessionId: 'b', queueRevision: 9, pendingMessages: [] });
    expect(queue.pendingMessages).toEqual([{ id: 'm', text: 'edited' }]);
  });

  // case: S-365.1
  it('keeps application when a routing response arrives late', () => {
    const applied = updateCorrection(undefined, { correctionId: 'c', status: 'applied' });
    expect(updateCorrection(applied, { correctionId: 'c', status: 'routed' })).toEqual(applied);
    expect(updateCorrection(applied, { correctionId: 'other', status: 'routed' })?.status).toBe('routed');
  });
});
