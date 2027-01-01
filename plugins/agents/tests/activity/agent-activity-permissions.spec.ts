import { describe, expect, it } from 'vitest';
import { manifest } from '../../src/manifest.js';

describe('Agents Activity permissions', () => {
  // case: S-360.1
  it('requests publication and update without access to other publishers', () => {
    expect(manifest.permissions.platform?.activity).toEqual({ publish: true, update: true });
  });
});

// case: S-141.8
it('limits agent run and websocket publications and subscriptions to session topics', () => {
  expect(manifest.permissions.platform?.events).toEqual({
    publish: ['transient.agents.session.*', 'transient.ws.%40kb-labs%2Fagents.*'],
    subscribe: ['transient.agents.session.*', 'transient.ws.%40kb-labs%2Fagents.*'],
  });
});
