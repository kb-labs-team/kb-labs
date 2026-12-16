import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFlowRoots } from '../../tools/kb-create/scripts/release-flow-roots.mjs';
import { releaseBuildGraphIssues } from './check-release-build-graph.mjs';

const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
const releaseConfigPath = join(workspaceRoot, 'tools/kb-create/config/platform-release.jsonc');
const releasePackages = new Set([
  ...releaseFlowRoots({ configPath: releaseConfigPath, flow: 'platform' }),
  ...releaseFlowRoots({ configPath: releaseConfigPath, flow: 'marketplace' }),
]);

// case: S-262.1
test('configured platform and Marketplace release packages must have a resolved devkit build task', () => {
  const packages = [...releasePackages].map((name) => ({ name, buildTarget: true }));
  assert.deepEqual(releaseBuildGraphIssues(releasePackages, packages), []);

  packages[0].buildTarget = false;
  const issues = releaseBuildGraphIssues(releasePackages, packages);
  assert.equal(issues.length, 1);
  assert.ok(issues[0].message.includes(packages[0].name));
  assert.ok(issues[0].message.includes('category'));
  assert.ok(issues[0].message.includes('no build task'));
  assert.ok(issues[0].message.includes('devkit.yaml'));
  assert.ok(issues[0].message.includes('kb-devkit check'));
});

// case: S-262.1
test('release flow package omitted from devkit discovery is rejected', () => {
  const names = [...releasePackages].sort();
  const packages = names.slice(1).map((name) => ({ name, buildTarget: true }));
  const issues = releaseBuildGraphIssues(releasePackages, packages);
  assert.equal(issues.length, 1);
  assert.ok(issues[0].message.includes(names[0]));
  assert.ok(issues[0].message.includes('absent from devkit workspace discovery'));
  assert.ok(issues[0].message.includes('devkit.yaml'));
  assert.ok(issues[0].message.includes('kb-devkit check'));
});
