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
  runCmd = run,
}) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    throw new Error('remoteUrl is required to create an isolated clone');
  }
  mkdirSync(baseDir, { recursive: true });
  const cloneDir = mkdtempSync(join(baseDir, `${CLONE_PREFIX}${label}-`));
  try {
    const cloneArgs = ['clone', '--no-hardlinks'];
    if (branch) {
      cloneArgs.push('--branch', branch, '--single-branch');
    }
    cloneArgs.push(remoteUrl, cloneDir);
    runCmd('git', cloneArgs);
    if (sha) {
      runCmd('git', ['checkout', '--detach', sha], { cwd: cloneDir });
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
  runCmd = run,
}) {
  if (!remoteUrl || !branch) {
    throw new Error('remoteUrl and branch are required to count remote repair commits.');
  }
  const cloneDir = createIsolatedClone({
    remoteUrl,
    branch,
    baseDir,
    label: 'budget',
    runCmd,
  });
  try {
    const res = runCmd('git', ['log', '--format=%s'], {
      cwd: cloneDir,
      allowFailure: true,
    });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim();
      throw new Error(`Failed to read git log on ${branch} for repair budget check (exit ${res.status})${detail ? `: ${detail}` : ''}`);
    }
    const baseSubject = `fix(ci): repair CI failure on ${branch}`;
    const exactPrSubject = prNumber ? `${baseSubject} (#${prNumber})` : null;
    return String(res.stdout ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((subject) => {
        if (exactPrSubject) {
          return subject === exactPrSubject;
        }
        return subject === baseSubject || subject.startsWith(`${baseSubject} (#`);
      }).length;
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
