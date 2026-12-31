import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { load } from 'js-yaml';

const workflow = (name) => load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));

// case: S-262.23
test('retired e2e-affected workflow is removed and ci-pr owns targeted Docker E2E with studio-only Playwright', () => {
  assert.equal(existsSync(new URL('../../.github/workflows/e2e-affected.yml', import.meta.url)), false);
  const ci = workflow('ci-pr');
  const source = ci.jobs['e2e-test-plan'].steps.find((step) => step.name === 'Record tested E2E source');
  assert.match(source.run, /affected-ci-source\.mjs/);
  const docker = ci.jobs['affected-e2e-docker'];
  assert.equal(docker.with['playwright-dir'], "${{ matrix.suite == 'studio' && 'e2e/studio' || '' }}");
  const build = workflow('reusable-e2e-platform-build').jobs.build;
  assert.equal(build.steps.find((step) => step.name === 'Checkout').with['persist-credentials'], false);
  assert.ok(build.steps.some((step) => /source_sha.*SOURCE_REVISION/.test(step.run ?? '')));
  assert.ok(!build.steps.some((step) => step.uses?.includes('install-goreleaser')), 'goreleaser install removed in favor of direct go build');
  assert.ok(build.steps.some((step) => /docker save kb-e2e-ci-platform:latest >/.test(step.run ?? '')));
  for (const name of ['reusable-e2e-docker', 'reusable-e2e-playwright']) {
    const called = workflow(name);
    const checkout = called.jobs.e2e.steps.find((step) => step.name === 'Checkout');
    assert.equal(checkout.with['persist-credentials'], false);
    assert.match(checkout.with.ref, /inputs.checkout-ref/);
    assert.ok(called.jobs.e2e.steps.some((step) => /git rev-parse HEAD/.test(step.run ?? '')));
    assert.match(called.jobs.e2e.steps.find((step) => step.name === 'Verify immutable E2E bundle source').run, /source_sha == \$sha/);
  }
});
