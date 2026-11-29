import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

// case: S-267.1, S-267.2, S-267.3, S-267.4, S-267.5
test('Helm chart topology claims pass through the checked chart test script', () => {
  const result = spawnSync('sh', ['./test.sh'], {
    cwd: new URL('.', import.meta.url),
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  for (const id of ['S-267.1', 'S-267.2', 'S-267.3', 'S-267.4', 'S-267.5']) {
    assert.match(output, new RegExp(`\\[CLAIM\\] ${id} PASS`), `missing passing claim ${id}`);
  }
});
