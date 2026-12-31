#!/usr/bin/env node

import { readAffectedSource } from './affected-ci-source.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const allowedUnselected = new Set(['success', 'skipped']);
const shaPattern = /^[0-9a-f]{40}$/;

export function evaluateAffectedPrGate(input) {
  const { expectedSha, actualSha, expectedBaseSha, actualBaseSha } = input;
  if (!shaPattern.test(expectedSha ?? '') || actualSha !== expectedSha) {
    throw new Error(`tested merge SHA mismatch: expected ${expectedSha || '(missing)'}, checked out ${actualSha || '(missing)'}`);
  }
  if (!shaPattern.test(expectedBaseSha ?? '') || actualBaseSha !== expectedBaseSha) {
    throw new Error(`tested base SHA mismatch: expected ${expectedBaseSha || '(missing)'}, verified base ${actualBaseSha || '(missing)'}`);
  }

  const required = ['prStructure', 'preflight', 'buildTools', 'agentGuidanceSync', 'internalTests', 'plan'];
  for (const name of required) {
    if (input.results?.[name] !== 'success') {
      throw new Error(`required result ${name} is ${input.results?.[name] || 'missing'}, expected success`);
    }
  }
  if (typeof input.fullExecution !== 'boolean') throw new Error('fullExecution is missing or malformed');
  if (typeof input.qaCasesChanged !== 'boolean') throw new Error('qaCasesChanged is missing or malformed');
  if (typeof input.docsOnly !== 'boolean') throw new Error('docsOnly is missing or malformed');
  if (typeof input.isDraft !== 'boolean') throw new Error('isDraft is missing or malformed');
  if (typeof input.releaseContractsRequired !== 'boolean') throw new Error('releaseContractsRequired is missing or malformed');
  if (input.eventName !== 'pull_request' && input.eventName !== 'merge_group') {
    throw new Error(`eventName is ${input.eventName || 'missing'}, expected pull_request or merge_group`);
  }
  if (input.fullCi && !input.fullExecution) throw new Error('full-ci requires the full affected build and test gate');
  if (input.docsOnly && (input.fullExecution || input.fullCi)) {
    throw new Error('docs-only draft route cannot bypass full execution or full-ci');
  }
  const workspaceStandardsResult = input.results?.workspaceStandards;
  if (input.docsOnly) {
    requireSelectedResult('workspace standards', workspaceStandardsResult, false);
  } else if (workspaceStandardsResult !== 'success') {
    throw new Error(`required result workspaceStandards is ${workspaceStandardsResult || 'missing'}, expected success`);
  }
  const expectedTestPlan = input.fullExecution ? 'success' : 'skipped';
  if (input.results?.testPlan !== expectedTestPlan) {
    throw new Error(`affected test plan result is ${input.results?.testPlan || 'missing'}, expected ${expectedTestPlan}`);
  }
  const expectedCliQa = input.fullExecution ? 'success' : 'skipped';
  if (input.results?.cliQa !== expectedCliQa) {
    throw new Error(`affected CLI build and QA result is ${input.results?.cliQa || 'missing'}, expected ${expectedCliQa}`);
  }
  const expectedCaseValidation = input.qaCasesChanged && !input.fullExecution ? 'success' : 'skipped';
  if (input.results?.qaCaseValidation !== expectedCaseValidation) {
    throw new Error(`QA case and claims validation result is ${input.results?.qaCaseValidation || 'missing'}, expected ${expectedCaseValidation}`);
  }
  const expectedLintResult = input.fullExecution ? 'skipped' : 'success';
  if (input.results?.lint !== expectedLintResult) {
    throw new Error(`fast affected lint result is ${input.results?.lint || 'missing'}, expected ${expectedLintResult}`);
  }
  for (const name of ['build', 'checks', 'tests']) {
    const expected = input.fullExecution ? 'success' : 'skipped';
    if (input.results?.[name] !== expected) {
      throw new Error(`affected ${name} result is ${input.results?.[name] || 'missing'}, expected ${expected}`);
    }
  }

  if (!Array.isArray(input.selectedDocker) || input.selectedDocker.some((suite) => typeof suite !== 'string' || !/^[a-z][a-z0-9-]*$/.test(suite))) {
    throw new Error('selected Docker suite output is missing or malformed');
  }
  if (!Array.isArray(input.perimeterGeneric) || input.perimeterGeneric.some((suite) => typeof suite !== 'string' || !/^[a-z][a-z0-9-]*$/.test(suite))) {
    throw new Error('perimeter generic suite output is missing or malformed');
  }
  if (typeof input.fullCi !== 'boolean') throw new Error('fullCi is missing or malformed');
  for (const name of ['selectedAuth', 'selectedOauth', 'selectedLauncher', 'selectedLauncherContracts', 'launcherChanged', 'qaCasesChanged', 'releasePreflightRequired', 'perimeterAutoE2e', 'perimeterHasAuth', 'perimeterHasOauth']) {
    if (typeof input[name] !== 'boolean') throw new Error(`selector output ${name} is missing or malformed`);
  }

  const { results } = input;
  const perimeterE2eActive = input.eventName === 'pull_request' && !input.fullCi && !input.isDraft && input.perimeterAutoE2e;
  if (input.fullCi) {
    // On full-ci PRs, e2e-platform runs all 13 suites once; affected-e2e-* must stay skipped.
    for (const [label, result] of [
      ['E2E preparation', results.e2ePrepare],
      ['Docker E2E', results.e2eDocker],
      ['Auth E2E', results.e2eAuth],
      ['OAuth E2E', results.e2eOauth],
    ]) requireSelectedResult(label, result, false);
    requireSelectedResult('Platform E2E', results.e2ePlatform, true);
    requireSelectedResult('release build preflight', results.releasePreflight, input.releasePreflightRequired);
  } else if (perimeterE2eActive) {
    const e2eSelected = input.perimeterGeneric.length > 0 || input.perimeterHasAuth || input.perimeterHasOauth;
    requireSelectedResult('E2E preparation', results.e2ePrepare, e2eSelected);
    requireSelectedResult('Docker E2E', results.e2eDocker, input.perimeterGeneric.length > 0);
    requireSelectedResult('Auth E2E', results.e2eAuth, input.perimeterHasAuth);
    requireSelectedResult('OAuth E2E', results.e2eOauth, input.perimeterHasOauth);
    requireSelectedResult('Platform E2E', results.e2ePlatform, false);
    requireSelectedResult('release build preflight', results.releasePreflight, false);
    requireSelectedResult('launcher E2E', results.launcherE2e, false);
  } else {
    for (const [label, result] of [
      ['E2E preparation', results.e2ePrepare],
      ['Docker E2E', results.e2eDocker],
      ['Auth E2E', results.e2eAuth],
      ['OAuth E2E', results.e2eOauth],
      ['Platform E2E', results.e2ePlatform],
      ['release build preflight', results.releasePreflight],
      ['launcher E2E', results.launcherE2e],
    ]) requireSelectedResult(label, result, false);
  }

  requireSelectedResult('release tooling contracts', results.releaseToolingContracts, input.releaseContractsRequired);
  const launcherContractsSelected = input.launcherChanged || input.selectedLauncherContracts;
  requireSelectedResult('launcher contracts', results.launcherContracts, launcherContractsSelected);
  if (input.fullCi) requireSelectedResult('launcher E2E', results.launcherE2e, input.launcherChanged || input.selectedLauncher);

  const standardsNote = input.docsOnly
    ? 'workspace standards skipped for draft-only diff'
    : 'fast no-build workspace standards';
  const scope = input.fullExecution
    ? `Full affected checks (build, complete lint, type-check, unit/CLI, and CLI build/QA validation; ${standardsNote})${input.fullCi ? ', plus selected E2E/release checks' : '; selected E2E/release checks remain deferred'}`
    : `Fast PR checks (affected lint except exported-parameter rule pending cross-package declarations, ${standardsNote}, dependency policy, Go control-plane tests, selector and SHA); full lint, affected build/type-check/unit/CLI and non-perimeter E2E/release checks are deferred${perimeterE2eActive ? '; perimeter auto-E2E runs targeted Docker/auth suites' : ''}${input.qaCasesChanged ? '; the lightweight QA case/claims validator runs for changed product cases' : ''}`;
  return [
    `Tested merge SHA: ${actualSha}`,
    `Tested base SHA: ${actualBaseSha}`,
    `Gate scope: ${scope}`,
    `Selected Docker suites: ${JSON.stringify(input.selectedDocker)}`,
    `Selected auth: ${input.selectedAuth}`,
    `Selected OAuth: ${input.selectedOauth}`,
    `Selected launcher: ${input.selectedLauncher || input.launcherChanged}`,
    `Perimeter auto-E2E: ${perimeterE2eActive ? `enabled (docker=${JSON.stringify(input.perimeterGeneric)}, auth=${input.perimeterHasAuth}, oauth=${input.perimeterHasOauth})` : 'not triggered'}`,
    `Heavy PR validation: ${input.fullCi ? 'enabled' : perimeterE2eActive ? 'perimeter E2E only (use full-ci for full suite)' : 'deferred to nightly/release (use full-ci to opt in)'}`,
    `Affected PR gate passed for ${actualSha}.`,
  ].join('\n');
}

