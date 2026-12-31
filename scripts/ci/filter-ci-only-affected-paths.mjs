#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ciOnlyPaths = new Set([
  '.github/actions/devkit-cas/action.yml',
  '.github/actions/setup-gitleaks/action.yml',
  '.github/workflows/ci-pr.yml',
  '.github/workflows/ci-metrics-report.yml',
  '.github/workflows/docs-bot.yml',
  '.github/workflows/e2e-platform.yml',
  '.github/workflows/e2e-platform-flaky-history.yml',
  '.github/workflows/preview.yml',
  '.github/workflows/preview-teardown.yml',
  '.github/workflows/sweep-verify-refs.yml',
  '.devkit/affected.sh',
  'scripts/ci/affected-pr-gate.mjs',
  'scripts/ci/affected-pr-gate.test.mjs',
  'scripts/ci/affected-check-zones.mjs',
  'scripts/ci/affected-check-zones.test.mjs',
  'scripts/ci/affected-test-shards.mjs',
  'scripts/ci/affected-test-shards.test.mjs',
  'scripts/ci/ci-clean-machine-lanes-check.mjs',
  'scripts/ci/ci-clean-machine-lanes-check.test.mjs',
  'scripts/ci/ci-evidence-summary.mjs',
  'scripts/ci/ci-evidence-summary.test.mjs',
  'scripts/ci/ci-job-metrics.mjs',
  'scripts/ci/ci-job-metrics.test.mjs',
  'scripts/ci/ci-pr-lanes.test.mjs',
  'scripts/ci/ci-slo.json',
  'scripts/ci/devkit-cas-build-only.mjs',
  'scripts/ci/draft-pr-route.mjs',
  'scripts/ci/draft-pr-route.test.mjs',
  'scripts/ci/filter-ci-only-affected-paths.mjs',
  'scripts/ci/filter-ci-only-affected-paths.test.mjs',
  'scripts/ci/go-module-suite.mjs',
  'scripts/ci/go-module-suite.test.mjs',
  'scripts/ci/import-warm-build.mjs',
  'scripts/ci/launcher-contract-selector.cjs',
  'scripts/ci/launcher-contract-selector.test.mjs',
  'scripts/ci/prune-gh-caches.mjs',
  'scripts/ci/prune-gh-caches.test.mjs',
  'scripts/ci/qa-case-validation.mjs',
  'scripts/ci/remote-verify-workflow.test.mjs',
  'scripts/ci/resolve-e2e-zones.mjs',
  'scripts/ci/resolve-e2e-zones.test.mjs',
  'scripts/ci/run-affected-advisory.mjs',
  'scripts/ci/sweep-verify-refs.mjs',
  'scripts/ci/sweep-verify-refs.test.mjs',
  'scripts/ci/warm-build-artifact.mjs',
  'scripts/ci/warm-build-lookup.cjs',
  'docs/ci-cd.md',
  'docs/DEVELOPMENT-PROCESS.md',
  'docs/test-catalog.md',
]);

// Known release-tooling paths are routed to the mandatory
// `release-tooling-contracts` job (verifier tests + source-only S-375.1 parity)
// instead of triggering a full-workspace unowned-path fallback.
const releaseToolingPatterns = [
  /^tools\/release\/[^/]+$/,
  /^\.kb\/workflows\/scripts\/[^/]+$/,
  /^scripts\/release-[^/]+$/,
  /^scripts\/(?:canary-delivery|deliver-canary-ci|promote-canary-candidate|prepare-candidate-binaries)\.(?:mjs|sh)$/,
  /^tools\/kb-create\/config\/platform-release\.jsonc$/,
];

// Canonical shared agent guidance and synced wrappers are validated by
// `Quality / Shared agent guidance` (`kb-devkit sync --source agent-guidance --check`).
// `infra/devkit/assets/claude/**` stays build-relevant so DevKit packages rebuild.
const agentGuidancePatterns = [
  /^\.agents\/skills\/.+/,
  /^\.agents\/skill-sync\.json$/,
  /^\.claude\/skills\/.+/,
  /^(?:AGENTS|CLAUDE|GEMINI)\.md$/,
];

function normalizeRelativePath(file) {
  if (typeof file !== 'string' || file.length === 0) {
    throw new Error('affected path must be a non-empty repository-relative path');
  }
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error('affected path must be a non-empty repository-relative path');
  }
  return normalized;
}

export function isReleaseToolingPath(file) {
  const normalized = normalizeRelativePath(file);
  return releaseToolingPatterns.some((pattern) => pattern.test(normalized));
}

export function isAgentGuidancePath(file) {
  const normalized = normalizeRelativePath(file);
  return agentGuidancePatterns.some((pattern) => pattern.test(normalized));
}

export function isBuildRelevantPath(file) {
  const normalized = normalizeRelativePath(file);
  if (ciOnlyPaths.has(normalized)) return false;
  if (isReleaseToolingPath(normalized)) return false;
  if (isAgentGuidancePath(normalized)) return false;
  return true;
}

export function classifyAffectedPaths(files) {
  if (!Array.isArray(files)) throw new Error('affected paths must be an array');
  const buildRelevant = [];
  const releaseTooling = [];
  const agentGuidance = [];
  const ciOnly = [];
  for (const file of files) {
    const normalized = normalizeRelativePath(file);
    if (ciOnlyPaths.has(normalized)) ciOnly.push(normalized);
    else if (releaseToolingPatterns.some((pattern) => pattern.test(normalized))) releaseTooling.push(normalized);
    else if (agentGuidancePatterns.some((pattern) => pattern.test(normalized))) agentGuidance.push(normalized);
    else buildRelevant.push(normalized);
  }
  return {
    buildRelevant,
    releaseTooling,
    agentGuidance,
    ciOnly,
    releaseContractsRequired: releaseTooling.length > 0,
  };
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
