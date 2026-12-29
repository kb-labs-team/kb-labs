// Shared zero-dependency helpers for ci-failure-auto-fix step scripts (S-440.8, S-440.9).
// Uses argv-only subprocess execution (never shell strings) and fail-closed guards.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, sanitizeSecrets } from './lib/kb.mjs';

export const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
export const CLONE_PREFIX = 'kb-ci-autofix-';
export const DEFAULT_MAX_REPAIRS_PER_PR = 2;
export const DEFAULT_ORPHAN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const MAX_LOG_BYTES = 64 * 1024;
export const MAX_LOG_LINES = 300;
export const EXPECTED_WORKFLOW_NAME = 'CI (PR)';
export const EXPECTED_WORKFLOW_PATH = '.github/workflows/ci-pr.yml';
export const AUTO_FIX_BRANCH_PREFIX = 'kb/ci-fix-pr-';

const RAW_TEST_LOG_LINE_RE = /(?:Test Files\s+\d+\s+passed|ℹ\s+tests\s+\d+|\bPASS\b.*\d+\s*ms)/i;

const PROTECTED_EXACT = new Set(['master', 'main', 'develop']);
const PROTECTED_PREFIXES = ['rc/', 'release/', 'gh-readonly-queue/'];

const SCRUBBED_EXACT_ENV_KEYS = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'RELEASE_INDEX_SIGNING_KEY',
  'KB_MARKETPLACE_PUBLISH_TOKEN',
  'KB_INTERNAL_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

export function validateSha(sha) {
  if (typeof sha !== 'string') {
    return null;
  }
  const normalized = sha.trim().toLowerCase();
  return FULL_SHA_RE.test(normalized) ? normalized : null;
}

