#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ciOnlyPaths = new Set([
  '.github/actions/devkit-cas/action.yml',
  '.github/workflows/ci-pr.yml',
  '.github/workflows/e2e-platform.yml',
  '.devkit/affected.sh',
  'scripts/ci/affected-pr-gate.mjs',
  'scripts/ci/affected-pr-gate.test.mjs',
  'scripts/ci/affected-check-zones.mjs',
  'scripts/ci/affected-check-zones.test.mjs',
  'scripts/ci/affected-test-shards.mjs',
  'scripts/ci/affected-test-shards.test.mjs',
  'scripts/ci/ci-pr-lanes.test.mjs',
  'scripts/ci/filter-ci-only-affected-paths.mjs',
  'scripts/ci/filter-ci-only-affected-paths.test.mjs',
  'scripts/ci/remote-verify-workflow.test.mjs',
  'docs/ci-cd.md',
  'docs/DEVELOPMENT-PROCESS.md',
]);

export function isBuildRelevantPath(file) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new Error('affected path must be a non-empty repository-relative path');
  }
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error('affected path must be a non-empty repository-relative path');
  }
  return !ciOnlyPaths.has(normalized);
}

export function filterBuildRelevantPaths(files) {
  if (!Array.isArray(files)) throw new Error('affected paths must be an array');
  return files.filter(isBuildRelevantPath);
}

function main() {
  const [mode, inputPath, outputPath] = process.argv.slice(2);
  if (mode === '--json') {
    if (!inputPath || !outputPath) throw new Error('Usage: filter-ci-only-affected-paths.mjs --json <input.json> <output.json>');
    const filtered = filterBuildRelevantPaths(JSON.parse(readFileSync(inputPath, 'utf8')));
    writeFileSync(outputPath, `${JSON.stringify(filtered)}\n`);
    process.stdout.write(`Kept ${filtered.length} build-relevant affected path(s).\n`);
    return;
  }
  if (mode) throw new Error('Use --json <input.json> <output.json>, or pipe newline-separated paths to stdin.');
  const files = readFileSync(0, 'utf8').split(/\r?\n/).filter(Boolean);
  const filtered = filterBuildRelevantPaths(files);
  process.stdout.write(filtered.join('\n'));
  if (filtered.length > 0) process.stdout.write('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
