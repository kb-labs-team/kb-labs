import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runExternalCheck } from './lib/run-external-check.mjs';
import { findMissingTestsForNewFiles } from './new-tests.mjs';

const script = fileURLToPath(new URL('./new-tests.mjs', import.meta.url));

test('new-tests emits the devkit external-check contract', () => {
  const env = { KB_DEVKIT_BASE_REF: 'HEAD' };
  const result = runExternalCheck(script, [], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env,
  });

  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(result.result, { issues: [] });
});

test('new-tests accepts the complete base...head diff ref from Devkit CI', () => {
  const result = runExternalCheck(script, [], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { KB_DEVKIT_BASE_REF: 'HEAD...HEAD' },
  });

  assert.equal(result.exitCode, 0, result.stderr);
  assert.ok(Array.isArray(result.result?.issues));
});

test('flags missing TS/TSX/Go tests as error and resolves nested package tests/** roots', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'new-tests-check-'));
  try {
    // Nested TS package with tests/contracts/renewal.test.ts covering renewal.schema.ts
    const pkg = path.join(root, 'plugins/ops');
    mkdirSync(path.join(pkg, 'src/contracts'), { recursive: true });
    mkdirSync(path.join(pkg, 'src/core'), { recursive: true });
    mkdirSync(path.join(pkg, 'tests/contracts'), { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), '{"name":"@kb-labs/ops"}');
    writeFileSync(path.join(pkg, 'src/contracts/renewal.schema.ts'), 'export const x = 1;');
    writeFileSync(path.join(pkg, 'src/core/untested.ts'), 'export const y = 2;');
    writeFileSync(path.join(pkg, 'tests/contracts/renewal.test.ts'), 'export {};');

    // Go package with test vs without test
    const goCovered = path.join(root, 'tools/foo/covered');
    const goBare = path.join(root, 'tools/foo/bare');
    mkdirSync(goCovered, { recursive: true });
    mkdirSync(goBare, { recursive: true });
    writeFileSync(path.join(goCovered, 'worker.go'), 'package covered');
    writeFileSync(path.join(goCovered, 'worker_test.go'), 'package covered');
    writeFileSync(path.join(goBare, 'parser.go'), 'package bare');

    // Next.js App Router special file should be skipped
    const nextPage = path.join(root, 'sites/web/apps/web/app/[locale]/demo');
    mkdirSync(nextPage, { recursive: true });
    writeFileSync(path.join(nextPage, 'page.tsx'), 'export default function Page() { return null; }');

    const issues = findMissingTestsForNewFiles(
      [
        'plugins/ops/src/contracts/renewal.schema.ts',
        'plugins/ops/src/core/untested.ts',
        'tools/foo/covered/worker.go',
        'tools/foo/bare/parser.go',
        'sites/web/apps/web/app/[locale]/demo/page.tsx',
      ],
      root,
    );

    assert.equal(issues.length, 2);
    assert.deepEqual(
      issues.map((i) => [i.file, i.severity]),
      [
        ['plugins/ops/src/core/untested.ts', 'error'],
        ['tools/foo/bare/parser.go', 'error'],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