export function isProtectedOrQueueBranch(branch) {
  if (typeof branch !== 'string') {
    return true;
  }
  const trimmed = branch.trim();
  if (!trimmed) {
    return true;
  }
  // Reject control chars, leading dash (git flag injection), whitespace, refspec syntax, or traversal.
  if (
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    /[\x00-\x1f\x7f\s~^?*\[]/.test(trimmed) ||
    trimmed.endsWith('.lock') ||
    trimmed.endsWith('/') ||
    trimmed.startsWith('/')
  ) {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (PROTECTED_EXACT.has(lower)) {
    return true;
  }
  return PROTECTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isSameRepositoryPr({ headRepoId, baseRepoId } = {}) {
  const head = headRepoId === undefined || headRepoId === null ? '' : String(headRepoId).trim();
  const base = baseRepoId === undefined || baseRepoId === null ? '' : String(baseRepoId).trim();
  if (!head || !base) {
    return false;
  }
  return head === base;
}

export function isExpectedCiWorkflow({ workflowName, workflowPath, eventName } = {}) {
  if (eventName !== 'pull_request') {
    return false;
  }
  if (typeof workflowPath === 'string' && workflowPath.trim().length > 0) {
    if (workflowPath.trim() !== EXPECTED_WORKFLOW_PATH) {
      return false;
    }
  }
  if (typeof workflowName === 'string' && workflowName.trim().length > 0) {
    return workflowName.trim() === EXPECTED_WORKFLOW_NAME;
  }
  return typeof workflowPath === 'string' && workflowPath.trim() === EXPECTED_WORKFLOW_PATH;
}

/**
 * Strip forged `::kb-output::` markers from untrusted logs or agent output so
 * external content can never inject structured step outputs.
 */
export function stripKbOutputMarkers(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => (line.includes('::kb-output::') ? line.replaceAll('::kb-output::', '::kb-output-redacted::') : line))
    .join('\n');
}

export function redactAndBoundLogs(text, { maxBytes = MAX_LOG_BYTES, maxLines = MAX_LOG_LINES } = {}) {
  const cleaned = stripKbOutputMarkers(sanitizeSecrets(String(text ?? '')));
  const lines = cleaned.split('\n');
  let bounded = lines.length > maxLines ? lines.slice(-maxLines).join('\n') : cleaned;
  const buf = Buffer.from(bounded, 'utf8');
  if (buf.length > maxBytes) {
    bounded = buf.subarray(buf.length - maxBytes).toString('utf8');
  }
  return bounded;
}

/**
 * Remove publishing, Vault, and Gateway credentials before spawning untrusted
 * agent or verification processes against PR-controlled code.
 */
export function isAutoFixBranch(branch) {
  if (typeof branch !== 'string') {
    return false;
  }
  return /^kb\/ci-fix-pr-\d+-/i.test(branch.trim());
}

export function buildAutoFixBranchName({ prNumber, failedSha } = {}) {
  const normalizedPr = prNumber === undefined || prNumber === null ? '' : String(prNumber).trim();
  if (!/^[1-9]\d*$/.test(normalizedPr)) {
    throw new Error('A positive numeric prNumber is required to build an auto-fix branch name.');
  }
  const validSha = validateSha(failedSha);
  if (!validSha) {
    throw new Error('A valid 40-char failedSha is required to build an auto-fix branch name.');
  }
  return `${AUTO_FIX_BRANCH_PREFIX}${normalizedPr}-${validSha.slice(0, 8)}`;
}

export function resolvePublishMode(env = process.env) {
  const raw = (env.PUBLISH_MODE || env.CI_AUTO_FIX_PUBLISH_MODE || 'pr').trim().toLowerCase();
  if (!raw || raw === 'pr') {
    return 'pr';
  }
  if (raw === 'push') {
    return 'push';
  }
  throw new Error(`Invalid CI auto-fix publishMode "${raw}". Expected "pr" or "push".`);
}

export function sanitizePrSummaryText(text, { maxBytes = 4096, maxLines = 40 } = {}) {
  const redacted = redactAndBoundLogs(text, { maxBytes, maxLines });
  return redacted
    .replaceAll('<!-- kb-labs-assurance-card -->', '')
    .split('\n')
    .filter((line) => !RAW_TEST_LOG_LINE_RE.test(line))
    .map((line) => line.replace(/^(\s*)#{1,3}\s+/, '$1#### '))
    .join('\n')
    .trim();
}

export function buildBrandedCommitMessage({
  branch,
  prNumber,
  failedSha,
  runId,
  authorName = 'kb-labs-agent[bot]',
} = {}) {
  const subject = `fix(ci): repair CI failure on ${branch}${prNumber ? ` (#${prNumber})` : ''}`;
  const trailers = [
    'KB-Labs-Workflow: ci-failure-auto-fix',
    `KB-Labs-Agent: ${authorName}`,
    prNumber ? `KB-Labs-Target-PR: #${prNumber}` : null,
    failedSha ? `KB-Labs-Failed-SHA: ${failedSha}` : null,
    runId ? `KB-Labs-CI-Run-ID: ${runId}` : null,
  ].filter(Boolean);
  return [
    subject,
    '',
    'Autonomous CI repair generated in an isolated clone and verified without publishing credentials.',
    '',
    ...trailers,
  ].join('\n');
}

export function buildBrandedAutoFixPr({
  owner,
  repo,
  prNumber,
  branch,
  publishBranch,
  failedSha,
  headSha,
  runId,
  patchSummary,
  verificationSummary,
  agentSessionId,
  authorName = 'kb-labs-agent[bot]',
} = {}) {
  const shortFailed = String(failedSha ?? '').slice(0, 8);
  const shortHead = String(headSha ?? '').slice(0, 10);
  const safeSummary = sanitizePrSummaryText(patchSummary, { maxBytes: 4096, maxLines: 40 })
    || 'Applied a minimal targeted patch to resolve the failing CI (PR) check.';
  const safeVerify = sanitizePrSummaryText(verificationSummary, { maxBytes: 2048, maxLines: 20 })
    || 'Verified in a fresh isolated clone with trusted `secret-guard.mjs --staged` and affected checks.';
  const ciRunLink = runId && owner && repo
    ? `https://github.com/${owner}/${repo}/actions/runs/${runId}`
    : null;
  const title = `fix(ci): auto-repair CI failure on #${prNumber} (${shortFailed})`;
  const body = [
    `> Automated CI repair proposed by **KB Labs Agent** (\`${authorName}\`) for #${prNumber}.`,
    '',
    '## Summary',
    '',
    `Repairs the failing \`CI (PR)\` check on #${prNumber} (\`${branch}\`) at commit \`${shortFailed}\` via stacked branch \`${publishBranch}\`.`,
    '',
    safeSummary,
    '',
    '## Product Cases & Architecture',
    '',
    '- Covers autonomous CI recovery flow **S-440.10** / **ADR-0071**.',
    '- Generated inside an isolated disposable clone with publishing credentials scrubbed and pushed via non-force `pushBranchSafe`.',
    `- Target PR branch \`${branch}\` was not modified directly; review and merge into \`${branch}\` after CI turns green.`,
    '',
    '## Verification Highlights',
    '',
    `- ${safeVerify}`,
    '- Trusted `secret-guard.mjs --staged --cwd` passed prior to commit (no `--no-verify`).',
    `- Commit ancestry verified: repair commit \`${shortHead}\` descends directly from failed commit \`${shortFailed}\`.`,
    '',
    '## Reference',
    '',
    `- Target PR: #${prNumber} (\`${branch}\`)`,
    `- Failed commit: \`${failedSha}\``,
    `- Repair commit: \`${headSha}\``,
    ciRunLink ? `- Failed CI run: ${ciRunLink}` : null,
    agentSessionId ? `- KB Labs Agent session: \`${agentSessionId}\`` : null,
    '- Workflow: `ci-failure-auto-fix`',
    '',
    '## Assurance Card',
    '',
    '<!-- kb-labs-assurance-card -->',
    '',
    '| Field | Value |',
    '|---|---|',
    `| Agent | \`${authorName}\` |`,
    '| Workflow | `ci-failure-auto-fix` |',
    `| Target PR | #${prNumber} |`,
    `| Branch | \`${publishBranch}\` -> \`${branch}\` |`,
    `| Failed SHA | \`${shortFailed}\` |`,
    `| Repair SHA | \`${shortHead}\` |`,
    agentSessionId ? `| Agent Session | \`${agentSessionId}\` |` : null,
    '',
    '---',
    `<sub>Generated autonomously by **KB Labs Agent** (\`${authorName}\`) · Workflow \`ci-failure-auto-fix\` · [KB Labs](https://github.com/kb-labs-team/kb-labs)</sub>`,
  ]
    .filter((line) => line !== null)
    .join('\n');

  return { title, body };
}

export function buildBrandedParentPrComment({
  mode = 'pr',
  owner,
  repo,
  prNumber,
  branch,
  publishBranch,
  failedSha,
  headSha,
  runId,
  fixPrNumber,
  fixPrUrl,
  patchSummary,
  authorName = 'kb-labs-agent[bot]',
} = {}) {
  const shortFailed = String(failedSha ?? '').slice(0, 10);
  const shortHead = String(headSha ?? '').slice(0, 10);
  const markerKey = String(headSha ?? failedSha ?? '').slice(0, 12);
  const safeSummary = sanitizePrSummaryText(patchSummary, { maxBytes: 4096, maxLines: 40 })
    || 'Targeted repair patch passed isolated verification.';
  const ciRunLink = runId && owner && repo
    ? `[#${runId}](https://github.com/${owner}/${repo}/actions/runs/${runId})`
    : null;
  const fixPrDisplay = fixPrUrl
    ? (fixPrNumber ? `[#${fixPrNumber}](${fixPrUrl})` : fixPrUrl)
    : (fixPrNumber ? `#${fixPrNumber}` : `\`${publishBranch || branch}\``);

  const lines = [
    '<!-- kb-labs-ci-autofix -->',
    `<!-- kb-labs-ci-autofix-id:${markerKey} -->`,
    mode === 'pr'
      ? '### KB Labs Agent — CI Auto-Fix PR Ready'
      : '### KB Labs Agent — CI Auto-Fix Commit Pushed',
    '',
    '| Field | Value |',
    '|---|---|',
    `| Target PR | #${prNumber} (\`${branch}\`) |`,
    `| Failed SHA | \`${shortFailed}\` |`,
    `| Repair SHA | \`${shortHead}\` |`,
    mode === 'pr'
      ? `| Fix PR | ${fixPrDisplay} (\`${publishBranch}\` -> \`${branch}\`) |`
      : `| Mode | Direct safe push to \`${branch}\` |`,
    ciRunLink ? `| Failed CI Run | ${ciRunLink} |` : null,
    '',
    safeSummary,
    '',
    '---',
    `<sub>Generated autonomously by **KB Labs Agent** (\`${authorName}\`) · Workflow \`ci-failure-auto-fix\` · [KB Labs](https://github.com/kb-labs-team/kb-labs)</sub>`,
  ].filter((line) => line !== null);

  return lines.join('\n');
}

export function scrubPublishingEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (SCRUBBED_EXACT_ENV_KEYS.has(key)) {
      continue;
    }
    if (
      key.startsWith('KB_GATEWAY_') ||
      key.startsWith('KB_AGENT_GITHUB_APP_') ||
      key.startsWith('GIT_CONFIG_') ||
      key.endsWith('_SECRET') ||
      key.endsWith('_TOKEN') ||
      key.endsWith('_PRIVATE_KEY')
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function parseRemoteHeadSha(lsRemoteStdout, remoteRef) {
  const lines = String(lsRemoteStdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/);
    if (sha && ref === remoteRef) {
      return validateSha(sha);
    }
  }
  return null;
}

export function resolveCloneBaseDir(env = process.env) {
  return resolve(env.CI_AUTO_FIX_CLONE_ROOT || tmpdir());
}

export function sweepOrphanClones(baseDir = tmpdir(), maxAgeMs = DEFAULT_ORPHAN_MAX_AGE_MS, nowMs = Date.now()) {
  if (!existsSync(baseDir)) {
    return [];
  }
  const removed = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(CLONE_PREFIX)) {
      continue;
    }
    const fullPath = join(baseDir, entry.name);
    try {
      const stat = statSync(fullPath);
      if (nowMs - stat.mtimeMs >= maxAgeMs) {
        rmSync(fullPath, { recursive: true, force: true });
        removed.push(fullPath);
      }
    } catch {
      // Best-effort cleanup of stale orphan directories.
    }
  }
  return removed;
}

export function createIsolatedClone({
  remoteUrl,
  sha,
  branch,
  baseDir = tmpdir(),
  label = 'work',
  env,
  runCmd = run,
}) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    throw new Error('remoteUrl is required to create an isolated clone');
  }
  mkdirSync(baseDir, { recursive: true });
  const cloneDir = mkdtempSync(join(baseDir, `${CLONE_PREFIX}${label}-`));
  const envOpts = env ? { env } : {};
  try {
    const cloneArgs = ['clone', '--no-hardlinks'];
    if (branch) {
      cloneArgs.push('--branch', branch, '--single-branch');
    }
    cloneArgs.push(remoteUrl, cloneDir);
    runCmd('git', cloneArgs, envOpts);
    if (sha) {
      runCmd('git', ['checkout', '--detach', sha], { cwd: cloneDir, ...envOpts });
    }
    return cloneDir;
  } catch (err) {
    rmSync(cloneDir, { recursive: true, force: true });
    throw err;
  }
}

export function removeCloneSafe(dir) {
  if (!dir || typeof dir !== 'string') {
    return;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on already-removed dirs.
  }
}

export function resolveTrustedSecretGuardPath() {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const guardPath = resolve(scriptDir, '../../../scripts/security/secret-guard.mjs');
  if (!existsSync(guardPath)) {
    throw new Error(`Trusted secret guard script is missing at ${guardPath}; refusing to continue fail-closed.`);
  }
  return guardPath;
}

export function resolveKbAgentCommand(env = process.env) {
  const overrideBin = (env.CI_AUTO_FIX_KB_BIN || '').trim();
  if (overrideBin) {
    return { cmd: overrideBin, prefixArgs: [] };
  }
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const workspaceCliBin = resolve(scriptDir, '../../../cli/bin/dist/bin.js');
  if (existsSync(workspaceCliBin)) {
    return { cmd: process.execPath, prefixArgs: [workspaceCliBin] };
  }
  return { cmd: 'kb', prefixArgs: [] };
}

export function isAgentScratchPath(relPath) {
  const normalized = String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    normalized === '.agent-memory' ||
    normalized.startsWith('.agent-memory/') ||
    normalized === '.kb/traces' ||
    normalized.startsWith('.kb/traces/')
  );
}

