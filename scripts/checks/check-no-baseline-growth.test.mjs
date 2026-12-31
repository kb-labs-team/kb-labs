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

test('qa-release-false-baseline is unconditionally shrink-only and rejects ADR bypass', () => {
  const before = { entries: ['S-100', 'S-200'] };
  const shrunk = { entries: ['S-100'] };
  assert.deepEqual(compareGuardedBaseline('scripts/checks/qa-release-false-baseline.json', before, shrunk), []);

  const grown = { entries: ['S-100', 'S-200', 'S-999'] };
  const issues = compareGuardedBaseline('scripts/checks/qa-release-false-baseline.json', before, grown);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /S-999/);

  const substituted = { entries: ['S-200', 'S-999'] };
  const subIssues = compareGuardedBaseline('scripts/checks/qa-release-false-baseline.json', before, substituted);
  assert.equal(subIssues.length, 1);
  assert.match(subIssues[0].message, /S-999/);

  const approved = {
    entries: [
      'S-100',
      'S-200',
      { id: 'S-999', approvedBy: 'ADR-0071: temporary exception pending infra provisioning' },
    ],
  };
  const approvedIssues = compareGuardedBaseline('scripts/checks/qa-release-false-baseline.json', before, approved);
  assert.equal(approvedIssues.length, 1);
  assert.match(approvedIssues[0].message, /S-999/);
});

test('release-claim-baseline.json is unconditionally shrink-only and rejects substitution', () => {
  const before = { entries: ['S-364.3', 'S-364.4'] };
  const shrunk = { entries: ['S-364.3'] };
  const grown = { entries: ['S-364.3', 'S-364.4', 'S-364.99'] };
  const substituted = { entries: ['S-364.4', 'S-364.99'] };
  assert.deepEqual(compareGuardedBaseline('plugins/qa/src/core/cases/release-claim-baseline.json', before, shrunk), []);

  const issues = compareGuardedBaseline('plugins/qa/src/core/cases/release-claim-baseline.json', before, grown);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /S-364\.99/);

  const subIssues = compareGuardedBaseline('plugins/qa/src/core/cases/release-claim-baseline.json', before, substituted);
  assert.equal(subIssues.length, 1);
  assert.match(subIssues[0].message, /S-364\.99/);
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

// case: S-475.4
test('.kb/quality.json allows initial ceiling freeze and downward tightening, but rejects ceiling growth or new paths without ADR reason', () => {
  const before = {
    schema: 'kb.quality-policy/1',
    ratchets: {
      'budgets:prod-file-error': {
        granularity: 'scoped',
        initialTotal: 3,
        ceilingTotal: 3,
        lockedAt: '2026-12-29T18:00:00Z',
        entries: { 'src/a.ts': 2, 'src/b.ts': 1 },
      },
    },
  };

  const tightenedAndNewStandard = {
    schema: 'kb.quality-policy/1',
    ratchets: {
      'budgets:prod-file-error': {
        granularity: 'scoped',
        initialTotal: 3,
        ceilingTotal: 1,
        lockedAt: '2026-12-29T18:00:00Z',
        entries: { 'src/a.ts': 1 },
      },
      'knip:unused-exports': {
        granularity: 'scoped',
        initialTotal: 4,
        ceilingTotal: 4,
        lockedAt: '2026-12-29T18:10:00Z',
        entries: { 'src/legacy.ts': 4 },
      },
    },
  };
  assert.deepEqual(compareGuardedBaseline('.kb/quality.json', before, tightenedAndNewStandard), []);

  const grown = {
    schema: 'kb.quality-policy/1',
    ratchets: {
      'budgets:prod-file-error': {
        granularity: 'scoped',
        initialTotal: 3,
        ceilingTotal: 4,
        lockedAt: '2026-12-29T18:00:00Z',
        entries: { 'src/a.ts': 3, 'src/c.ts': 1 },
      },
    },
  };
  const issues = compareGuardedBaseline('.kb/quality.json', before, grown);
  assert.equal(issues.length, 3);

  const adrApproved = {
    schema: 'kb.quality-policy/1',
    ratchets: {
      'budgets:prod-file-error': {
        granularity: 'scoped',
        initialTotal: 3,
        ceilingTotal: 4,
        lockedAt: '2026-12-29T18:00:00Z',
        reason: 'ADR-0072: temporary split transition during runtime migration',
        entries: { 'src/a.ts': 3, 'src/c.ts': 1 },
      },
    },
  };
  assert.deepEqual(compareGuardedBaseline('.kb/quality.json', before, adrApproved), []);
});
