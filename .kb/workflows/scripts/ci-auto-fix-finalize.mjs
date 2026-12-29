#!/usr/bin/env node
// Step: Finalize skipped or failed ci-failure-auto-fix runs without shell metacharacters.
// Usage: node .kb/workflows/scripts/ci-auto-fix-finalize.mjs --outcome skipped|failed
import { pathToFileURL } from 'node:url';
import { redactAndBoundLogs } from './ci-auto-fix-lib.mjs';

export function finalizeCiAutoFix({ args = process.argv.slice(2), env = process.env } = {}) {
  const outcomeIdx = args.indexOf('--outcome');
  const outcome = outcomeIdx >= 0 ? args[outcomeIdx + 1] : '';
  if (outcome === 'skipped') {
    return {
      exitCode: 0,
      message: 'CI auto-fix skipped or no changes required.',
    };
  }
  if (outcome === 'failed') {
    const conclusion = redactAndBoundLogs(env.CONCLUSION || 'unknown', { maxBytes: 256, maxLines: 1 }).trim();
    const repairSha = redactAndBoundLogs(env.REPAIR_SHA || 'unknown', { maxBytes: 256, maxLines: 1 }).trim();
    return {
      exitCode: 1,
      message: `CI (PR) finished with ${conclusion} on repair commit ${repairSha}.`,
    };
  }
  return {
    exitCode: 2,
    message: 'Usage: ci-auto-fix-finalize.mjs --outcome skipped|failed',
  };
}

function main() {
  const result = finalizeCiAutoFix();
  if (result.exitCode === 0) {
    console.log(result.message);
  } else {
    console.error(result.message);
  }
  process.exit(result.exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
