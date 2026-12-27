import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECK_RESULT_FILE_ENV } from './lib/check-result.mjs';

const script = fileURLToPath(new URL('./check-test-pyramid.mjs', import.meta.url));

test('test-pyramid check writes its structured result to the shared file channel', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'test-pyramid-output-'));
  const resultPath = path.join(root, 'result.json');
  try {
    const commands = path.join(root, 'src/commands');
    mkdirSync(commands, { recursive: true });
    for (let index = 0; index < 900; index += 1) {
      writeFileSync(path.join(commands, `command-${index}.ts`), 'export {};');
    }
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: { ...process.env, [CHECK_RESULT_FILE_ENV]: resultPath, KB_DEVKIT_CHECK_NAME: 'test-pyramid' },
      input: JSON.stringify({ package: { name: 'fixture', scripts: { 'test:cli': 'vitest run' } } }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(output.issues.length, 901);
    assert.deepEqual(output.issues[0], {
      check: 'test-pyramid',
      severity: 'error',
      message: 'Command "command-0.ts" has no handler test. Add src/__tests__/cli/command-0.cli.test.ts.',
      file: 'src/__tests__/cli/command-0.cli.test.ts',
      fix: 'touch src/__tests__/cli/command-0.cli.test.ts',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('test-pyramid recognizes V3 src/cli/commands covered under tests/ and flags uncovered ones', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'test-pyramid-v3-'));
  const resultPath = path.join(root, 'result.json');
  try {
    mkdirSync(path.join(root, 'src/cli/commands'), { recursive: true });
    mkdirSync(path.join(root, 'tests/cli'), { recursive: true });
    writeFileSync(path.join(root, 'src/cli/commands/status.ts'), 'export {};');
    writeFileSync(path.join(root, 'src/cli/commands/diagnose.ts'), 'export {};');
    writeFileSync(path.join(root, 'tests/cli/status.cli.test.ts'), 'export {};');

    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: { ...process.env, [CHECK_RESULT_FILE_ENV]: resultPath, KB_DEVKIT_CHECK_NAME: 'test-pyramid' },
      input: JSON.stringify({ package: { name: 'v3-fixture' } }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(output.issues.length, 1);
    assert.equal(output.issues[0].file, 'tests/cli/diagnose.cli.test.ts');
    assert.equal(output.issues[0].severity, 'error');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('test-pyramid reads package.Dir from kb-devkit stdin when cwd is workspace root and honors baseline', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'test-pyramid-stdin-'));
  const resultPath = path.join(root, 'result.json');
  try {
    const pkgDir = path.join(root, 'plugins/demo');
    mkdirSync(path.join(pkgDir, 'src/cli/commands'), { recursive: true });
    mkdirSync(path.join(pkgDir, 'tests/cli'), { recursive: true });
    mkdirSync(path.join(root, 'scripts/checks'), { recursive: true });
    writeFileSync(path.join(pkgDir, 'src/cli/commands/legacy.ts'), 'export {};');
    writeFileSync(path.join(pkgDir, 'src/cli/commands/added.ts'), 'export {};');
    writeFileSync(path.join(pkgDir, 'src/cli/commands/fixed.ts'), 'export {};');
    writeFileSync(path.join(pkgDir, 'tests/cli/fixed.cli.test.ts'), 'export {};');
    writeFileSync(
      path.join(root, 'scripts/checks/test-pyramid-baseline.json'),
      JSON.stringify({
        schema: 'kb.test-pyramid-baseline/1',
        entries: { 'plugins/demo': ['legacy.ts', 'fixed.ts'] },
      }),
    );

    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env: { ...process.env, [CHECK_RESULT_FILE_ENV]: resultPath, KB_DEVKIT_CHECK_NAME: 'test-pyramid' },
      input: JSON.stringify({
        workspaceRoot: root,
        package: { Name: '@kb-labs/demo', Dir: pkgDir, RelPath: 'plugins/demo' },
      }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(output.issues.length, 2);
    assert.deepEqual(
      output.issues.map((i) => [i.severity, i.file]),
      [
        ['error', 'plugins/demo/tests/cli/added.cli.test.ts'],
        ['warning', 'plugins/demo/'],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