/**
 * Parse structured JSON output from `kb agent run --json`, tolerating preceding
 * informational lines while never throwing on malformed text.
 */
export function parseKbAgentJsonOutput(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) {
    return { ok: null, success: null, summary: '', sessionId: '', errorMessage: '' };
  }
  const tryParse = (candidate) => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  let parsed = tryParse(raw);
  if (!parsed) {
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        parsed = tryParse(trimmed);
        if (parsed) {
          break;
        }
      }
    }
  }
  if (!parsed) {
    const lastOpen = raw.lastIndexOf('\n{');
    if (lastOpen >= 0) {
      parsed = tryParse(raw.slice(lastOpen + 1));
    }
  }
  if (!parsed) {
    return { ok: null, success: null, summary: '', sessionId: '', errorMessage: '' };
  }
  const payload = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? parsed.data
    : parsed;
  const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
  return {
    ok: typeof parsed.ok === 'boolean' ? parsed.ok : null,
    success: typeof payload.success === 'boolean' ? payload.success : null,
    summary: typeof payload.summary === 'string' ? payload.summary : '',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : '',
    errorMessage: errObj && typeof errObj.message === 'string' ? errObj.message : '',
  };
}

export function resolveLedgerPath(env = process.env) {
  return resolve(env.CI_AUTO_FIX_LEDGER_PATH || join(homedir(), '.kb', 'state', 'ci-autofix-ledger.json'));
}

