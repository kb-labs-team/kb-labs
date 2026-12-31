import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAffectedPrGate } from './affected-pr-gate.mjs';

const sha = 'a'.repeat(40);
const baseInput = () => ({
  expectedSha: sha,
  actualSha: sha,
  expectedBaseSha: 'b'.repeat(40),
  actualBaseSha: 'b'.repeat(40),
  eventName: 'pull_request',
  docsOnly: false,
  isDraft: false,
  fullCi: false,
  fullExecution: false,
  qaCasesChanged: false,
  selectedDocker: [],
  selectedAuth: false,
  selectedOauth: false,
  selectedLauncher: false,
  selectedLauncherContracts: false,
  launcherChanged: false,
  releasePreflightRequired: false,
  releaseContractsRequired: false,
  perimeterAutoE2e: false,
  perimeterGeneric: [],
  perimeterHasAuth: false,
  perimeterHasOauth: false,
  results: {
    prStructure: 'success',
    preflight: 'success',
    buildTools: 'success',
    agentGuidanceSync: 'success',
    workspaceStandards: 'success',
    lint: 'success',
    releasePreflight: 'skipped',
    releaseToolingContracts: 'skipped',
    build: 'skipped',
    checks: 'skipped',
    tests: 'skipped',
    internalTests: 'success',
    plan: 'success',
    testPlan: 'skipped',
    cliQa: 'skipped',
    qaCaseValidation: 'skipped',
    e2ePrepare: 'skipped',
    e2eDocker: 'skipped',
    e2eAuth: 'skipped',
    e2eOauth: 'skipped',
    e2ePlatform: 'skipped',
    launcherContracts: 'skipped',
    launcherE2e: 'skipped',
  },
});

// case: S-262.25
test('PR affected gate accepts a valid docs-only plan and records exact SHAs', () => {
  const result = evaluateAffectedPrGate(baseInput());
  assert.match(result, /Tested merge SHA: a{40}/);
  assert.match(result, /Tested base SHA: b{40}/);
  assert.match(result, /Selected Docker suites: \[\]/);
});

// case: S-262.28
test('QA case changes require the lightweight case/claims validator', () => {
  const changed = baseInput();
  changed.qaCasesChanged = true;
  changed.results.qaCaseValidation = 'success';
  const result = evaluateAffectedPrGate(changed);
  assert.match(result, /lightweight QA case\/claims validator/);
  const missingValidation = baseInput();
  missingValidation.qaCasesChanged = true;
  assert.throws(() => evaluateAffectedPrGate(missingValidation), /QA case and claims validation result is skipped/);
});

// case: S-262.28
test('full execution delegates case validation to the existing CLI QA lane exactly once', () => {
  const full = baseInput();
  full.fullExecution = true;
  full.qaCasesChanged = true;
  full.results.build = 'success';
  full.results.checks = 'success';
  full.results.tests = 'success';
  full.results.testPlan = 'success';
  full.results.cliQa = 'success';
  full.results.lint = 'skipped';
  assert.doesNotThrow(() => evaluateAffectedPrGate(full));
});

// case: S-262.25
test('PR affected gate fails closed for missing results, agent-guidance drift, and SHA mismatches', () => {
  const failedStructure = baseInput();
  failedStructure.results.prStructure = 'failure';
  assert.throws(() => evaluateAffectedPrGate(failedStructure), /required result prStructure is failure/);

  const driftedGuidance = baseInput();
  driftedGuidance.results.agentGuidanceSync = 'failure';
  assert.throws(() => evaluateAffectedPrGate(driftedGuidance), /required result agentGuidanceSync is failure/);

  const missing = baseInput();
  delete missing.results.lint;
  assert.throws(() => evaluateAffectedPrGate(missing), /fast affected lint result is missing/);

  const wrongMerge = baseInput();
  wrongMerge.actualSha = 'c'.repeat(40);
  assert.throws(() => evaluateAffectedPrGate(wrongMerge), /merge SHA mismatch/);

  const wrongBase = baseInput();
  wrongBase.actualBaseSha = 'c'.repeat(40);
  assert.throws(() => evaluateAffectedPrGate(wrongBase), /base SHA mismatch/);
});

