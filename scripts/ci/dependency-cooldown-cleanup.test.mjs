import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  auditRegressed,
  cleanWorkspace,
  lockHasTargetImporterVersion,
  removeYamlMapEntry,
  removeYamlSequenceValue,
} from './dependency-cooldown-cleanup.mjs';

test('removing the final release age exception leaves a valid empty sequence', () => {
  assert.equal(removeYamlSequenceValue('minimumReleaseAgeExclude:\n  - example@1.2.3\n', 'minimumReleaseAgeExclude', 'example@1.2.3'),
    'minimumReleaseAgeExclude: []\n');
});

test('removing the final release age exception removes a pre-header TEMP comment', () => {
  const input = 'minimumReleaseAge: 10080\n# TEMP: critical advisory fix; remove after 2026-12-06.\nminimumReleaseAgeExclude:\n  - example@1.2.3\nstrictDepBuilds: true\n';
  assert.equal(
    removeYamlSequenceValue(input, 'minimumReleaseAgeExclude', 'example@1.2.3'),
    'minimumReleaseAge: 10080\nminimumReleaseAgeExclude: []\nstrictDepBuilds: true\n',
  );
});

test('removing the final map entry removes a pre-header TEMP comment', () => {
  const input = 'minimumReleaseAge: 10080\n# TEMP: tracked temporary override.\noverrides:\n  example: 1.0.1\n';
  assert.equal(
    removeYamlMapEntry(input, 'overrides', 'example'),
    'minimumReleaseAge: 10080\noverrides: {}\n',
  );
});

function vulnerableFinding(version = '1.0.0', severity = 'moderate') {
  return { id: 'GHSA-abcd-efgh-ijkl', label: 'GHSA-abcd-efgh-ijkl', name: 'example', severity,
    exposures: new Set([JSON.stringify([version, 'root>example'])]) };
}

async function fixture(t, { workspace, policy }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dependency-cooldown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const policyPath = path.join(root, 'scripts', 'ci', 'dependency-cooldown.json');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(path.dirname(policyPath), { recursive: true }));
  await writeFile(path.join(root, 'pnpm-workspace.yaml'), workspace);
  await writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\nimporters:\n  .:\n\npackages:\n');
  await writeFile(path.join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  await writeFile(policyPath, `${JSON.stringify({ deferrals: [], temporaryOverrides: policy }, null, 2)}\n`);
  return { root, policyPath };
}

test('young releases and overrides produce no edits or package-manager calls', async (t) => {
  const { root, policyPath } = await fixture(t, {
    workspace: 'minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - example@1.2.3\n', policy: [],
  });
  let calls = 0;
  const result = await cleanWorkspace({ root, policyPath, now: Date.parse('2026-12-10T00:00:00Z'),
    metadataLookup: async () => '2026-12-09T00:00:00Z',
    commandRunner: async () => { calls += 1; }, auditRunner: () => { calls += 1; return []; } });
  assert.deepEqual(result, { changed: false, outcomes: [] });
  assert.equal(calls, 0);
});

test('failed audit restores the workspace, lockfile, policy, and refuses a new exposure', async (t) => {
  const selector = 'eslint-plugin-sonarjs@4.0.3>minimatch';
  const temporary = { selector, value: '11.0.9', package: 'eslint-plugin-sonarjs', version: '4.2.3', reason: 'tracked' };
  const workspace = `minimumReleaseAge: 10080\noverrides:\n  '${selector}': '11.0.9'\n`;
  const { root, policyPath } = await fixture(t, { workspace, policy: [temporary] });
  const before = await Promise.all(['pnpm-workspace.yaml', 'pnpm-lock.yaml'].map((file) => readFile(path.join(root, file), 'utf8')));
  const policyBefore = await readFile(policyPath, 'utf8');
  const commandRunner = async (_command, args) => {
    if (args[0] === 'update') await writeFile(path.join(root, 'pnpm-lock.yaml'), [
      'lockfileVersion: "9.0"', 'importers:', '  infra/devkit:', '    devDependencies:', '      eslint-plugin-sonarjs:',
      '        specifier: ^4.0.3', '        version: 4.2.3(eslint@9.0.0)', 'packages:', '',
    ].join('\n'));
  };
  let audits = 0;
  const result = await cleanWorkspace({ root, policyPath, now: Date.parse('2026-12-10T00:00:00Z'),
    metadataLookup: async () => '2026-12-01T00:00:00Z', commandRunner,
    auditRunner: () => (++audits === 1 ? [] : [vulnerableFinding()]) });
  assert.equal(result.changed, false);
  assert.equal(result.outcomes[0].status, 'kept');
  assert.match(result.outcomes[0].reason, /audit/);
  assert.deepEqual(await Promise.all(['pnpm-workspace.yaml', 'pnpm-lock.yaml'].map((file) => readFile(path.join(root, file), 'utf8'))), before);
  assert.equal(await readFile(policyPath, 'utf8'), policyBefore);
});

