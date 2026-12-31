import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';
import { batchArguments, resolveSelection, selectionIds, sharedUnitSuiteMode } from './journey-batch-selection.mjs';
import { validateJourneyCaseDeclarations } from './journey-case-claims-preflight.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = load(readFileSync(resolve(root, '.github/workflows/journey-batch.yml'), 'utf8'));
const encode = (ids) => Buffer.from(ids).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

// case: S-262.8
test('every trigger of the journey batch workflow resolves to an explicit selection', () => {
  const events = Object.keys(workflow.on);
  assert.ok(events.length > 0);
  for (const event of events) {
    const ref = event === 'push' ? 'batch/tag' : 'refs/pull/1/merge';
    const selection = resolveSelection(event, ref);
    assert.ok(selection === 'full' || /^cases:.+/.test(selection) || /^area:[a-z][a-z0-9-]*$/.test(selection), `${event} -> ${selection}`);
  }
});

// case: S-262.8
test('a pushed cases ref yields its decoded non-empty case list; other batch refs run the full gating batch', () => {
  const ids = 'S-010,S-027.1';
  const selection = resolveSelection('push', `batch/t1/cases/${encode(ids)}`);
  assert.deepEqual(batchArguments(selection), ['--cases', ids]);
  assert.equal(selectionIds(selection), ids);
  assert.deepEqual(batchArguments(resolveSelection('push', 'batch/plain')), []);
  assert.equal(selectionIds('full'), '');
});

// case: S-262.18
test('a pushed area ref selects that QA catalog area as a partial run', () => {
  const selection = resolveSelection('push', 'batch/t1/areas/marketplace');
  assert.equal(selection, 'area:marketplace');
  assert.deepEqual(batchArguments(selection), ['--area', 'marketplace']);
  assert.equal(selectionIds(selection), '@area:marketplace');
  assert.equal(sharedUnitSuiteMode(selection), 'skip');
  assert.equal(sharedUnitSuiteMode(resolveSelection('push', 'batch/t1/areas/studio')),
    'skip');
});

// case: S-262.8
test('manual dispatch uses the full batch and a PR cannot start it', () => {
  assert.equal(resolveSelection('workflow_dispatch', 'any'), 'full');
  assert.deepEqual(batchArguments('full'), []);
  assert.throws(() => resolveSelection('pull_request', 'any'), /no declared case selection/);
});

// case: S-262.30
test('only opt-in batch pushes share a branch concurrency group', () => {
  const rollingPush = "github.event_name == 'push' && github.run_attempt == 1 && !github.event.deleted && startsWith(github.ref, 'refs/heads/batch/rolling/branches/')";
  assert.equal(workflow.concurrency.group, `journey-batch-\${{ ${rollingPush} && github.ref || github.run_id }}`);
  assert.equal(workflow.concurrency['cancel-in-progress'], `\${{ ${rollingPush} }}`);
  assert.deepEqual(workflow.on.push.branches, ['batch/**']);
  assert.equal(workflow.on.pull_request, undefined);
  assert.equal(resolveSelection('push', 'batch/rolling/branches/workspace'), 'full');
  assert.equal(resolveSelection('push', 'batch/rolling/branches/workspace/areas/marketplace'), 'area:marketplace');
});

// case: S-262.21
test('PRs do not run Journey delta while nightly, manual, and release live journeys remain', () => {
  const nightly = load(readFileSync(resolve(root, '.github/workflows/nightly-user-journey.yml'), 'utf8'));
  const batch = load(readFileSync(resolve(root, '.github/workflows/journey-batch.yml'), 'utf8'));
  const release = load(readFileSync(resolve(root, '.github/workflows/release-build-candidate.yml'), 'utf8'));
  assert.equal(existsSync(resolve(root, '.github/workflows/journey-pr.yml')), false,
    'the expensive PR baseline delta workflow is retired');
  assert.equal(existsSync(resolve(root, '.github/workflows/installer-journey.yml')), false,
    'the redundant installer-journey wrapper is retired in favor of journey-batch/reusable-installer-journey');
  assert.ok(nightly.on.schedule?.length, 'nightly Journey workflow keeps its schedule');
  assert.equal(nightly.jobs.installer.uses, './.github/workflows/reusable-installer-journey.yml');
  assert.equal(batch.on.workflow_dispatch !== undefined, true,
    'the full Journey batch remains manually runnable');
  assert.equal(release.jobs['live-journey-gate'].uses, './.github/workflows/kb-journey-live-gate.yml');
});