// case: S-262.25
test('full-ci PR gate runs e2e-platform once and skips duplicate affected-e2e-* lanes', () => {
  const fullCi = baseInput();
  fullCi.fullCi = true;
  fullCi.fullExecution = true;
  fullCi.results.cliQa = 'success';
  fullCi.results.testPlan = 'success';
  fullCi.results.lint = 'skipped';
  fullCi.results.build = 'success';
  fullCi.results.checks = 'success';
  fullCi.results.tests = 'success';
  fullCi.selectedOauth = true;
  fullCi.selectedDocker = ['gateway'];
  fullCi.results.e2ePlatform = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(fullCi), /Platform E2E is skipped/);

  fullCi.results.e2ePlatform = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(fullCi));

  const failedDuplicate = structuredClone(fullCi);
  failedDuplicate.results.e2eDocker = 'failure';
  assert.throws(() => evaluateAffectedPrGate(failedDuplicate), /Docker E2E is failure/);
});

// case: S-262.25
test('PR affected gate requires launcher contracts and Journey when selector or files require them', () => {
  const selected = baseInput();
  selected.fullCi = true;
  selected.fullExecution = true;
  selected.results.cliQa = 'success';
  selected.results.testPlan = 'success';
  selected.results.lint = 'skipped';
  selected.results.build = 'success';
  selected.results.checks = 'success';
  selected.results.tests = 'success';
  selected.results.e2ePlatform = 'success';
  selected.selectedLauncher = true;
  assert.throws(() => evaluateAffectedPrGate(selected), /launcher E2E is skipped/);
  selected.results.launcherE2e = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(selected));

  selected.selectedLauncherContracts = true;
  selected.results.launcherContracts = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(selected));

  const changed = baseInput();
  changed.fullCi = true;
  changed.fullExecution = true;
  changed.results.cliQa = 'success';
  changed.results.testPlan = 'success';
  changed.results.lint = 'skipped';
  changed.results.build = 'success';
  changed.results.checks = 'success';
  changed.results.tests = 'success';
  changed.results.e2ePlatform = 'success';
  changed.launcherChanged = true;
  changed.results.launcherContracts = 'success';
  changed.results.launcherE2e = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(changed));
});

// case: S-262.25
test('PR affected gate requires release preflight and release-tooling contracts when selected', () => {
  const selected = baseInput();
  selected.fullCi = true;
  selected.fullExecution = true;
  selected.results.cliQa = 'success';
  selected.results.testPlan = 'success';
  selected.results.lint = 'skipped';
  selected.results.build = 'success';
  selected.results.checks = 'success';
  selected.results.tests = 'success';
  selected.results.e2ePlatform = 'success';
  selected.releasePreflightRequired = true;
  selected.results.releasePreflight = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(selected), /release build preflight is skipped/);
  selected.results.releasePreflight = 'failure';
  assert.throws(() => evaluateAffectedPrGate(selected), /release build preflight is failure/);
  selected.results.releasePreflight = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(selected));

  const contracts = baseInput();
  contracts.releaseContractsRequired = true;
  assert.throws(() => evaluateAffectedPrGate(contracts), /release.*contract.*skipped/i);
  contracts.results.releaseToolingContracts = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(contracts));

  const missingCaseSelector = baseInput();
  delete missingCaseSelector.qaCasesChanged;
  assert.throws(() => evaluateAffectedPrGate(missingCaseSelector), /qaCasesChanged is missing or malformed/);
  const missingCaseResult = baseInput();
  missingCaseResult.qaCasesChanged = true;
  delete missingCaseResult.results.qaCaseValidation;
  assert.throws(() => evaluateAffectedPrGate(missingCaseResult), /QA case and claims validation result is missing/);
  const missingSelector = baseInput();
  missingSelector.releasePreflightRequired = null;
  assert.throws(() => evaluateAffectedPrGate(missingSelector), /releasePreflightRequired is missing/);
});

// case: S-262.25
test('ordinary PR gate defers selected E2E and release work while retaining launcher contracts', () => {
  const selected = baseInput();
  selected.selectedDocker = ['gateway'];
  selected.selectedAuth = true;
  selected.selectedOauth = true;
  selected.selectedLauncher = true;
  selected.launcherChanged = true;
  selected.releasePreflightRequired = true;
  selected.results.launcherContracts = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(selected));

  selected.results.e2eDocker = 'failure';
  assert.throws(() => evaluateAffectedPrGate(selected), /Docker E2E is failure/);
});

