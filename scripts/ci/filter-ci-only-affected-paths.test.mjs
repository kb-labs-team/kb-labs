import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyAffectedPaths,
  filterBuildRelevantPaths,
  isAgentGuidancePath,
  isBuildRelevantPath,
} from './filter-ci-only-affected-paths.mjs';

// case: S-262.28
test('known CI and non-case documentation paths do not expand affected package builds', () => {
  const ciOnly = [
    '.github/workflows/ci-pr.yml',
    '.github/workflows/e2e-platform.yml',
    '.github/actions/devkit-cas/action.yml',
    '.devkit/affected.sh',
    'scripts/ci/affected-pr-gate.mjs',
    'scripts/ci/affected-pr-gate.test.mjs',
    'scripts/ci/affected-check-zones.mjs',
    'scripts/ci/affected-check-zones.test.mjs',
    'scripts/ci/affected-test-shards.mjs',
    'scripts/ci/affected-test-shards.test.mjs',
    'scripts/ci/ci-pr-lanes.test.mjs',
    'scripts/ci/filter-ci-only-affected-paths.mjs',
    'scripts/ci/filter-ci-only-affected-paths.test.mjs',
    'scripts/ci/remote-verify-workflow.test.mjs',
    'docs/ci-cd.md',
    'docs/DEVELOPMENT-PROCESS.md',
    'docs/test-catalog.md',
  ];
  assert.deepEqual(filterBuildRelevantPaths(ciOnly), []);
});

// case: S-262.28
test('package paths, product cases, and unclassified shared inputs stay fail-closed', () => {
  const files = [
    '.github/workflows/ci-pr.yml',
    '.github/workflows/new-release.yml',
    '.github/workflows/new-ci.yml',
    '.github/actions/new-action/action.yml',
    'scripts/ci/devkit-baseline.mjs',
    'scripts/ci/new-selector.mjs',
    'docs/guides/new-build-guide.md',
    'docs/new-build-system.md',
    'docs/product/decisions.md',
    'core/runtime/src/index.ts',
    'docs/qa/scenarios/S-262-pr-gate.md',
    'pnpm-lock.yaml',
    'devkit.yaml',
    'scripts/release/build.mjs',
  ];
  assert.deepEqual(filterBuildRelevantPaths(files), files.slice(1));
  assert.equal(isBuildRelevantPath('.github/workflows/new-release.yml'), true);
  assert.equal(isBuildRelevantPath('scripts/ci/devkit-baseline.mjs'), true);
  assert.equal(isBuildRelevantPath('docs/guides/new-build-guide.md'), true);
  assert.equal(isBuildRelevantPath('services/marketplace/npm/src/index.ts'), true);
});

// case: S-262.28
test('invalid path entries are rejected instead of being silently filtered', () => {
  assert.throws(() => filterBuildRelevantPaths(['']), /repository-relative/);
  assert.throws(() => filterBuildRelevantPaths(['../outside.ts']), /repository-relative/);
  assert.throws(() => filterBuildRelevantPaths(['..\\outside.ts']), /repository-relative/);
  assert.throws(() => filterBuildRelevantPaths(['/outside.ts']), /repository-relative/);
  assert.throws(() => filterBuildRelevantPaths(null), /must be an array/);
});

// case: S-262.28
test('agent guidance files fast-path out of package builds while devkit assets stay build-relevant', () => {
  const guidance = [
    '.agents/skills/intent-flow/SKILL.md',
    '.agents/skill-sync.json',
    '.claude/skills/intent-flow/SKILL.md',
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
  ];
  for (const file of guidance) {
    assert.equal(isAgentGuidancePath(file), true, file);
    assert.equal(isBuildRelevantPath(file), false, file);
  }
  const devkitAsset = 'infra/devkit/assets/claude/skills/kb-labs-workflow/SKILL.md';
  assert.equal(isAgentGuidancePath(devkitAsset), false);
  assert.equal(isBuildRelevantPath(devkitAsset), true);

  const classified = classifyAffectedPaths([
    ...guidance,
    devkitAsset,
    'scripts/ci/prune-gh-caches.mjs',
  ]);
  assert.deepEqual(classified.agentGuidance, guidance);
  assert.deepEqual(classified.ciOnly, ['scripts/ci/prune-gh-caches.mjs']);
  assert.deepEqual(classified.buildRelevant, [devkitAsset]);
  assert.equal(classified.releaseContractsRequired, false);
});
