import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';

const configFile = new URL('../../verdaccio/config.rc.yaml', import.meta.url);

// case: S-377.2
// This checks the policy file, not the runner's network namespace.
test('S-377.2 RC registry has no source for a missing candidate outside its own storage', () => {
  const config = yaml.load(readFileSync(configFile, 'utf8'));
  assert.deepEqual(config.uplinks, {});
  assert.equal(config.middlewares.audit.enabled, false);
  assert.deepEqual(Object.keys(config.packages), ['@kb-labs/*', '**']);
  for (const [pattern, rule] of Object.entries(config.packages)) {
    assert.equal(Object.hasOwn(rule, 'proxy'), false, `unexpected upstream for ${pattern}`);
    assert.equal(rule.access, '$all');
    assert.deepEqual(rule.unpublish, []);
  }
  assert.equal(config.packages['@kb-labs/*'].publish, '$all');
  assert.deepEqual(config.packages['**'].publish, []);
  assert.equal(config.auth.htpasswd.max_users, -1);
  assert.equal(config.storage, '/verdaccio/storage');
});
