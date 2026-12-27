import assert from 'node:assert/strict';
import test from 'node:test';

import { findJunkFilenameIssues } from './check-no-junk-filenames.mjs';

test('flags newly added junk-drawer filenames across TS, JS, and Go', () => {
  const issues = findJunkFilenameIssues([
    'plugins/ops/src/core/utils.ts',
    'studio/app/src/components/helpers.tsx',
    'scripts/common.mjs',
    'tools/kb-create/internal/misc.go',
    'core/platform/src/shared.test.ts',
  ]);
  assert.equal(issues.length, 5);
  assert.deepEqual(
    issues.map((i) => [i.file, i.severity]),
    [
      ['plugins/ops/src/core/utils.ts', 'error'],
      ['studio/app/src/components/helpers.tsx', 'error'],
      ['scripts/common.mjs', 'error'],
      ['tools/kb-create/internal/misc.go', 'error'],
      ['core/platform/src/shared.test.ts', 'error'],
    ],
  );
});

test('allows domain-named modules, markdown docs, and non-code files', () => {
  const issues = findJunkFilenameIssues([
    'plugins/ops/src/core/path-containment.ts',
    'plugins/ops/src/core/renewal-schedule.test.ts',
    'docs/utils.md',
    'scripts/shared/config.json',
  ]);
  assert.deepEqual(issues, []);
});
