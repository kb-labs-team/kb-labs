#!/usr/bin/env node
import { writeCheckResult } from '../checks/lib/check-result.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

function collectReleaseTrainCallees(workflowsDir) {
  const trainPath = path.join(workflowsDir, 'release-train.yml');
  const callees = new Set();
  if (!existsSync(trainPath)) return callees;
  const doc = load(readFileSync(trainPath, 'utf8'));
  for (const job of Object.values(doc?.jobs ?? {})) {
    const uses = typeof job?.uses === 'string' ? job.uses : '';
    const match = /^\.\/\.github\/workflows\/([^/]+\.ya?ml)$/.exec(uses);
    if (match) callees.add(match[1]);
  }
  return callees;
}

function hasPullRequestTrigger(onSection) {
  if (!onSection) return false;
  if (typeof onSection === 'string') return onSection === 'pull_request' || onSection === 'pull_request_target';
  if (Array.isArray(onSection)) return onSection.includes('pull_request') || onSection.includes('pull_request_target');
  return Object.hasOwn(onSection, 'pull_request') || Object.hasOwn(onSection, 'pull_request_target');
}

function usesMacosLatest(runsOn) {
  if (typeof runsOn === 'string') return runsOn === 'macos-latest';
  if (Array.isArray(runsOn)) return runsOn.some((label) => label === 'macos-latest');
  return false;
}

/**
 * Preventive static hygiene checks across GitHub Actions workflows:
 * - `no-run-id-rw-cache`: forbids `github.run_id` inside `actions/cache` `key:` or
 *   `devkit-cas` `namespace:` when `mode` is `read-write` (including default).
 * - `no-dual-release-trigger`: forbids `on.release.types: [published]` on workflows
 *   already invoked via `workflow_call` from `release-train.yml`.
 * - `no-pr-dryrun-macos`: forbids `macos-latest` on `pull_request`-triggered workflows.
 */
export function checkWorkflowHygiene(workflowsDir) {
  if (!existsSync(workflowsDir)) return [];
  const findings = [];
  const releaseTrainCallees = collectReleaseTrainCallees(workflowsDir);
  const files = readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();

  for (const file of files) {
    const fullPath = path.join(workflowsDir, file);
    const doc = load(readFileSync(fullPath, 'utf8'));
    if (!doc || typeof doc !== 'object') continue;

    const onSection = doc.on;
    const isPrTriggered = hasPullRequestTrigger(onSection);

    if (releaseTrainCallees.has(file)) {
      const releaseTypes = onSection && typeof onSection === 'object' && !Array.isArray(onSection)
        ? onSection.release?.types
        : undefined;
      if (Array.isArray(releaseTypes) && releaseTypes.includes('published')) {
        findings.push({
          rule: 'no-dual-release-trigger',
          file: fullPath,
          message: `${file} declares on.release.types: [published] while already invoked by release-train.yml via workflow_call.`,
        });
      }
    }

    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (!job || typeof job !== 'object') continue;

      if (isPrTriggered && usesMacosLatest(job['runs-on'])) {
        findings.push({
          rule: 'no-pr-dryrun-macos',
          file: fullPath,
          message: `${file}#${jobId} runs on macos-latest in a pull_request-triggered workflow.`,
        });
      }

      for (const step of job.steps ?? []) {
        if (!step || typeof step !== 'object') continue;
        const uses = typeof step.uses === 'string' ? step.uses : '';
        const stepLabel = step.name || step.id || uses || 'step';

        if (/^actions\/cache(@|$)/.test(uses)) {
          const key = typeof step.with?.key === 'string' ? step.with.key : '';
          if (key.includes('github.run_id')) {
            findings.push({
              rule: 'no-run-id-rw-cache',
              file: fullPath,
              message: `${file}#${jobId} (${stepLabel}) uses github.run_id in actions/cache key.`,
            });
          }
        }

        if (uses.includes('devkit-cas')) {
          const mode = step.with?.mode ?? 'read-write';
          const isReadWrite = typeof mode === 'string' && mode.includes('read-write');
          const namespace = typeof step.with?.namespace === 'string' ? step.with.namespace : '';
          if (isReadWrite && namespace.includes('github.run_id')) {
            findings.push({
              rule: 'no-run-id-rw-cache',
              file: fullPath,
              message: `${file}#${jobId} (${stepLabel}) uses github.run_id in devkit-cas read-write namespace.`,
            });
          }
        }
      }
    }
  }

  return findings;
}

function runMain() {
  const checks = [
    ['Go suite and workflow contract tests', [process.execPath, '--test', 'scripts/ci/go-module-suite.test.mjs']],
    ['Journey unit tests', ['bash', '-c', 'cd tools/kb-journey && go test ./...']],
  ];
  const checkName = process.env.KB_DEVKIT_CHECK_NAME;
  const workspaceRoot = process.env.KB_DEVKIT_WORKSPACE_ROOT ?? process.cwd();
  const issues = [];

  function resolveGoCaches() {
    const result = spawnSync('go', ['env', 'GOMODCACHE', 'GOCACHE'], { encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      throw new Error('Could not resolve Go caches for the isolated HOME check: ' + (result.error?.message || result.stderr.trim()));
    }
    const [moduleCache, buildCache] = result.stdout.trim().split(/\r?\n/);
    if (!moduleCache || !buildCache) throw new Error('Go returned empty module or build cache paths.');
    return { GOMODCACHE: moduleCache, GOCACHE: buildCache };
  }
  const rerun = `Rerun with: kb-devkit check --only ${checkName}`;
  const journeyHome = mkdtempSync(path.join(os.tmpdir(), 'kb-ci-clean-machine-home-'));
  try {
    for (const finding of checkWorkflowHygiene(path.join(workspaceRoot, '.github/workflows'))) {
      issues.push({
        check: checkName,
        severity: 'error',
        message: `[${finding.rule}] ${finding.message}`,
        fix: rerun,
        file: finding.file,
      });
    }
    for (const [name, [command, ...args]] of checks) {
      const env = name === 'Journey unit tests'
        ? { ...process.env, ...resolveGoCaches(), HOME: journeyHome }
        : process.env;
      if (name === 'Journey unit tests') {
        for (const key of ['KB_PLATFORM_ROOT', 'KB_HOME', 'KB_NET_OFFSET', 'GOFLAGS']) delete env[key];
      }
      const result = spawnSync(command, args, { encoding: 'utf8', env });
      if (result.error || result.status !== 0) {
        const detail = [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n').trim();
        issues.push({
          check: checkName,
          severity: 'error',
          message: `${name} failed.\n${detail}`,
          fix: rerun,
          file: workspaceRoot,
        });
      }
    }
  } finally {
    try {
      rmSync(journeyHome, { recursive: true, force: true });
    } catch (error) {
      issues.push({
        check: checkName,
        severity: 'error',
        message: 'Could not remove isolated HOME: ' + error.message,
        fix: rerun,
        file: workspaceRoot,
      });
    }
  }
  writeCheckResult(issues);
  process.exitCode = issues.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) {
  runMain();
}
