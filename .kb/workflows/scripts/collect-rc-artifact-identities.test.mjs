import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectRcArtifactIdentities } from './collect-rc-artifact-identities.mjs';

const artifacts = ['release-candidate', 'marketplace-candidate', 'oci-candidate', 'rc-smoke'].map((prefix, i) => ({
  name: `${prefix}-platform-1.2.3-rc.1`, id: i + 1, digest: `sha256:${'a'.repeat(64)}`,
  expired: false, workflow_run: { id: 42 },
}));
test('S-377.3 collects only complete same-run identities', () => {
  const collect = items => collectRcArtifactIdentities({ artifacts: items, total_count: items.length }, 'platform-1.2.3-rc.1', '42');
  assert.equal(collect(artifacts).ociArtifactId, '3');
  assert.throws(() => collect(artifacts.slice(1)));
  assert.throws(() => collect([...artifacts, artifacts[0]]));
  assert.throws(() => collect(artifacts.map(a => ({ ...a, workflow_run: { id: 43 } }))));
  assert.throws(() => collect(artifacts.map(a => ({ ...a, expired: true }))));
});
test('S-377.1 RC workflow passes inputs to scripts without stable git operations', () => {
  const yaml = readFileSync('.kb/workflows/release-prepare-rc.yml', 'utf8');
  for (const key of ['version', 'number', 'commit']) assert.ok(yaml.includes(`\${{ inputs.${key} }}`));
  assert.match(yaml, /uses: builtin:approval/);
  assert.doesNotMatch(yaml, /release git commit|git push|version update/);
});