// case: S-262.21
test('PR gate separates launcher E2E selection from the Go contract matrix and fails closed on a missing selector', () => {
  const unrelatedGlobalLauncherE2E = baseInput();
  unrelatedGlobalLauncherE2E.selectedLauncher = true;
  assert.doesNotThrow(() => evaluateAffectedPrGate(unrelatedGlobalLauncherE2E),
    'global E2E selection alone does not require the Go contract matrix');

  const selectedContracts = baseInput();
  selectedContracts.selectedLauncherContracts = true;
  assert.throws(() => evaluateAffectedPrGate(selectedContracts), /launcher contracts is skipped/);
  selectedContracts.results.launcherContracts = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(selectedContracts));

  const missingSelector = baseInput();
  delete missingSelector.selectedLauncherContracts;
  assert.throws(() => evaluateAffectedPrGate(missingSelector), /selectedLauncherContracts is missing/);
});

test('affected lint is required in both fast PR and full merge-group gates, and scope is explicit', () => {
  const fast = baseInput();
  const summary = evaluateAffectedPrGate(fast);
  assert.match(summary, /Fast PR checks \(affected lint except exported-parameter rule/);
  fast.results.lint = 'failure';
  assert.throws(() => evaluateAffectedPrGate(fast), /fast affected lint result is failure/);

  const full = baseInput();
  full.fullExecution = true;
  full.results.cliQa = 'success';
  full.results.testPlan = 'success';
  full.results.lint = 'skipped';
  full.results.build = 'success';
  full.results.checks = 'success';
  full.results.tests = 'success';
  assert.match(evaluateAffectedPrGate(full), /Full affected checks \(build, complete lint, type-check, unit\/CLI, and CLI build\/QA validation; fast no-build workspace standards\)/);
});

test('merge-group gate requires full affected build, checks, and tests', () => {
  const full = baseInput();
  full.fullExecution = true;
  full.results.cliQa = 'success';
  full.results.testPlan = 'success';
  full.results.lint = 'skipped';
  full.results.build = 'success';
  full.results.checks = 'success';
  full.results.tests = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(full));

  full.results.cliQa = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(full), /affected CLI build and QA result is skipped, expected success/);
  full.results.cliQa = 'success';

  full.results.tests = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(full), /affected tests result is skipped, expected success/);
});

// case: S-262.28
test('ordinary PR skips the test plan while full execution requires its successful plan', () => {
  const fast = baseInput();
  assert.equal(fast.results.testPlan, 'skipped');
  assert.doesNotThrow(() => evaluateAffectedPrGate(fast));

  const full = baseInput();
  full.fullExecution = true;
  full.results.cliQa = 'success';
  full.results.lint = 'skipped';
  full.results.build = 'success';
  full.results.checks = 'success';
  full.results.tests = 'success';
  full.results.testPlan = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(full), /affected test plan result is skipped, expected success/);
  delete full.results.testPlan;
  assert.throws(() => evaluateAffectedPrGate(full), /affected test plan result is missing, expected success/);
  full.results.testPlan = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(full));
});

// case: S-262.25
test('PR affected gate rejects missing and malformed selector outputs', () => {
  const missing = baseInput();
  missing.selectedOauth = null;
  assert.throws(() => evaluateAffectedPrGate(missing), /selectedOauth is missing/);
  const malformed = baseInput();
  malformed.selectedDocker = 'gateway';
  assert.throws(() => evaluateAffectedPrGate(malformed), /Docker suite output is missing or malformed/);
  const malformedPerimeter = baseInput();
  malformedPerimeter.perimeterGeneric = 'gateway';
  assert.throws(() => evaluateAffectedPrGate(malformedPerimeter), /perimeter generic suite output is missing or malformed/);
  const missingEvent = baseInput();
  delete missingEvent.eventName;
  assert.throws(() => evaluateAffectedPrGate(missingEvent), /eventName is missing/);
});

