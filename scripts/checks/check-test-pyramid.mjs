#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
/**
 * check-test-pyramid custom check
 *
 * Validates that plugin-entry packages have CLI handler tests for both
 * legacy (src/commands/) and V3 (src/cli/commands/) layouts.
 * Searches both src/__tests__/cli/ and tests/.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, basename, extname } from 'node:path';

const cwd = process.cwd();

function collectTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  const items = [];
  const legacyCommandsDir = join(cwd, 'src/commands');
  const v3CommandsDir = join(cwd, 'src/cli/commands');
  const testCliDir = join(cwd, 'src/__tests__/cli');
  const testsRootDir = join(cwd, 'tests');

  const legacyFiles = existsSync(legacyCommandsDir)
    ? readdirSync(legacyCommandsDir)
        .filter((f) => f.endsWith('.ts') && !f.startsWith('_') && !f.startsWith('index') && !f.endsWith('.test.ts') && !f.endsWith('.spec.ts'))
        .map((f) => ({ file: f, layout: 'legacy' }))
    : [];

  const v3Files = existsSync(v3CommandsDir)
    ? collectTsFiles(v3CommandsDir)
        .map((full) => basename(full))
        .filter((f) => !f.startsWith('_') && !f.startsWith('index') && !f.startsWith('helpers') && !f.endsWith('.test.ts') && !f.endsWith('.spec.ts'))
        .map((f) => ({ file: f, layout: 'v3' }))
    : [];

  const commandFiles = [...legacyFiles, ...v3Files];

  // Collect exact filenames in src/__tests__/cli/ and basenames in tests/
  const exactCliTests = existsSync(testCliDir)
    ? new Set(readdirSync(testCliDir).filter((f) => f.endsWith('.cli.test.ts')))
    : new Set();
  const discoveredTestBasenames = new Set();
  for (const full of [...collectTsFiles(testCliDir), ...collectTsFiles(testsRootDir)]) {
    const match = basename(full).match(/^(.+?)(?:\.cli|\.integration|\.e2e)?\.(?:test|spec)\.ts$/);
    if (match) discoveredTestBasenames.add(match[1]);
  }

  for (const { file: commandFile, layout } of commandFiles) {
    const name = basename(commandFile, extname(commandFile));
    const expectedTest = `${name}.cli.test.ts`;
    const targetPath = layout === 'legacy' ? `src/__tests__/cli/${expectedTest}` : `tests/cli/${expectedTest}`;

    const covered = exactCliTests.has(expectedTest) || discoveredTestBasenames.has(name);
    if (!covered) {
      items.push({
        target: targetPath,
        severity: 'warning',
        message: `Command "${commandFile}" has no handler test. Add ${targetPath}.`,
        fix: `touch ${targetPath}`,
      });
    }
  }

  const hasAnyTestsDir = existsSync(testCliDir) || existsSync(testsRootDir) || existsSync(join(cwd, 'src/__tests__'));
  if (commandFiles.length > 0 && !hasAnyTestsDir) {
    items.push({
      target: legacyFiles.length > 0 ? 'src/__tests__/cli/' : 'tests/cli/',
      severity: 'error',
      message: `No CLI handler tests directory. ${commandFiles.length} command(s) uncovered.`,
      fix: legacyFiles.length > 0 ? 'mkdir -p src/__tests__/cli' : 'mkdir -p tests/cli',
    });
  }

  const check = process.env.KB_DEVKIT_CHECK_NAME;
  const issues = items.map(({ target, severity, message, fix }) => ({
    check,
    severity,
    message,
    file: target,
    ...(fix ? { fix } : {}),
  }));
  writeCheckResult(issues);
}

main().catch((err) => {
  process.stderr.write(`check-test-pyramid error: ${err.message}\n`);
  process.exit(1);
});
