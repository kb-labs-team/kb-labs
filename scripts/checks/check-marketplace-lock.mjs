#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
/**
 * check-marketplace-lock — validates the workspace lock under the scope
 * assigned to its root by the runtime root resolver.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const { resolveMarketplaceLockPath, resolveMarketplaceLockScope, validateMarketplaceLockAtRoot } = await import('@kb-labs/core-discovery');
const { resolveRoots } = await import('../../core/workspace/dist/index.js');

const CHECK_NAME = 'check-marketplace-lock';
const DEVKIT_MODE = Boolean(process.env.KB_DEVKIT_MODE);
const WORKSPACE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LOCK_ROOT = process.env.KB_MARKETPLACE_LOCK_ROOT ?? WORKSPACE_ROOT;

export async function checkMarketplaceLock(root, roots) {
  const scope = await resolveMarketplaceLockScope(roots, root);
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  const relativePath = path.relative(root, lockPath).split(path.sep).join('/');
  if (!existsSync(lockPath)) {return [];}

  let lock;
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
  } catch (error) {
    return [issue(`${relativePath} is not valid JSON: ${error.message}`, relativePath)];
  }

  const validation = await validateMarketplaceLockAtRoot(lock, roots, root);
  if (!validation.valid) {
    const subject = validation.entry ? `"${validation.entry}"` : relativePath;
    const remediation = `Run "kb marketplace sync --scope ${validation.scope}" to regenerate ${relativePath}.`;
    return [issue(`${subject}: ${validation.reason}. ${remediation}`, relativePath)];
  }

  return [];
}

function issue(message, file = '.kb/marketplace.lock') {
  return { check: CHECK_NAME, severity: 'error', message, file };
}

function printHuman(issues) {
  if (issues.length === 0) {
    process.stdout.write(`${CHECK_NAME}: OK — marketplace.lock entries use schema v3\n`);
    return;
  }
  for (const item of issues) {process.stderr.write(`ERROR: ${item.message}\n`);}
  process.stderr.write(`\n${CHECK_NAME}: ${issues.length} error(s) found\n`);
}

async function main() {
  const roots = await resolveRoots({
    moduleUrl: new URL('../../cli/bin/dist/bin.js', import.meta.url).href,
    startDir: LOCK_ROOT,
    env: process.env,
    projectScope: 'platform',
  });

  if (DEVKIT_MODE) {
    writeCheckResult(await checkMarketplaceLock(LOCK_ROOT, roots));
  } else {
    const issues = await checkMarketplaceLock(LOCK_ROOT, roots);
    printHuman(issues);
    process.exit(issues.some((item) => item.severity === 'error') ? 1 : 0);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
