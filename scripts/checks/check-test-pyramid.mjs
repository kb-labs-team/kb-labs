#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_RESULT_FILE_ENV, writeCheckResult } from './lib/check-result.mjs';

const BASELINE_REL_PATH = 'scripts/checks/test-pyramid-baseline.json';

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

function isCommandFile(name) {
  if (!name.endsWith('.ts')) return false;
  if (
    name.startsWith('_') ||
    name.startsWith('index.') ||
    name.startsWith('helpers.') ||
    name.startsWith('flags.') ||
    name.startsWith('types.') ||
    name.startsWith('constants.')
  ) {
    return false;
  }
  if (
    name.endsWith('.types.ts') ||
    name.endsWith('.schema.ts') ||
    name.endsWith('.test.ts') ||
    name.endsWith('.spec.ts') ||
    name.endsWith('.d.ts')
  ) {
    return false;
  }
  return true;
}

export function findUncoveredCommands(packageRoot) {
  const legacyCommandsDir = join(packageRoot, 'src/commands');
  const v3CommandsDir = join(packageRoot, 'src/cli/commands');
  const testCliDir = join(packageRoot, 'src/__tests__/cli');
  const testsRootDir = join(packageRoot, 'tests');

  const legacyFiles = existsSync(legacyCommandsDir)
    ? readdirSync(legacyCommandsDir)
        .filter((f) => isCommandFile(f))
        .sort()
        .map((f) => ({ relCmd: f, layout: 'legacy', fullDir: legacyCommandsDir }))
    : [];

  const v3Files = existsSync(v3CommandsDir)
    ? collectTsFiles(v3CommandsDir)
        .map((full) => ({
          relCmd: relative(v3CommandsDir, full).replace(/\\/g, '/'),
          base: basename(full),
        }))
        .filter(({ base }) => isCommandFile(base))
        .sort((a, b) => a.relCmd.localeCompare(b.relCmd))
        .map(({ relCmd }) => ({ relCmd, layout: 'v3', fullDir: v3CommandsDir }))
    : [];

  const commandFiles = [...legacyFiles, ...v3Files];

  const discoveredTestBasenames = new Set();
  for (const dir of [
    join(packageRoot, 'src/__tests__'),
    testsRootDir,
    join(packageRoot, 'test'),
    legacyCommandsDir,
    v3CommandsDir,
  ]) {
    for (const full of collectTsFiles(dir)) {
      const match = basename(full).match(/^(.+?)(?:\.cli|\.integration|\.e2e)?\.(?:test|spec)\.ts$/);
      if (match) discoveredTestBasenames.add(match[1]);
    }
  }

  const uncovered = [];
  for (const entry of commandFiles) {
    const relNoExt = entry.relCmd.slice(0, -3);
    const baseName = basename(relNoExt);
    const expectedTest = `${relNoExt}.cli.test.ts`;
    const targetRel = entry.layout === 'legacy' ? `src/__tests__/cli/${expectedTest}` : `tests/cli/${expectedTest}`;

    const covered =
      existsSync(join(testsRootDir, 'cli', `${relNoExt}.cli.test.ts`)) ||
      existsSync(join(testCliDir, `${relNoExt}.cli.test.ts`)) ||
      existsSync(join(entry.fullDir, `${relNoExt}.test.ts`)) ||
      existsSync(join(entry.fullDir, `${relNoExt}.spec.ts`)) ||
      discoveredTestBasenames.has(baseName);

    if (!covered) {
      uncovered.push({ ...entry, targetRel });
    }
  }

  return { commandFiles, uncovered, hasLegacy: legacyFiles.length > 0 };
}

