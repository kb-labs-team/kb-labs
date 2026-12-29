#!/usr/bin/env node
// Step: Apply repair patch inside an isolated disposable clone via KB Labs Agents
// with publishing credentials scrubbed (S-440.9).
// Env: FAILED_SHA, LOGS_FILE, BRANCH, PR_NUMBER, [CI_AUTO_FIX_GIT_REMOTE], [CI_AUTO_FIX_AGENT_CMD],
//      [CI_AUTO_FIX_KB_BIN], [CI_AUTO_FIX_AGENT_TIMEOUT_SECS], [CI_AUTO_FIX_AGENT_TIER],
//      [CI_AUTO_FIX_AGENT_EFFORT], [CI_AUTO_FIX_AGENT_BUDGET], [CI_AUTO_FIX_CLONE_ROOT]
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitKbOutput, run, writeTemp } from './lib/kb.mjs';
import {
  createIsolatedClone,
  isAgentScratchPath,
  parseKbAgentJsonOutput,
  parseTrustedCommand,
  redactAndBoundLogs,
  removeCloneSafe,
  resolveCloneBaseDir,
  resolveKbAgentCommand,
  resolveRemoteUrl,
  scrubPublishingEnv,
  validateSha,
} from './ci-auto-fix-lib.mjs';

export function applyRepairPatch({ env = process.env, runCmd = run } = {}) {
  const failedSha = validateSha(env.FAILED_SHA);
  if (!failedSha) {
    throw new Error('Valid 40-char FAILED_SHA is required for applyRepairPatch');
  }
  const branch = (env.BRANCH || '').trim();
  const prNumber = (env.PR_NUMBER || '').trim();
  const logsFile = (env.LOGS_FILE || '').trim();
  const logs = logsFile ? readFileSync(logsFile, 'utf8') : '';
  const remoteUrl = resolveRemoteUrl(env);
  const baseDir = resolveCloneBaseDir(env);
  const safeEnv = scrubPublishingEnv(env);

  const cloneDir = createIsolatedClone({
    remoteUrl,
    sha: failedSha,
    baseDir,
    label: 'patch',
    env: safeEnv,
    runCmd,
  });

  try {
    const agentCmd = parseTrustedCommand(env.CI_AUTO_FIX_AGENT_CMD);
    let agentSummary = '';
    let agentSessionId = '';

    if (agentCmd) {
      const res = runCmd(agentCmd.cmd, agentCmd.args, {
        cwd: cloneDir,
        env: {
          ...safeEnv,
          CI_LOGS_FILE: logsFile,
          FAILED_SHA: failedSha,
          BRANCH: branch,
          PR_NUMBER: prNumber,
        },
        allowFailure: true,
      });
      if (res.status !== 0) {
        throw new Error(
          `Repair agent command failed (exit ${res.status}): ${redactAndBoundLogs(res.stderr || res.stdout, { maxBytes: 4096, maxLines: 40 })}`,
        );
      }
      agentSummary = redactAndBoundLogs(res.stdout || '', { maxBytes: 4096, maxLines: 40 });
    } else {
      const prompt = [
        `GitHub CI (PR) failed on PR #${prNumber || '?'} branch ${branch} at commit ${failedSha}.`,
        'Fix only the root cause with minimal changes. Do NOT commit, do NOT push, do NOT pass --no-verify, and do NOT add lint or type suppression directives.',
        '',
        'Redacted CI failure logs:',
        logs,
      ].join('\n');
      const timeoutRaw = Number(env.CI_AUTO_FIX_AGENT_TIMEOUT_SECS);
      const timeoutSecs =
        Number.isInteger(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 900;
      const kbAgent = resolveKbAgentCommand(env);
      const kbArgs = [
        ...kbAgent.prefixArgs,
        'agent',
        'run',
        '--task',
        prompt,
        '--mode',
        'execute',
        '--tool-policy',
        'auto',
        '--timeout',
        String(timeoutSecs),
      ];
      const tier = (env.CI_AUTO_FIX_AGENT_TIER || '').trim();
      if (tier) {
        kbArgs.push('--tier', tier);
      }
      const effort = (env.CI_AUTO_FIX_AGENT_EFFORT || '').trim();
      if (effort) {
        kbArgs.push('--reasoning-effort', effort);
      }
      const budget = (env.CI_AUTO_FIX_AGENT_BUDGET || '').trim();
      if (budget && /^[1-9]\d*$/.test(budget)) {
        kbArgs.push('--budget', budget);
      }
      kbArgs.push('--json');

      const res = runCmd(kbAgent.cmd, kbArgs, {
        cwd: cloneDir,
        env: safeEnv,
        allowFailure: true,
      });
      const parsed = parseKbAgentJsonOutput(res.stdout);
      agentSessionId = parsed.sessionId;
      if (res.status !== 0 || parsed.ok === false || parsed.success === false) {
        const detail = parsed.errorMessage || res.stderr || res.stdout || `exit ${res.status}`;
        throw new Error(
          `KB Labs agent failed (exit ${res.status}): ${redactAndBoundLogs(detail, { maxBytes: 4096, maxLines: 40 })}`,
        );
      }
      agentSummary = redactAndBoundLogs(parsed.summary || '', {
        maxBytes: 4096,
        maxLines: 40,
      });
    }

    // Refuse if untrusted agent moved HEAD (committed or rewrote refs).
    const afterHead = validateSha((runCmd('git', ['rev-parse', 'HEAD'], { cwd: cloneDir, env: safeEnv }).stdout || '').trim());
    if (afterHead !== failedSha) {
      throw new Error(`Isolated patch clone HEAD changed from ${failedSha} to ${afterHead}; refusing patch.`);
    }

    const untrackedRaw = (
      runCmd('git', ['ls-files', '--others', '--exclude-standard'], { cwd: cloneDir, env: safeEnv }).stdout || ''
    ).trim();
    if (untrackedRaw) {
      for (const file of untrackedRaw.split('\n').filter(Boolean)) {
        if (isAgentScratchPath(file)) {
          continue;
        }
        runCmd('git', ['add', '--intent-to-add', '--', file], { cwd: cloneDir, env: safeEnv });
      }
    }

    const scratchExcludes = [
      '--',
      '.',
      ':(exclude).agent-memory',
      ':(exclude).agent-memory/**',
      ':(exclude).kb/traces',
      ':(exclude).kb/traces/**',
    ];
    // Include both staged and unstaged repairs against HEAD while excluding agent scratch paths from the exported diff.
    const diff = runCmd('git', ['diff', 'HEAD', '--binary', '--no-ext-diff', ...scratchExcludes], { cwd: cloneDir, env: safeEnv }).stdout || '';
    const changedFiles = (
      runCmd('git', ['diff', 'HEAD', '--name-only', ...scratchExcludes], { cwd: cloneDir, env: safeEnv }).stdout || ''
    )
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !isAgentScratchPath(line));

    if (!diff.trim() || changedFiles.length === 0) {
      return {
        hasChanges: 'false',
        patchFile: '',
        changedFiles: [],
        agentSessionId,
        patchSummary: agentSummary || 'No changes produced by repair agent.',
      };
    }

    const patchFile = writeTemp(diff, 'kb-ci-patch-');
    return {
      hasChanges: 'true',
      patchFile,
      changedFiles,
      agentSessionId,
      patchSummary: agentSummary || `Patched ${changedFiles.length} file(s): ${changedFiles.join(', ')}`,
    };
  } finally {
    removeCloneSafe(cloneDir);
  }
}

function main() {
  const result = applyRepairPatch();
  console.log(result.patchSummary);
  emitKbOutput(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
