import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runExternalCheck } from '../checks/lib/run-external-check.mjs';
import { checkWorkflowHygiene } from './ci-clean-machine-lanes-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const script = path.join(root, 'scripts/ci/ci-clean-machine-lanes-check.mjs');

test('clean-machine check preserves suite failures when its isolated HOME contains read-only Go files', (t) => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'ci-clean-machine-check-'));
  const bin = path.join(fixture, 'bin');
  const caches = path.join(fixture, 'go-caches');
  const detailsFile = path.join(fixture, 'python-invocation.json');
  mkdirSync(bin);
  mkdirSync(path.join(caches, 'mod'), { recursive: true });
  mkdirSync(path.join(caches, 'build'), { recursive: true });
  t.after(() => {
    const cleanupErrors = [];
    if (existsSync(detailsFile)) {
      const [isolatedHome] = readFileSync(detailsFile, 'utf8').trim().split('\n');
      const readonlyModules = path.join(isolatedHome, 'go', 'pkg', 'mod', 'fixture');
      if (existsSync(readonlyModules)) {
        try {
          chmodSync(readonlyModules, 0o755);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
    }
    try {
      rmSync(fixture, { recursive: true, force: true });
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'Could not remove clean-machine test fixture.');
  });

  const go = path.join(bin, 'go');
  writeFileSync(go, [
    '#!/bin/sh',
    'if [ "$1" = "env" ]; then',
    '  printf \'%s\\n%s\\n\' "$GOMODCACHE_FIXTURE" "$GOCACHE_FIXTURE"',
    '  exit 0',
    'fi',
    'printf \'%s\\n%s\\n%s\\n\' "$HOME" "$GOMODCACHE" "$GOCACHE" > "$CI_CLEAN_HOME_FILE"',
    'mkdir -p "$HOME/go/pkg/mod/fixture"',
    'printf data > "$HOME/go/pkg/mod/fixture/readonly"',
    'chmod 555 "$HOME/go/pkg/mod/fixture"',
    'printf \'journey suite failed before cleanup\\n\' >&2',
    'exit 7',
  ].join('\n') + '\n', { mode: 0o755 });

  const result = runExternalCheck(script, [], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: fixture,
      GOMODCACHE_FIXTURE: path.join(caches, 'mod'),
      GOCACHE_FIXTURE: path.join(caches, 'build'),
      CI_CLEAN_HOME_FILE: detailsFile,
      KB_DEVKIT_CHECK_NAME: 'ci-clean-machine-lanes',
      KB_DEVKIT_WORKSPACE_ROOT: fixture,
    },
  });

  assert.equal(result.exitCode, 1, result.stderr || result.stdout);
  const { issues } = result.result;
  assert.equal(issues.length, 2);
  assert.ok(issues[0].message.includes('Journey unit tests failed.'));
  assert.ok(issues[0].message.includes('journey suite failed before cleanup'));
  assert.match(issues[1].message, /Could not remove isolated HOME/);
  const [isolatedHome, moduleCache, buildCache] = readFileSync(detailsFile, 'utf8').trim().split('\n');
  assert.ok(isolatedHome.startsWith(fixture));
  assert.equal(moduleCache, path.join(caches, 'mod'));
  assert.equal(buildCache, path.join(caches, 'build'));
  assert.ok(!issues[0].message.includes(path.join(isolatedHome, 'go', 'pkg', 'mod')));
});

test('checkWorkflowHygiene flags run_id caches, dual release triggers, and PR macos-latest jobs', (t) => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'wf-hygiene-'));
  const workflowsDir = path.join(fixture, '.github/workflows');
  mkdirSync(workflowsDir, { recursive: true });
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  writeFileSync(path.join(workflowsDir, 'release-train.yml'), [
    'name: Release Train',
    'on: workflow_dispatch',
    'jobs:',
    '  publish-callee:',
    '    uses: ./.github/workflows/publish-callee.yml',
    '  clean-callee:',
    '    uses: ./.github/workflows/clean-callee.yml',
    '',
  ].join('\n'));

  writeFileSync(path.join(workflowsDir, 'publish-callee.yml'), [
    'name: Publish Callee',
    'on:',
    '  release:',
    '    types: [published]',
    '  workflow_call:',
    'jobs:',
    '  build:',
    '    runs-on: macos-latest',
    '    steps:',
    '      - run: echo ok',
    '',
  ].join('\n'));

  writeFileSync(path.join(workflowsDir, 'clean-callee.yml'), [
    'name: Clean Callee',
    'on:',
    '  workflow_call:',
    '  workflow_dispatch:',
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/cache/restore@v4',
    '        with:',
    '          key: static-${{ github.run_id }}',
    '      - uses: ./.github/actions/devkit-cas',
    '        with:',
    '          mode: read-only',
    '          namespace: pr-${{ github.run_id }}',
    '',
  ].join('\n'));

  writeFileSync(path.join(workflowsDir, 'pr-bad.yml'), [
    'name: PR Bad',
    'on:',
    '  pull_request:',
    'jobs:',
    '  cache-bad:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/cache@v4',
    '        with:',
    '          key: build-${{ github.run_id }}',
    '      - uses: ./.github/actions/devkit-cas',
    '        with:',
    '          mode: read-write',
    '          namespace: pr-affected-${{ github.run_id }}',
    '      - uses: ./.github/actions/devkit-cas',
    '        with:',
    '          namespace: default-rw-${{ github.run_id }}',
    '  mac-bad:',
    '    runs-on: macos-latest',
    '    steps:',
    '      - run: echo expensive',
    '',
  ].join('\n'));

  const findings = checkWorkflowHygiene(workflowsDir);
  const byRule = (rule) => findings.filter((f) => f.rule === rule);

  assert.equal(byRule('no-dual-release-trigger').length, 1);
  assert.match(byRule('no-dual-release-trigger')[0].message, /publish-callee\.yml/);

  assert.equal(byRule('no-pr-dryrun-macos').length, 1);
  assert.match(byRule('no-pr-dryrun-macos')[0].message, /pr-bad\.yml#mac-bad/);

  assert.equal(byRule('no-run-id-rw-cache').length, 3);
  assert.ok(byRule('no-run-id-rw-cache').every((f) => f.file.endsWith('pr-bad.yml')));
});

test('checkWorkflowHygiene flags workflow_call event_name, macos without timeout, script without checkout, and cache/save run_id', (t) => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'wf-hygiene-ext-'));
  const workflowsDir = path.join(fixture, '.github/workflows');
  mkdirSync(workflowsDir, { recursive: true });
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  writeFileSync(path.join(workflowsDir, 'bad-semantics.yml'), [
    'name: Bad Semantics',
    'on: workflow_dispatch',
    'jobs:',
    '  no-checkout:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: node scripts/ci/sweep-verify-refs.mjs --repo a/b',
    '  mac-no-timeout:',
    '    runs-on: macos-15',
    '    steps:',
    '      - uses: actions/cache/save@v4',
    '        with:',
    '          key: k-${{ github.run_id }}',
    '      - run: echo "${{ github.event_name == \'workflow_call\' }}"',
    '',
  ].join('\n'));

  const findings = checkWorkflowHygiene(workflowsDir);
  const byRule = (rule) => findings.filter((f) => f.rule === rule);
  assert.equal(byRule('no-repo-script-without-checkout').length, 1);
  assert.equal(byRule('no-macos-without-timeout').length, 1);
  assert.equal(byRule('no-run-id-rw-cache').length, 1);
  assert.equal(byRule('no-event-name-workflow-call').length, 1);
});