// case: S-262.22
test('workspace standards are required on PR and merge_group except draft-only diffs', () => {
  const missingStandards = baseInput();
  missingStandards.results.workspaceStandards = 'skipped';
  assert.throws(() => evaluateAffectedPrGate(missingStandards), /workspaceStandards is skipped, expected success/);

  const failedStandards = baseInput();
  failedStandards.results.workspaceStandards = 'failure';
  assert.throws(() => evaluateAffectedPrGate(failedStandards), /workspaceStandards is failure, expected success/);

  const draftOnly = baseInput();
  draftOnly.docsOnly = true;
  draftOnly.results.workspaceStandards = 'skipped';
  assert.match(evaluateAffectedPrGate(draftOnly), /workspace standards skipped for draft-only diff/);

  const invalidDraftFull = baseInput();
  invalidDraftFull.eventName = 'merge_group';
  invalidDraftFull.docsOnly = true;
  invalidDraftFull.fullExecution = true;
  assert.throws(() => evaluateAffectedPrGate(invalidDraftFull), /docs-only draft route cannot bypass full execution/);
});

// case: S-262.23
test('perimeter PRs require targeted Docker/auth E2E when non-draft while draft and merge_group defer them', () => {
  const perimeter = baseInput();
  perimeter.perimeterAutoE2e = true;
  perimeter.perimeterGeneric = ['gateway', 'services'];
  perimeter.perimeterHasAuth = true;
  assert.throws(() => evaluateAffectedPrGate(perimeter), /E2E preparation is skipped/);

  perimeter.results.e2ePrepare = 'success';
  assert.throws(() => evaluateAffectedPrGate(perimeter), /Docker E2E is skipped/);

  perimeter.results.e2eDocker = 'success';
  assert.throws(() => evaluateAffectedPrGate(perimeter), /Auth E2E is skipped/);

  perimeter.results.e2eAuth = 'success';
  const summary = evaluateAffectedPrGate(perimeter);
  assert.match(summary, /Perimeter auto-E2E: enabled \(docker=\["gateway","services"\], auth=true, oauth=false\)/);

  const oauthPerimeter = baseInput();
  oauthPerimeter.perimeterAutoE2e = true;
  oauthPerimeter.perimeterGeneric = [];
  oauthPerimeter.perimeterHasAuth = false;
  oauthPerimeter.perimeterHasOauth = true;
  assert.throws(() => evaluateAffectedPrGate(oauthPerimeter), /E2E preparation is skipped/);
  oauthPerimeter.results.e2ePrepare = 'success';
  assert.throws(() => evaluateAffectedPrGate(oauthPerimeter), /OAuth E2E is skipped/);
  oauthPerimeter.results.e2eOauth = 'success';
  assert.match(evaluateAffectedPrGate(oauthPerimeter), /Perimeter auto-E2E: enabled \(docker=\[\], auth=false, oauth=true\)/);

  const draftPerimeter = baseInput();
  draftPerimeter.isDraft = true;
  draftPerimeter.perimeterAutoE2e = true;
  draftPerimeter.perimeterGeneric = ['gateway'];
  draftPerimeter.perimeterHasAuth = true;
  assert.doesNotThrow(() => evaluateAffectedPrGate(draftPerimeter));

  const authOnly = baseInput();
  authOnly.perimeterAutoE2e = true;
  authOnly.perimeterGeneric = [];
  authOnly.perimeterHasAuth = true;
  authOnly.results.e2ePrepare = 'success';
  authOnly.results.e2eDocker = 'skipped';
  authOnly.results.e2eAuth = 'success';
  assert.doesNotThrow(() => evaluateAffectedPrGate(authOnly));

  const mergeGroup = baseInput();
  mergeGroup.eventName = 'merge_group';
  mergeGroup.fullExecution = true;
  mergeGroup.perimeterAutoE2e = true;
  mergeGroup.perimeterGeneric = ['gateway', 'services'];
  mergeGroup.perimeterHasAuth = true;
  mergeGroup.results.lint = 'skipped';
  mergeGroup.results.build = 'success';
  mergeGroup.results.checks = 'success';
  mergeGroup.results.tests = 'success';
  mergeGroup.results.testPlan = 'success';
  mergeGroup.results.cliQa = 'success';
  assert.match(evaluateAffectedPrGate(mergeGroup), /Perimeter auto-E2E: not triggered/);
});
