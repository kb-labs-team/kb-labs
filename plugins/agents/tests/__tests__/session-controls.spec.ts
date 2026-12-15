import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionControls } from '../../src/rest/session-controls.js';

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'agent-controls-'));
  roots.push(root);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('session controls', () => {
  // case: S-365.2
  it('persists edits and deletion, and prevents editing a claimed message', async () => {
    const root = await project();
    await SessionControls.enqueue(root, 'session-a', { id: 'a', text: 'first' });
    await SessionControls.enqueue(root, 'session-a', { id: 'b', text: 'second' });
    expect((await SessionControls.edit(root, 'session-a', 'a', 'edited')).outcome).toBe('updated');
    expect((await SessionControls.remove(root, 'session-a', 'b')).outcome).toBe('deleted');
    expect((await SessionControls.claim(root, 'session-a'))?.text).toBe('edited');
    expect((await SessionControls.edit(root, 'session-a', 'a', 'late')).outcome).toBe('dispatching');
    expect((await SessionControls.read(root, 'session-a')).pendingMessages).toEqual([{ id: 'a', text: 'edited' }]);
  });

  // case: S-365.5
  it('retains the active marker and claimed work across host restart without replay', async () => {
    const root = await project();
    await SessionControls.enqueue(root, 'session-a', { id: 'a', text: 'pending' });
    await SessionControls.claim(root, 'session-a');
    await SessionControls.startRun(root, 'session-a', 'run-a');
    const recovered = await SessionControls.read(root, 'session-a');
    expect(recovered.activeRunId).toBe('run-a');
    expect(recovered.dispatchingId).toBe('a');
    expect(recovered.pendingMessages).toEqual([{ id: 'a', text: 'pending' }]);
    expect(await SessionControls.claim(root, 'session-a')).toBeUndefined();
  });
});
