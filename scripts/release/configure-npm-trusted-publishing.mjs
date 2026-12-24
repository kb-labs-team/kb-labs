#!/usr/bin/env node
/**
 * Configure npm OIDC Trusted Publishing (GitHub Actions) for all publishable
 * `@kb-labs/*` workspace packages.
 *
 * Dry-run by default: prints the planned `npm trust github` commands without
 * executing them. Pass `--apply` to run each command via argv (never printing
 * credentials or tokens).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPO = 'kb-labs-team/kb-labs';
export const DEFAULT_WORKFLOW_FILE = 'release-deliver-candidate.yml';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.worktrees',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
  '__fixtures__',
  'fixtures',
  'templates',
  'testdata',
  'e2e',
]);

const SKIP_PATH_RE = /(^|\/)(test|tests|__tests__|examples?|benchmarks?|demo|sandbox)(\/|$)/;

/**
 * Discover all non-private `@kb-labs/*` workspace packages under `rootDir`.
 * @param {string} rootDir
 */
export function discoverPublishablePackages(rootDir = process.cwd()) {
  const packages = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      if (entry.name !== 'package.json') continue;
      const relDir = path.relative(rootDir, dir).split(path.sep).join('/') || '.';
      if (SKIP_PATH_RE.test(relDir)) continue;
      const fullPath = path.join(dir, entry.name);
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        continue;
      }
      if (!pkg.private && typeof pkg.name === 'string' && pkg.name.startsWith('@kb-labs/')) {
        packages.push({ name: pkg.name, directory: relDir, packageJsonPath: fullPath });
      }
    }
  }

  walk(rootDir);
  packages.sort((a, b) => a.name.localeCompare(b.name));
  return packages;
}

/**
 * Build the `npm trust github` argv for one package.
 */
export function buildTrustArgs(packageName, { repo = DEFAULT_REPO, file = DEFAULT_WORKFLOW_FILE } = {}) {
  return ['trust', 'github', packageName, '--repo', repo, '--file', file, '--allow-publish', '--yes'];
}

function parseArgs(argv) {
  let apply = false;
  let repo = DEFAULT_REPO;
  let file = DEFAULT_WORKFLOW_FILE;
  let rootDir = process.cwd();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[++i];
    } else if (arg === '--file' && argv[i + 1]) {
      file = argv[++i];
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { apply, repo, file, rootDir };
}

function main(argv) {
  const { apply, repo, file, rootDir } = parseArgs(argv);
  const packages = discoverPublishablePackages(rootDir);
  const configured = [];
  const failed = [];
  const planned = [];

  for (const pkg of packages) {
    const args = buildTrustArgs(pkg.name, { repo, file });
    if (!apply) {
      planned.push({ name: pkg.name, directory: pkg.directory, command: `npm ${args.join(' ')}` });
      continue;
    }
    const res = spawnSync('npm', args, {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0) {
      configured.push(pkg.name);
    } else {
      const detail = (res.stderr || res.stdout || `exit ${res.status ?? 'unknown'}`)
        .split('\n')[0]
        .slice(0, 200);
      failed.push({ name: pkg.name, status: res.status ?? -1, error: detail });
    }
  }

  const summary = {
    mode: apply ? 'apply' : 'dry-run',
    repo,
    workflowFile: file,
    total: packages.length,
    configured: configured.length,
    failed: failed.length,
    ...(apply ? { configuredPackages: configured, failures: failed } : { planned }),
  };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