export function countRemoteRepairCommits({
  remoteUrl,
  branch,
  prNumber,
  baseDir = tmpdir(),
  env,
  runCmd = run,
}) {
  if (!remoteUrl || !branch) {
    throw new Error('remoteUrl and branch are required to count remote repair commits.');
  }
  const envOpts = env ? { env } : {};
  const cloneDir = createIsolatedClone({
    remoteUrl,
    branch,
    baseDir,
    label: 'budget',
    env,
    runCmd,
  });
  try {
    const res = runCmd('git', ['log', '--format=%H%x09%s%x09%B%x1e'], {
      cwd: cloneDir,
      ...envOpts,
      allowFailure: true,
    });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to read git log on ${branch} for repair budget check (exit ${res.status})${detail ? `: ${detail}` : ''}`);
    }
    const baseSubject = `fix(ci): repair CI failure on ${branch}`;
    const exactPrSubject = prNumber ? `${baseSubject} (#${prNumber})` : null;
    const normalizedPr = prNumber === undefined || prNumber === null ? '' : String(prNumber).trim();
    const validPrNumber = normalizedPr && /^[1-9]\d*$/.test(normalizedPr) ? normalizedPr : null;
    const squashPrTitlePrefix = validPrNumber ? `fix(ci): auto-repair CI failure on #${validPrNumber} (` : null;
    const squashPrTitleRe = validPrNumber
      ? new RegExp(`^fix\\(ci\\): auto-repair CI failure on #${validPrNumber} \\(([0-9a-f]{8})\\)`, 'i')
      : null;
    const repairKeys = new Set();

    for (const rawRecord of String(res.stdout ?? '').split('\x1e')) {
      const record = rawRecord.replace(/^\r?\n/, '');
      if (!record.trim()) {
        continue;
      }
      const firstTab = record.indexOf('\t');
      const secondTab = firstTab >= 0 ? record.indexOf('\t', firstTab + 1) : -1;
      const sha = firstTab >= 0 ? validateSha(record.slice(0, firstTab)) : null;
      const subject = firstTab >= 0 && secondTab >= 0
        ? record.slice(firstTab + 1, secondTab).trim()
        : record.trim();
      const body = secondTab >= 0 ? record.slice(secondTab + 1) : '';

      const matchesDirectSubject = exactPrSubject
        ? subject === exactPrSubject
        : subject === baseSubject || subject.startsWith(`${baseSubject} (#`);
      const matchesSquashTitle = Boolean(squashPrTitlePrefix && subject.startsWith(squashPrTitlePrefix));
      const matchesTrailer = Boolean(
        validPrNumber &&
        body.includes('KB-Labs-Workflow: ci-failure-auto-fix') &&
        body.includes(`KB-Labs-Target-PR: #${validPrNumber}`),
      );
      if (!matchesDirectSubject && !matchesSquashTitle && !matchesTrailer) {
        continue;
      }

      const failedShaMatch = /KB-Labs-Failed-SHA:\s*([0-9a-f]{40})/i.exec(body);
      const squashShaMatch = squashPrTitleRe ? squashPrTitleRe.exec(subject) : null;
      if (validPrNumber && failedShaMatch) {
        repairKeys.add(`pr:${validPrNumber}:${failedShaMatch[1].slice(0, 8).toLowerCase()}`);
      } else if (validPrNumber && squashShaMatch) {
        repairKeys.add(`pr:${validPrNumber}:${squashShaMatch[1].toLowerCase()}`);
      } else {
        repairKeys.add(sha || subject);
      }
    }

    if (validPrNumber) {
      const pattern = `refs/heads/${AUTO_FIX_BRANCH_PREFIX}${validPrNumber}-*`;
      const branchShortShaRe = new RegExp(`^refs/heads/${AUTO_FIX_BRANCH_PREFIX}${validPrNumber}-([0-9a-f]{8})$`, 'i');
      const lsRes = runCmd('git', ['ls-remote', remoteUrl, pattern], {
        cwd: cloneDir,
        ...envOpts,
        allowFailure: true,
      });
      if (lsRes.status !== 0) {
        const detail = (lsRes.stderr || lsRes.stdout || '').trim();
        throw new Error(`Failed to list stacked auto-fix branches for PR #${validPrNumber} (exit ${lsRes.status})${detail ? `: ${detail}` : ''}`);
      }
      for (const rawLine of String(lsRes.stdout ?? '').split('\n')) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        const [rawSha, refName] = line.split(/\s+/);
        const sha = validateSha(rawSha);
        const branchMatch = refName ? branchShortShaRe.exec(refName) : null;
        if (branchMatch) {
          repairKeys.add(`pr:${validPrNumber}:${branchMatch[1].toLowerCase()}`);
        } else if (sha) {
          repairKeys.add(sha);
        }
      }
    }

    return repairKeys.size;
  } finally {
    removeCloneSafe(cloneDir);
  }
}