function requireSelectedResult(label, result, selected) {
  if (selected) {
    if (result !== 'success') throw new Error(`${label} is ${result || 'missing'}, expected success for selected scope`);
  } else if (!allowedUnselected.has(result)) {
    throw new Error(`${label} is ${result || 'missing'} for unselected scope`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { sha: actualSha, base: actualBaseSha } = readAffectedSource();
    const selectedDocker = JSON.parse(process.env.SELECTED_DOCKER ?? 'null');
    const perimeterGeneric = JSON.parse(process.env.PERIMETER_GENERIC ?? 'null');
    const flag = (name) => process.env[name] === 'true' ? true : process.env[name] === 'false' ? false : null;
    const summary = evaluateAffectedPrGate({
      expectedSha: process.env.EXPECTED_SHA,
      expectedBaseSha: process.env.EXPECTED_BASE_SHA,
      eventName: process.env.EVENT_NAME,
      docsOnly: flag('DOCS_ONLY'),
      isDraft: flag('IS_DRAFT') ?? false,
      fullCi: flag('FULL_CI'),
      fullExecution: flag('FULL_EXECUTION'),
      actualSha,
      actualBaseSha,
      selectedDocker,
      selectedAuth: flag('SELECTED_AUTH'),
      selectedOauth: flag('SELECTED_OAUTH'),
      selectedLauncher: flag('SELECTED_LAUNCHER'),
      selectedLauncherContracts: flag('SELECTED_LAUNCHER_CONTRACTS'),
      launcherChanged: flag('LAUNCHER_CHANGED'),
      qaCasesChanged: flag('QA_CASES_CHANGED'),
      releasePreflightRequired: flag('RELEASE_PREFLIGHT_REQUIRED'),
      releaseContractsRequired: flag('RELEASE_CONTRACTS_REQUIRED') ?? false,
      perimeterAutoE2e: flag('PERIMETER_AUTO_E2E'),
      perimeterGeneric,
      perimeterHasAuth: flag('PERIMETER_HAS_AUTH'),
      perimeterHasOauth: flag('PERIMETER_HAS_OAUTH'),
      results: {
        prStructure: process.env.PR_STRUCTURE_RESULT,
        preflight: process.env.PREFLIGHT_RESULT,
        buildTools: process.env.BUILD_TOOLS_RESULT,
        agentGuidanceSync: process.env.AGENT_GUIDANCE_SYNC_RESULT,
        workspaceStandards: process.env.WORKSPACE_STANDARDS_RESULT,
        lint: process.env.LINT_RESULT,
        releasePreflight: process.env.RELEASE_PREFLIGHT_RESULT,
        releaseToolingContracts: process.env.RELEASE_TOOLING_CONTRACTS_RESULT,
        build: process.env.BUILD_RESULT,
        checks: process.env.CHECKS_RESULT,
        tests: process.env.TESTS_RESULT,
        internalTests: process.env.INTERNAL_TESTS_RESULT,
        plan: process.env.PLAN_RESULT,
        testPlan: process.env.TEST_PLAN_RESULT,
        cliQa: process.env.CLI_QA_RESULT,
        qaCaseValidation: process.env.QA_CASE_VALIDATION_RESULT,
        e2ePrepare: process.env.E2E_PREPARE_RESULT,
        e2eDocker: process.env.E2E_DOCKER_RESULT,
        e2eAuth: process.env.E2E_AUTH_RESULT,
        e2eOauth: process.env.E2E_OAUTH_RESULT,
        e2ePlatform: process.env.E2E_PLATFORM_RESULT,
        launcherContracts: process.env.LAUNCHER_CONTRACTS_RESULT,
        launcherE2e: process.env.LAUNCHER_E2E_RESULT,
      },
    });
    process.stdout.write(`${summary}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