test('successful override cleanup requires target importer resolution and removes policy tracking', async (t) => {
  const selector = 'eslint-plugin-sonarjs@4.0.3>minimatch';
  const temporary = { selector, value: '11.0.9', package: 'eslint-plugin-sonarjs', version: '4.2.3', reason: 'tracked' };
  const workspace = `minimumReleaseAge: 10080\noverrides:\n  '${selector}': '11.0.9'\n`;
  const { root, policyPath } = await fixture(t, { workspace, policy: [temporary] });
  const commandRunner = async (_command, args) => {
    if (args[0] === 'update') await writeFile(path.join(root, 'pnpm-lock.yaml'), [
      'lockfileVersion: "9.0"', 'importers:', '  infra/devkit:', '    devDependencies:', '      eslint-plugin-sonarjs:',
      '        specifier: ^4.0.3', '        version: 4.2.3(eslint@9.0.0)', 'packages:', '',
    ].join('\n'));
  };
  const result = await cleanWorkspace({ root, policyPath, now: Date.parse('2026-12-10T00:00:00Z'),
    metadataLookup: async () => '2026-12-01T00:00:00Z', commandRunner, auditRunner: () => [] });
  assert.equal(result.changed, true);
  assert.equal(result.outcomes[0].status, 'removed');
  assert.equal((await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).includes(selector), false);
  assert.deepEqual(JSON.parse(await readFile(policyPath, 'utf8')).temporaryOverrides, []);
});

test('audit comparison identifies new paths and increased severity', () => {
  assert.equal(auditRegressed([vulnerableFinding()], [vulnerableFinding()]), false);
  assert.equal(auditRegressed([vulnerableFinding()], [vulnerableFinding('2.0.0')]), true);
  assert.equal(auditRegressed([vulnerableFinding('1.0.0', 'low')], [vulnerableFinding('1.0.0', 'high')]), true);
});

test('target version must be resolved by a workspace importer', () => {
  const lock = [
    'lockfileVersion: \'9.0\'',
    'importers:',
    '  infra/devkit:',
    '    devDependencies:',
    '      eslint-plugin-sonarjs:',
    '        specifier: ^4.0.3',
    '        version: 4.2.3(eslint@9.39.4)',
    'packages:',
    '  eslint-plugin-sonarjs@4.2.3:',
    '',
  ].join('\n');
  assert.equal(lockHasTargetImporterVersion(lock, 'eslint-plugin-sonarjs', '4.2.3'), true);
  assert.equal(lockHasTargetImporterVersion(lock, 'eslint-plugin-sonarjs', '4.0.3'), false);
});

test('removing an exact release exclusion preserves surrounding YAML and comments', () => {
  const input = [
    'minimumReleaseAgeExclude:',
    '  # keep this unrelated note',
    "  - 'cross-spawn@7.1.2' # expired temporary exception",
    "  - 'other@1.2.3'",
    'strictDepBuilds: true',
    '',
  ].join('\n');
  const output = removeYamlSequenceValue(input, 'minimumReleaseAgeExclude', 'cross-spawn@7.1.2');
  assert.equal(output, [
    'minimumReleaseAgeExclude:',
    '  # keep this unrelated note',
    "  - 'other@1.2.3'",
    'strictDepBuilds: true',
    '',
  ].join('\n'));
});

test('removing a tracked temporary override keeps other overrides and comments intact', () => {
  const input = [
    'overrides:',
    '  react: ^19.0.0',
    '  # tracked temporary workaround',
    "  'eslint-plugin-sonarjs@4.0.3>minimatch': '11.0.9'",
    '  zod: ^4.6.7',
    'another: true',
    '',
  ].join('\n');
  const output = removeYamlMapEntry(input, 'overrides', 'eslint-plugin-sonarjs@4.0.3>minimatch');
  assert.equal(output, [
    'overrides:',
    '  react: ^19.0.0',
    '  zod: ^4.6.7',
    'another: true',
    '',
  ].join('\n'));
});