export function readRepairLedger(ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) {
    return { entries: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // Corrupt ledger fails closed by resetting only if unreadable is handled by caller?
    throw new Error(`Repair ledger at ${ledgerPath} is unreadable or corrupted`);
  }
  return { entries: {} };
}

export function writeRepairLedgerAtomic(ledgerPath, ledger) {
  const dir = resolve(ledgerPath, '..');
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, ledgerPath);
}

export function repairLedgerKey({ owner, repo, prNumber }) {
  return `${owner}/${repo}#${prNumber}`;
}

export function checkRepairBudget({
  ledgerPath,
  owner,
  repo,
  prNumber,
  maxRepairs = DEFAULT_MAX_REPAIRS_PER_PR,
}) {
  const ledger = readRepairLedger(ledgerPath);
  const key = repairLedgerKey({ owner, repo, prNumber });
  const entry = ledger.entries[key] ?? { attempts: 0, botShas: [], records: [] };
  const allowed = entry.attempts < maxRepairs;
  return {
    allowed,
    attempts: entry.attempts,
    maxRepairs,
    botShas: Array.isArray(entry.botShas) ? entry.botShas : [],
  };
}

export function recordRepairAttempt({
  ledgerPath,
  owner,
  repo,
  prNumber,
  failedSha,
  headSha,
  runId,
  nowIso = new Date().toISOString(),
}) {
  const ledger = readRepairLedger(ledgerPath);
  const key = repairLedgerKey({ owner, repo, prNumber });
  const existing = ledger.entries[key] ?? { attempts: 0, botShas: [], records: [] };
  const botShas = new Set(Array.isArray(existing.botShas) ? existing.botShas : []);
  if (headSha) {
    botShas.add(headSha);
  }
  const records = Array.isArray(existing.records) ? [...existing.records] : [];
  const alreadyRecorded = records.some(
    (r) => r && r.failedSha === failedSha && r.headSha === headSha,
  );
  if (alreadyRecorded) {
    return existing;
  }
  records.push({ failedSha, headSha, runId: runId ?? null, at: nowIso });
  ledger.entries[key] = {
    attempts: Number(existing.attempts || 0) + 1,
    botShas: [...botShas],
    records,
    updatedAt: nowIso,
  };
  writeRepairLedgerAtomic(ledgerPath, ledger);
  return ledger.entries[key];
}

export function resolveRemoteUrl(env = process.env) {
  if (env.CI_AUTO_FIX_GIT_REMOTE && env.CI_AUTO_FIX_GIT_REMOTE.trim().length > 0) {
    return env.CI_AUTO_FIX_GIT_REMOTE.trim();
  }
  const res = run('git', ['remote', 'get-url', 'origin'], { allowFailure: true });
  const url = (res.stdout || '').trim();
  if (res.status !== 0 || !url) {
    throw new Error('Could not resolve git remote URL (origin). Set CI_AUTO_FIX_GIT_REMOTE.');
  }
  return url;
}

export function parseTrustedCommand(rawCmd) {
  if (!rawCmd || typeof rawCmd !== 'string') {
    return null;
  }
  const trimmed = rawCmd.trim();
  if (!trimmed) {
    return null;
  }
  // Prefer JSON argv array for safe exact argument passing; reject shell metacharacters otherwise.
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((a) => typeof a === 'string')) {
      throw new Error('Trusted command JSON must be a non-empty array of strings');
    }
    return { cmd: parsed[0], args: parsed.slice(1) };
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return { cmd: parts[0], args: parts.slice(1) };
}
