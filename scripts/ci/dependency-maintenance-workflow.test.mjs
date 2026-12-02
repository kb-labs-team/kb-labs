import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import yaml from 'js-yaml';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

// case: S-324.4
test('scheduled cleanup separates read-only generation from publishing a verified patch', () => {
  const workflow = yaml.load(read('.github/workflows/security.yml'));
  const jobs = workflow.jobs;
  assert.ok(workflow.on.schedule.length);
  assert.equal(workflow.on.workflow_dispatch.inputs.publish_cleanup.default, false);
  assert.match(jobs['audit-npm'].if, /github\.event_name != 'push'/);
  const prepare = jobs['prepare-cooldown-cleanup'];
  const publish = jobs['publish-cooldown-cleanup'];
  assert.deepEqual(prepare.permissions, { contents: 'read' });
  assert.match(prepare.if, /github\.event_name != 'push'/);
  assert.ok(prepare.steps.some((step) => step.run?.includes('dependency-cooldown-cleanup.mjs')));
  assert.equal(publish.needs, 'prepare-cooldown-cleanup');
  assert.match(publish.if, /github\.ref_name == github\.event\.repository\.default_branch/);
  assert.match(publish.if, /needs\.prepare-cooldown-cleanup\.outputs\.changed == 'true'/);
  assert.deepEqual(publish.permissions, { contents: 'read' });
  const token = publish.steps.find((step) => step.id === 'app-token');
  assert.match(token.uses, /^actions\/create-github-app-token@[0-9a-f]{40}$/);
  assert.equal(token.with['permission-contents'], 'write');
  assert.equal(token.with['permission-pull-requests'], 'write');
  const run = publish.steps.find((step) => step.run?.includes('publish-dependency-cooldown.sh'));
  assert.match(run.env.GH_TOKEN, /steps\.app-token\.outputs\.token/);
  assert.ok(publish.steps.some((step) => step.run?.includes('publish-dependency-cooldown.sh')));
});

// case: S-324.6
test('the README keeps build badges and omits the Security scan badge', () => {
  const readme = read('README.md');
  assert.match(readme, /ci\.yml\/badge\.svg/);
  assert.doesNotMatch(readme, /security\.yml\/badge\.svg/);
});
