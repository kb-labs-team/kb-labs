#!/usr/bin/env node
// Step: Verify patch inside a fresh isolated disposable clone with publishing credentials scrubbed (S-440.9).
// Env: FAILED_SHA, PATCH_FILE, [CI_AUTO_FIX_GIT_REMOTE], [CI_AUTO_FIX_VERIFY_CMD], [CI_AUTO_FIX_CLONE_ROOT]
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitKbOutput, run } from './lib/kb.mjs';
import {
  createIsolatedClone,
  parseTrustedCommand,
  redactAndBoundLogs,
  removeCloneSafe,
  resolveCloneBaseDir,
  resolveRemoteUrl,
  resolveTrustedSecretGuardPath,
  scrubPublishingEnv,
  validateSha,
} from './ci-auto-fix-lib.mjs';

export function verifyRepairPatch({ env = process.env, runCmd = run } = {}) {
  const failedSha = validateSha(env.FAILED_SHA);
  const patchFile = (env.PATCH_FILE || '').trim();
  if (!failedSha || !patchFile || !existsSync(patchFile)) {
    throw new Error('Valid FAILED_SHA and existing PATCH_FILE are required for verifyRepairPatch');
  }

  const remoteUrl = resolveRemoteUrl(env);
  const baseDir = resolveCloneBaseDir(env);
  const safeEnv = scrubPublishingEnv(env);
  const cloneDir = createIsolatedClone({
    remoteUrl,
    sha: failedSha,
    baseDir,
    label: 'verify',
    env: safeEnv,
    runCmd,
  });

  try {
    runCmd('git', ['apply', '--check', patchFile], { cwd: cloneDir, env: safeEnv });
    runCmd('git', ['apply', patchFile], { cwd: cloneDir, env: safeEnv });
    runCmd('git', ['add', '-A'], { cwd: cloneDir, env: safeEnv });

    const guardPath = resolveTrustedSecretGuardPath();
    const guardRes = runCmd('node', [guardPath, '--staged', '--cwd', cloneDir], {
      cwd: cloneDir,
      env: safeEnv,
      allowFailure: true,
    });
    if (guardRes.status !== 0) {
      throw new Error(
        `secret-guard failed: ${redactAndBoundLogs(guardRes.stderr || guardRes.stdout, { maxBytes: 4096, maxLines: 40 })}`,
      );
    }

    const customVerifyCmd = parseTrustedCommand(env.CI_AUTO_FIX_VERIFY_CMD);
    if (!customVerifyCmd && existsSync(join(cloneDir, 'pnpm-lock.yaml'))) {
      const installRes = runCmd('pnpm', ['install', '--frozen-lockfile'], {
        cwd: cloneDir,
        env: safeEnv,
        allowFailure: true,
      });
      if (installRes.status !== 0) {
        throw new Error(
          `Workspace dependency install failed (exit ${installRes.status}): ${redactAndBoundLogs(installRes.stderr || installRes.stdout, { maxBytes: 4096, maxLines: 60 })}`,
        );
      }
    }

    const localDevkitBin = join(cloneDir, 'tools', 'kb-devkit', 'kb-devkit');
    const verifyCmd = customVerifyCmd ?? {
      cmd: existsSync(localDevkitBin) ? localDevkitBin : 'kb-devkit',
      args: ['run', 'build', '--affected'],
    };
    const res = runCmd(verifyCmd.cmd, verifyCmd.args, {
      cwd: cloneDir,
      env: safeEnv,
      allowFailure: true,
    });
    if (res.status !== 0) {
      throw new Error(
        `Verification command failed (exit ${res.status}): ${redactAndBoundLogs(res.stderr || res.stdout, { maxBytes: 4096, maxLines: 60 })}`,
      );
    }

    const summary = redactAndBoundLogs(
      `Verified patch with ${verifyCmd.cmd} ${verifyCmd.args.join(' ')}.`,
      { maxBytes: 2048, maxLines: 20 },
    );
    return { verified: true, summary };
  } finally {
    removeCloneSafe(cloneDir);
  }
}

function main() {
  const result = verifyRepairPatch();
  console.log(result.summary);
  emitKbOutput(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
