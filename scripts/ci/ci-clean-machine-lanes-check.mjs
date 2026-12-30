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

function usesMacosRunner(runsOn) {
  const isMac = (label) => typeof label === 'string' && /^macos-/i.test(label);
  if (typeof runsOn === 'string') return isMac(runsOn);
  if (Array.isArray(runsOn)) return runsOn.some(isMac);
  return false;
}

const DELETED_WORKFLOWS = [
  'deploy-platform.yml',
  'e2e-affected.yml',
  'installer-journey.yml',
  'pr-description-lint.yml',
  'reusable-launcher-e2e.yml',
  'reusable-nightly-workspace.yml',
  'devkit-cas-seed.yml',
];

/**
 * Preventive static hygiene checks across GitHub Actions workflows:
 * - `no-run-id-rw-cache`: forbids `github.run_id` inside `actions/cache` / `actions/cache/save`
 *   `key:` or `devkit-cas` `namespace:` when `mode` is `read-write` (including default).
 * - `no-dual-release-trigger`: forbids `on.release.types: [published]` on workflows
 *   already invoked via `workflow_call` from `release-train.yml`.
 * - `no-pr-dryrun-macos`: forbids `macos-*` on `pull_request`-triggered workflows.
 * - `no-event-name-workflow-call`: forbids `github.event_name == 'workflow_call'` (always false).
 * - `no-macos-without-timeout`: requires `timeout-minutes` on every `macos-*` job.
 * - `no-repo-script-without-checkout`: requires `actions/checkout` before running `node scripts/` or `./tools/`.
 * - `no-dangling-workflow-refs`: ensures `docs/ci-cd.md` and `.agents/skills/kb-labs-ci/` do not reference deleted workflows.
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
    const raw = readFileSync(fullPath, 'utf8');
    if (/github\.event_name\s*==\s*['"]workflow_call['"]/.test(raw)) {
      findings.push({
        rule: 'no-event-name-workflow-call',
        file: fullPath,
        message: `${file} checks github.event_name == 'workflow_call', which is always false inside reusable workflows.`,
      });
    }
    const doc = load(raw);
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

      if (isPrTriggered && usesMacosRunner(job['runs-on'])) {
        findings.push({
          rule: 'no-pr-dryrun-macos',
          file: fullPath,
          message: `${file}#${jobId} runs on macos runner in a pull_request-triggered workflow.`,
        });
      }

      if (usesMacosRunner(job['runs-on']) && typeof job['timeout-minutes'] !== 'number') {
        findings.push({
          rule: 'no-macos-without-timeout',
          file: fullPath,
          message: `${file}#${jobId} runs on a macos runner without timeout-minutes.`,
        });
      }

      let hasCheckout = false;
      for (const step of job.steps ?? []) {
        if (!step || typeof step !== 'object') continue;
        const uses = typeof step.uses === 'string' ? step.uses : '';
        const stepLabel = step.name || step.id || uses || 'step';
        if (/^actions\/checkout(@|$)/.test(uses)) hasCheckout = true;

        const runCmd = typeof step.run === 'string' ? step.run : '';
        if (!hasCheckout && /(?:^|[\s;&|])(?:node\s+scripts\/|\.\/tools\/)/.test(runCmd)) {
          findings.push({
            rule: 'no-repo-script-without-checkout',
            file: fullPath,
            message: `${file}#${jobId} (${stepLabel}) runs a repository script before actions/checkout.`,
          });
        }

        if (/^actions\/cache(?:\/save)?(@|$)/.test(uses)) {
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

  const workspaceRoot = path.resolve(workflowsDir, '../..');
  const docTargets = [
    path.join(workspaceRoot, 'docs/ci-cd.md'),
    path.join(workspaceRoot, '.agents/skills/kb-labs-ci/SKILL.md'),
    path.join(workspaceRoot, '.agents/skills/kb-labs-ci/references/failure-diagnostics.md'),
  ];
  for (const docFile of docTargets) {
    if (!existsSync(docFile)) continue;
    const text = readFileSync(docFile, 'utf8');
    for (const deleted of DELETED_WORKFLOWS) {
      const escaped = deleted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[\\s/(\`"'])${escaped}(?=$|[\\s)\`"':.,;])`);
      if (re.test(text)) {
        findings.push({
          rule: 'no-dangling-workflow-refs',
          file: docFile,
          message: `${path.relative(workspaceRoot, docFile)} references deleted workflow ${deleted}.`,
        });
      }
    }
  }

  return findings;
}

function runMain() {
  const hygieneOnly = process.argv.includes('--hygiene-only');
  const checks = hygieneOnly
    ? []
    : [
        ['Go suite and workflow contract tests', [process.execPath, '--test', 'scripts/ci/go-module-suite.test.mjs']],
        ['Journey unit tests', ['bash', '-c', 'cd tools/kb-journey && go test ./...']],
      ];
  const checkName = process.env.KB_DEVKIT_CHECK_NAME ?? 'ci-clean-machine-lanes';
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
