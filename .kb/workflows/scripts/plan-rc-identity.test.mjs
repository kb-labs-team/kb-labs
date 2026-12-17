import test from 'node:test';
import assert from 'node:assert/strict';
import { planRcIdentity } from './plan-rc-identity.mjs';

test('S-377.1 plans an RC for a final version without creating a stable tag', () => {
  assert.deepEqual(planRcIdentity({ version: '1.2.3', number: 2, commit: 'a'.repeat(40) }), {
    version: '1.2.3', commit: 'a'.repeat(40), candidateId: 'platform-1.2.3-rc.2', tag: 'platform-v1.2.3-rc.2',
  });
});

test('S-377.1 rejects non-final versions, invalid commits and ambiguous RC numbers', () => {
  const base = { version: '1.2.3', number: 1, commit: 'a'.repeat(40) };
  for (const change of [{ version: '1.2.3-rc.1' }, { version: 'v1.2.3' }, { number: 0 }, { number: 1.5 }, { commit: 'master' }]) {
    assert.throws(() => planRcIdentity({ ...base, ...change }));
  }
});