// case: S-262.8
test('only an explicit case selection skips the shared generic unit suite', () => {
  const targeted = resolveSelection('push', `batch/t1/cases/${encode('S-268.1')}`);
  assert.equal(sharedUnitSuiteMode(targeted), 'skip');
  for (const selection of [
    resolveSelection('push', 'batch/plain'),
    resolveSelection('workflow_dispatch', 'main'),
  ]) {
    assert.equal(sharedUnitSuiteMode(selection), 'run');
  }
  assert.throws(() => sharedUnitSuiteMode(''), /unknown journey batch selection/);
  assert.throws(() => sharedUnitSuiteMode(`cases:${encode('  ')}`), /unknown journey batch selection/);
});

// case: S-262.8
test('an undeclared trigger and an empty encoded selection are refused', () => {
  assert.throws(() => resolveSelection('schedule', 'x'), /no declared case selection for trigger "schedule"/);
  assert.throws(() => resolveSelection('push', `batch/t/cases/${encode('  ')}`), /empty case selection/);
  assert.throws(() => resolveSelection('push', 'batch/t/areas/Marketplace'), /invalid or empty product area/);
  assert.throws(() => batchArguments('area:Bad'), /unknown journey batch selection/);
  assert.throws(() => batchArguments(''), /unknown journey batch selection/);
});

// case: S-262.8
test('journey batch delegates to Go kb-journey gate and live gate with zero legacy Python references', () => {
  assert.equal(workflow.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml');
  assert.equal(workflow.jobs['kb-journey-live'].uses, './.github/workflows/kb-journey-live-gate.yml');
  assert.equal(workflow.jobs['kb-journey-live'].needs, 'kb-journey-gate');
  assert.doesNotMatch(readFileSync(resolve(root, '.github/workflows/journey-batch.yml'), 'utf8'), /e2e\/journey\//);
});

test('journey case preflight uses the QA scanner to reject dynamic cases declarations', () => {
  const fixture = mkdtempSync(resolve(tmpdir(), 'journey-case-preflight-'));
  try {
    const scenarios = resolve(fixture, 'docs/qa/scenarios');
    const journey = resolve(fixture, 'e2e/journey');
    mkdirSync(scenarios, { recursive: true });
    mkdirSync(journey, { recursive: true });
    writeFileSync(resolve(scenarios, 'S-001-fixture.md'), [
      '---',
      'id: S-001',
      'title: Fixture',
      'persona: solo-developer',
      'area: journey',
      'priority: P1',
      'status: active',
      'release: false',
      'modes: [local]',
      'surfaces: [cli]',
      '---',
      '',
      '## Goal',
      'Exercise the journey declaration scanner.',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-001.1 | Run the check | The declaration is reported |',
      '',
    ].join('\n'));
    writeFileSync(resolve(journey, 'secured_execution_steps.py'), [
      'case_ids = ["S-001.1"]',
      'journey.step("dynamic claim", "auth", check, cases=case_ids)',
      '',
    ].join('\n'));

    const result = validateJourneyCaseDeclarations(fixture);
    assert.equal(result.diagnostics.length, 1);
    assert.match(result.diagnostics[0].file, /secured_execution_steps\.py$/);
    assert.equal(result.diagnostics[0].message,
      'case claim outside a literal cases=[...]; the validator cannot see it');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
