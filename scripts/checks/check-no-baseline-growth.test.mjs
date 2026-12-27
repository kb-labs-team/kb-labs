import assert from 'node:assert/strict';
import test from 'node:test';

import { compareGuardedBaseline } from './check-no-baseline-growth.mjs';

test('boundary-exceptions rejects unapproved additions and accepts ADR-approved entries', () => {
  const before = { version: 1, exceptions: [] };
  const afterBad = {
    version: 1,
    exceptions: [{ rule: 'platform-spawn', package: 'services/x', target: 'kb' }],
  };
  const bad = compareGuardedBaseline('scripts/checks/boundary-exceptions.json', before, afterBad);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].severity, 'error');

  const afterApproved = {
    version: 1,
    exceptions: [
      {
        rule: 'platform-spawn',
        package: 'services/x',
        target: 'kb',
        approvedBy: 'ADR-0070: legacy transition until Wave 2',
      },
    ],
  };
  assert.deepEqual(compareGuardedBaseline('scripts/checks/boundary-exceptions.json', before, afterApproved), []);
});

test('e2e-mock-burnlist and studio-ui-kit-baseline allow shrinking and reject growth', () => {
  const before = {
    entries: {
      'a.spec.ts': { maxRouteMocks: 5, maxUiEvalFetch: 0 },
    },
  };
  const shrunk = { entries: { 'a.spec.ts': { maxRouteMocks: 3, maxUiEvalFetch: 0 } } };
  assert.deepEqual(compareGuardedBaseline('scripts/checks/e2e-mock-burnlist.json', before, shrunk), []);

  const grown = {
    entries: {
      'a.spec.ts': { maxRouteMocks: 6, maxUiEvalFetch: 0 },
      'b.spec.ts': { maxRouteMocks: 1, maxUiEvalFetch: 0 },
    },
  };
  const issues = compareGuardedBaseline('scripts/checks/e2e-mock-burnlist.json', before, grown);
  assert.equal(issues.length, 2);

  const uiBefore = { entries: { 'studio/app/src/A.tsx': { rawHtmlControls: 2 } } };
  const uiAfter = { entries: { 'studio/app/src/A.tsx': { rawHtmlControls: 3 } } };
  assert.equal(compareGuardedBaseline('scripts/checks/studio-ui-kit-baseline.json', uiBefore, uiAfter).length, 1);
});

test('test-pyramid-baseline rejects new plugin keys and new uncovered commands', () => {
  const before = { entries: { 'plugins/ops': ['a.ts', 'b.ts'] } };
  const shrunk = { entries: { 'plugins/ops': ['a.ts'] } };
  assert.deepEqual(compareGuardedBaseline('scripts/checks/test-pyramid-baseline.json', before, shrunk), []);

  const grown = { entries: { 'plugins/ops': ['a.ts', 'b.ts', 'c.ts'], 'plugins/mind': ['x.ts'] } };
  assert.equal(compareGuardedBaseline('scripts/checks/test-pyramid-baseline.json', before, grown).length, 2);
});

test('devkit-baseline rejects newly added findings and allows removals', () => {
  const before = { findings: [['pkg-a', 'lint', 'src/a.ts', 'err 1']] };
  const shrunk = { findings: [] };
  assert.deepEqual(compareGuardedBaseline('scripts/ci/devkit-baseline.json', before, shrunk), []);

  const grown = {
    findings: [
      ['pkg-a', 'lint', 'src/a.ts', 'err 1'],
      ['pkg-b', 'tsup', 'tsup.config.ts', 'dts: false'],
    ],
  };
  assert.equal(compareGuardedBaseline('scripts/ci/devkit-baseline.json', before, grown).length, 1);
});