function readStdinJson() {
  if (process.stdin.isTTY) return null;
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function loadBaseline(workspaceRoot) {
  const baselinePath = join(workspaceRoot, BASELINE_REL_PATH);
  if (!existsSync(baselinePath)) return {};
  return JSON.parse(readFileSync(baselinePath, 'utf8')).entries ?? {};
}

function checkPackage({ workspaceRoot, packageRoot, packageRelPath, prefixFiles, useBaseline }) {
  const { commandFiles, uncovered, hasLegacy } = findUncoveredCommands(packageRoot);
  const baselineEntries = useBaseline ? loadBaseline(workspaceRoot) : {};
  const baselinedSet = packageRelPath && Array.isArray(baselineEntries[packageRelPath])
    ? new Set(baselineEntries[packageRelPath])
    : null;
  const uncoveredSet = new Set(uncovered.map((u) => u.relCmd));
  const check = process.env.KB_DEVKIT_CHECK_NAME || 'test-pyramid';
  const issues = [];

  for (const { relCmd, targetRel } of uncovered) {
    if (baselinedSet?.has(relCmd)) continue;
    const file = prefixFiles && packageRelPath ? `${packageRelPath}/${targetRel}` : targetRel;
    issues.push({
      check,
      severity: 'error',
      message: `Command "${basename(relCmd)}" has no handler test. Add ${targetRel}.`,
      file,
      fix: `touch ${targetRel}`,
    });
  }

  if (baselinedSet) {
    for (const staleCmd of baselinedSet) {
      if (!uncoveredSet.has(staleCmd)) {
        const file = prefixFiles && packageRelPath ? `${packageRelPath}/` : BASELINE_REL_PATH;
        issues.push({
          check,
          severity: 'warning',
          message: `Baselined command "${staleCmd}" in ${packageRelPath} is now covered or removed; shrink ${BASELINE_REL_PATH}.`,
          file,
          fix: 'node scripts/checks/check-test-pyramid.mjs --write-baseline',
        });
      }
    }
  }

  const hasAnyTestsDir =
    existsSync(join(packageRoot, 'src/__tests__/cli')) ||
    existsSync(join(packageRoot, 'tests')) ||
    existsSync(join(packageRoot, 'src/__tests__'));

  const hasNewUncovered = uncovered.some((u) => !baselinedSet?.has(u.relCmd));
  if (commandFiles.length > 0 && hasNewUncovered && !hasAnyTestsDir) {
    const dirRel = hasLegacy ? 'src/__tests__/cli/' : 'tests/cli/';
    issues.push({
      check,
      severity: 'error',
      message: `No CLI handler tests directory. ${commandFiles.length} command(s) uncovered.`,
      file: prefixFiles && packageRelPath ? `${packageRelPath}/${dirRel}` : dirRel,
      fix: hasLegacy ? 'mkdir -p src/__tests__/cli' : 'mkdir -p tests/cli',
    });
  }

  return issues;
}

function writeWorkspaceBaseline(workspaceRoot) {
  const pluginsDir = join(workspaceRoot, 'plugins');
  const entries = {};
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name === 'fixtures') continue;
      const relPath = `plugins/${entry.name}`;
      const { uncovered } = findUncoveredCommands(join(pluginsDir, entry.name));
      if (uncovered.length > 0) {
        entries[relPath] = [...new Set(uncovered.map((u) => u.relCmd))].sort();
      }
    }
  }
  const payload = {
    schema: 'kb.test-pyramid-baseline/1',
    note: 'Shrink-only baseline of pre-existing uncovered plugin CLI command files. Never add new entries; remove entries as handler tests are added.',
    entries,
  };
  writeFileSync(join(workspaceRoot, BASELINE_REL_PATH), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(`Wrote ${BASELINE_REL_PATH} (${Object.keys(entries).length} plugins).\n`);
}

function main() {
  if (process.argv.includes('--write-baseline')) {
    writeWorkspaceBaseline(process.cwd());
    return;
  }

  const input = readStdinJson();
  const hasExplicitDir = Boolean(input?.package?.Dir || input?.package?.dir);
  const workspaceRoot = input?.workspaceRoot ? resolve(input.workspaceRoot) : process.cwd();
  const packageRoot = hasExplicitDir
    ? resolve(input.package.Dir ?? input.package.dir)
    : process.cwd();
  const packageRelPath =
    input?.package?.RelPath ??
    input?.package?.relPath ??
    (relative(workspaceRoot, packageRoot).replace(/\\/g, '/') || null);

  const issues = checkPackage({
    workspaceRoot,
    packageRoot,
    packageRelPath,
    prefixFiles: hasExplicitDir,
    useBaseline: !process.argv.includes('--no-baseline'),
  });

  writeCheckResult(issues);
  if (!process.env[CHECK_RESULT_FILE_ENV] && issues.some((i) => i.severity === 'error')) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
