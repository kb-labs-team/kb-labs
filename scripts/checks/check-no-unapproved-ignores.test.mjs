import assert from 'node:assert/strict';
import test from 'node:test';

import { readAddedDiff, scanDiffForUnapprovedIgnores } from './check-no-unapproved-ignores.mjs';

test('flags bare suppressions in TS, JS, and Go additions', () => {
  const diff = [
    'diff --git a/src/example.ts b/src/example.ts',
    '+++ b/src/example.ts',
    '@@ -10,0 +11,4 @@',
    '+// @ts-expect-error temporary hack',
    '+// eslint-disable-next-line no-console',
    '+const label = "Привет"; // i18n-ignore',
    '+// @ts-ignore',
    'diff --git a/tools/sample/main.go b/tools/sample/main.go',
    '+++ b/tools/sample/main.go',
    '@@ -2,0 +3,1 @@',
    '+_ = f.Close() //nolint:errcheck',
  ].join('\n');

  const issues = scanDiffForUnapprovedIgnores(diff);
  assert.equal(issues.length, 5);
  assert.deepEqual(
    issues.map((i) => [i.file, i.line, i.severity]),
    [
      ['src/example.ts', 11, 'error'],
      ['src/example.ts', 12, 'error'],
      ['src/example.ts', 13, 'error'],
      ['src/example.ts', 14, 'error'],
      ['tools/sample/main.go', 3, 'error'],
    ],
  );
  assert.match(issues[0].message, /@ts-expect-error/);
  assert.match(issues[4].message, /\/\/nolint/);
});

test('allows suppressions citing inline ADR-#### with a reason', () => {
  const diff = [
    'diff --git a/src/logger.ts b/src/logger.ts',
    '+++ b/src/logger.ts',
    '@@ -1,0 +2,2 @@',
    '+// eslint-disable-next-line no-console -- ADR-0049: CLI wire output writer',
    '+// @ts-expect-error (ADR-0051: runtime intentionally tests invalid payload)',
  ].join('\n');

  assert.deepEqual(scanDiffForUnapprovedIgnores(diff), []);
});

test('ignores removed lines, context lines, markdown, deleted files, and self files', () => {
  const diff = [
    'diff --git a/src/clean.ts b/src/clean.ts',
    '+++ b/src/clean.ts',
    '@@ -1,2 +1,1 @@',
    '-// @ts-ignore',
    ' // eslint-disable-next-line no-console',
    'diff --git a/docs/guide.md b/docs/guide.md',
    '+++ b/docs/guide.md',
    '@@ -1,0 +2,1 @@',
    '+Never add eslint-disable or @ts-ignore in code.',
    'diff --git a/src/deleted.ts b/src/deleted.ts',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-// @ts-ignore',
    'diff --git a/scripts/checks/check-no-unapproved-ignores.mjs b/scripts/checks/check-no-unapproved-ignores.mjs',
    '+++ b/scripts/checks/check-no-unapproved-ignores.mjs',
    '@@ -1,0 +2,1 @@',
    '+const token = "eslint-disable";',
  ].join('\n');

  assert.deepEqual(scanDiffForUnapprovedIgnores(diff), []);
});

test('scans multi-megabyte diffs accurately without dropping violations', () => {
  const cleanLine = '+' + 'const value = 1234567890; // clean padding line for buffer test'.repeat(1) + '\n';
  const lineCount = Math.ceil((2.2 * 1024 * 1024) / cleanLine.length);
  const padding = cleanLine.repeat(lineCount);
  const diff = [
    'diff --git a/src/large.ts b/src/large.ts',
    '+++ b/src/large.ts',
    `@@ -1,0 +1,${lineCount + 1} @@`,
    padding + '+// @ts-ignore',
  ].join('\n');

  const issues = scanDiffForUnapprovedIgnores(diff);
  assert.equal(issues.length, 1);
  assert.deepEqual([issues[0].file, issues[0].line, issues[0].severity], ['src/large.ts', lineCount + 1, 'error']);
  assert.match(issues[0].message, /@ts-ignore/);
});

test('readAddedDiff uses --diff-filter=AM, 64 MiB maxBuffer, and fails closed on overflow', () => {
  let capturedArgs = null;
  let capturedOpts = null;
  const ok = readAddedDiff('/repo', 'origin/master...HEAD', (_cmd, args, opts) => {
    capturedArgs = args;
    capturedOpts = opts;
    return 'diff-output';
  });
  assert.deepEqual(ok, { diffText: 'diff-output', overflow: false });
  assert.deepEqual(capturedArgs, ['diff', '-U0', '--no-color', '--diff-filter=AM', 'origin/master...HEAD']);
  assert.equal(capturedOpts.maxBuffer, 64 * 1024 * 1024);

  for (const code of ['ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER']) {
    const res = readAddedDiff('/repo', 'origin/master...HEAD', () => {
      const err = new Error('overflow');
      err.code = code;
      throw err;
    });
    assert.deepEqual(res, { diffText: '', overflow: true });
  }

  const missing = readAddedDiff('/repo', 'bad-ref', () => {
    const err = new Error('bad revision');
    err.code = 128;
    throw err;
  });
  assert.deepEqual(missing, { diffText: '', overflow: false });
});
