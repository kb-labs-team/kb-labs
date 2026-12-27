#!/usr/bin/env node
/**
 * Repository secret-leak guard for Git hooks, CI range verification,
 * Claude Code PreToolUse hooks, and autonomous workflow scripts.
 *
 * Zero external dependencies (Node 24 built-ins only) so it runs before
 * `pnpm install` and inside minimal CI/container environments.
 *
 * Security invariant: never print, return, or embed raw secret values in
 * diagnostics or stdout/stderr; always emit redacted markers.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = '0'.repeat(40);
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;

/** Path allowlist mirroring `.gitleaks.toml` for intentional test fixtures. */
const FIXTURE_ALLOWLIST_PATHS = [
  /^e2e\/oidc-idp\/certs\//,
  /^e2e\/delivery\/keys\//,
  /^plugins\/gateway\/auth\/src\/__tests__\//,
  /^services\/gateway\/auth\/src\/__tests__\//,
  /^e2e\/rest-api\/specs\/internal\.spec\.ts$/,
  /^e2e\/tests\/specs\/studio\/realtime\.spec\.ts$/,
  /^core\/platform\/src\/wrappers\/pii-detector\.test\.ts$/,
  /^plugins\/agents\/src\/core\/tests\/tracer\/incremental-trace-writer\.test\.ts$/,
  /^plugins\/agents\/src\/mcp\/__tests__\/mcp-tool-pack\.test\.ts$/,
  /^services\/gateway\/app\/src\/__tests__\/access-modes\.e2e\.test\.ts$/,
  /^docs\/qa\/scenarios\/GW-006-auth\.md$/,
  /^sites\/.*\/\.next\//,
  /^\.kb\/lock\.json$/,
  /^plugins\/fixtures\//,
];

const PRIVATE_KEY_ALLOWLIST_PATHS = [
  /^e2e\/oidc-idp\/certs\//,
  /^e2e\/delivery\/keys\//,
  /^plugins\/fixtures\//,
];

const RULE_ALLOWLIST_PATHS = {
  'generic-assignment': [
    /^services\/project-runtime\/app\/src\/__tests__\/args\.test\.ts$/,
    /^services\/project-runtime\/app\/src\/__tests__\/guard\.test\.ts$/,
    /^services\/project-runtime\/app\/src\/__tests__\/runtime\.test\.ts$/,
  ],
  'aws-access-key': [
    /^core\/config\/src\/__tests__\/write-user-config\.spec\.ts$/,
  ],
};

const ALLOWED_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.test',
]);

const PLACEHOLDER_VALUE_RE =
  /^(?:example|placeholder|changeme|change-me|change_me|dummy|fixture|sample|mock|fake|test|redacted|none|null|undefined|empty|todo|tbd|your[_-])/i;

const PLACEHOLDER_CREDS = new Set([
  'user',
  'username',
  'pass',
  'password',
  'pwd',
  'postgres',
  'mysql',
  'mongo',
  'mongodb',
  'redis',
  'amqp',
  'guest',
  'test',
  'testing',
  'admin',
  'root',
  'example',
  'placeholder',
  'changeme',
  'dummy',
  'fixture',
  'redacted',
  'secret',
  'token',
]);

function normalizePath(relPath) {
  return String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isAllowlistedFixture(relPath, ruleId) {
  const normalized = normalizePath(relPath);
  if (!normalized) return false;
  if (FIXTURE_ALLOWLIST_PATHS.some((re) => re.test(normalized))) {
    return true;
  }
  const rulePaths = ruleId ? RULE_ALLOWLIST_PATHS[ruleId] : undefined;
  return Boolean(rulePaths?.some((re) => re.test(normalized)));
}

function isPlaceholderSecret(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  if (trimmed.includes('[REDACTED') || trimmed.includes('***')) return true;
  if (/^<[^>]+>$/.test(trimmed)) return true;
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^\$[A-Z_][A-Z0-9_]*$/.test(trimmed)) return true;
  if (/^process\.env\./.test(trimmed)) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (/(?:example|placeholder|changeme|dummy|fixture|redacted)/i.test(trimmed)) return true;
  if (/^(.)\1+$/.test(trimmed)) return true;
  return false;
}

function isPlaceholderCredentialPair(user, password) {
  const u = String(user ?? '').trim().toLowerCase();
  const p = String(password ?? '').trim().toLowerCase();
  if (!p) return true;
  if (p.includes('[redacted') || /^<[^>]+>$/.test(p) || /^\$\{[^}]+\}$/.test(p) || /^\$[a-z_]/i.test(p)) {
    return true;
  }
  if (isPlaceholderSecret(password)) return true;
  if (u && p && u === p && PLACEHOLDER_CREDS.has(u)) return true;
  if (PLACEHOLDER_CREDS.has(p)) return true;
  return false;
}

const TOKEN_RULES = [
  {
    id: 'pem-private-key-block',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED PRIVATE KEY]',
  },
  {
    id: 'pem-private-key-header',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    replacement: '[REDACTED PRIVATE KEY]',
  },
  {
    id: 'github-token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'anthropic-api-key',
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'openai-api-key',
    regex: /\bsk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'openai-legacy-key',
    regex: /\bsk-[A-Za-z0-9]{32,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'google-oauth-token',
    regex: /\bya29\.[0-9A-Za-z_-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'gitlab-pat',
    regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'slack-token',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'npm-token',
    regex: /\bnpm_[A-Za-z0-9]{30,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'sops-age-secret-key',
    regex: /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/gi,
    replacement: '[REDACTED]',
  },
  {
    id: 'kb-labs-token',
    regex: /\b(?:kb_(?:app|live|sec|pat)_[A-Za-z0-9_-]{24,}|kbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{20,}|kbrt_[A-Za-z0-9_-]{20,})\b/g,
    replacement: '[REDACTED]',
  },
  {
    id: 'jwt-token',
    regex: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED JWT]',
  },
];

const CREDENTIALED_URL_RE =
  /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/)([^/\s:@]+):([^/\s@]{6,})@/gi;

const GENERIC_ASSIGNMENT_RE =
  /\b(GITHUB_WORKFLOW_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|KB_INTERNAL_SECRET|KB_JWT_SECRET|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|ACCESS_TOKEN|API_KEY|SECRET_KEY|PASSWORD)(\s*[:=]\s*["']?)([^\s"',;>]{16,})/gi;

/**
 * Redact known provider and non-provider secret shapes from arbitrary text.
 */
export function sanitizeSecrets(text) {
  let out = String(text ?? '');
  for (const rule of TOKEN_RULES) {
    out = out.replace(rule.regex, rule.replacement);
  }
  out = out.replace(CREDENTIALED_URL_RE, (match, scheme, user, pass) => {
    if (isPlaceholderCredentialPair(user, pass)) return match;
    return `${scheme}[REDACTED]:[REDACTED]@`;
  });
  out = out.replace(GENERIC_ASSIGNMENT_RE, (match, key, sep, val) => {
    if (isPlaceholderSecret(val)) return match;
    return `${key}${sep}[REDACTED]`;
  });
  return out;
}

/**
 * Check whether a repository-relative path must never be staged or committed.
 * Returns a human-readable reason string if forbidden, or null if allowed.
 */
export function checkForbiddenPath(relPath) {
  const normalized = normalizePath(relPath);
  if (!normalized) return null;
  const base = basename(normalized);
  const lowerBase = base.toLowerCase();

  if (lowerBase === '.env' || (lowerBase.startsWith('.env.') && !ALLOWED_ENV_BASENAMES.has(lowerBase))) {
    return `Forbidden environment file (${normalized})`;
  }

  if (/^\.kb\/run-artifacts\//.test(normalized)) {
    return `Forbidden pipeline artifact path (${normalized})`;
  }
  if (/^\.kb\/ai-review\//.test(normalized)) {
    return `Forbidden AI review artifact path (${normalized})`;
  }
  if (/^\.kb\/qa\/snapshots\//.test(normalized)) {
    return `Forbidden QA snapshot path (${normalized})`;
  }
  if (/^\.kb\/v2\/\.?secret-state/.test(normalized)) {
    return `Forbidden launcher secret state file (${normalized})`;
  }
  if (normalized === '.claude/settings.local.json') {
    return `Forbidden local Claude settings file (${normalized})`;
  }
  if (/(^|\/)PLAN\.md$/.test(normalized)) {
    return `Forbidden transient plan file (${normalized})`;
  }

  const isPrivateKeyAllowed = PRIVATE_KEY_ALLOWLIST_PATHS.some((re) => re.test(normalized));
  if (!isPrivateKeyAllowed && !lowerBase.endsWith('.pub')) {
    if (
      /^id_(?:rsa|ed25519|ecdsa)(?:$|[_.-])/.test(lowerBase) ||
      /\.(?:pem|key|p12|pfx|agekey)$/.test(lowerBase)
    ) {
      return `Forbidden private key file (${normalized})`;
    }
  }

  return null;
}

/**
 * Inspect `.claude/settings.json` content and block non-empty `env.*` values.
 * Returns an array of finding objects (without leaking any values).
 */
export function checkClaudeSettingsJson(content, filePath = '.claude/settings.json') {
  const findings = [];
  let parsed;
  try {
    parsed = JSON.parse(String(content ?? ''));
  } catch {
    return findings;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.env || typeof parsed.env !== 'object') {
    return findings;
  }
  for (const [key, value] of Object.entries(parsed.env)) {
    if (typeof value === 'string' && value.trim().length > 0) {
      findings.push({
        ruleId: 'claude-settings-env',
        filePath: normalizePath(filePath),
        line: 1,
        redactedSnippet: `env.${key}: "[REDACTED]" (non-empty env value is forbidden in tracked .claude/settings.json)`,
      });
    }
  }
  return findings;
}

/**
 * Scan text line-by-line for secrets. Never returns raw secret values.
 */
export function scanTextForSecrets(text, { filePath = '' } = {}) {
  const normalized = normalizePath(filePath);
  if (normalized && isAllowlistedFixture(normalized)) {
    return [];
  }

  const findings = [];
  const raw = String(text ?? '');
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    if (!lineText || lineText.includes('gitleaks:allow')) continue;

    let matchedRule = null;

    for (const rule of TOKEN_RULES) {
      if (rule.id === 'pem-private-key-block') continue;
      if (isAllowlistedFixture(normalized, rule.id)) continue;
      const re = new RegExp(rule.regex.source, rule.regex.flags);
      if (re.test(lineText)) {
        matchedRule = rule.id;
        break;
      }
    }

    if (!matchedRule && !isAllowlistedFixture(normalized, 'credentialed-url')) {
      const urlRe = new RegExp(CREDENTIALED_URL_RE.source, CREDENTIALED_URL_RE.flags);
      let m;
      while ((m = urlRe.exec(lineText)) !== null) {
        if (!isPlaceholderCredentialPair(m[2], m[3])) {
          matchedRule = 'credentialed-url';
          break;
        }
      }
    }

    if (!matchedRule && !isAllowlistedFixture(normalized, 'generic-assignment')) {
      const assignRe = new RegExp(GENERIC_ASSIGNMENT_RE.source, GENERIC_ASSIGNMENT_RE.flags);
      let m;
      while ((m = assignRe.exec(lineText)) !== null) {
        if (!isPlaceholderSecret(m[3])) {
          matchedRule = 'generic-assignment';
          break;
        }
      }
    }

    if (matchedRule) {
      const snippet = sanitizeSecrets(lineText.trim()).slice(0, 140);
      findings.push({
        ruleId: matchedRule,
        filePath: normalized,
        line: i + 1,
        redactedSnippet: snippet,
      });
    }
  }

  return findings;
}

/**
 * Scan unified diff output (`-U0`) for added lines only.
 */
export function scanUnifiedDiff(diffText) {
  const findings = [];
  const lines = String(diffText ?? '').split(/\r?\n/);
  let currentFile = '';
  let currentLine = 0;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = normalizePath(line.slice(6));
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      currentFile = '';
      continue;
    }
    if (line.startsWith('@@ ')) {
      const match = line.match(/\+(\d+)(?:,\d+)?/);
      currentLine = match ? Number(match[1]) : 1;
      continue;
    }
    if (!currentFile || !line.startsWith('+') || line.startsWith('+++')) {
      continue;
    }
    const added = line.slice(1);
    const lineFindings = scanTextForSecrets(added, { filePath: currentFile });
    for (const f of lineFindings) {
      findings.push({
        ...f,
        line: currentLine,
      });
    }
    currentLine += 1;
  }

  return findings;
}

/** Minimal POSIX-like tokenizer that respects single/double quotes and backslashes. */
function tokenizeShellCommand(command) {
  const segments = [];
  let current = [];
  let token = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasToken = false;

  const flushToken = () => {
    if (hasToken) {
      current.push(token);
      token = '';
      hasToken = false;
    }
  };
  const flushSegment = () => {
    flushToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      token += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ';' || ch === '\n') {
        flushSegment();
        continue;
      }
      if (ch === '|' || ch === '&') {
        flushSegment();
        if (command[i + 1] === ch) i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        flushToken();
        continue;
      }
    }
    token += ch;
    hasToken = true;
  }
  flushSegment();
  return segments;
}

function stripEnvPrefixes(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1;
      continue;
    }
    if (t === 'env') {
      idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function inspectGitSegment(tokens) {
  // Handle global git flags before the subcommand.
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-c') {
      const cfg = tokens[i + 1] ?? '';
      if (/^core\.hookspath=/i.test(cfg)) {
        return 'Overriding core.hooksPath via git -c is blocked by the repository secret guard.';
      }
      i += 2;
      continue;
    }
    if (t.startsWith('-c')) {
      const cfg = t.slice(2);
      if (/^core\.hookspath=/i.test(cfg)) {
        return 'Overriding core.hooksPath via git -c is blocked by the repository secret guard.';
      }
      i += 1;
      continue;
    }
    if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') {
      i += 2;
      continue;
    }
    if (t.startsWith('--git-dir=') || t.startsWith('--work-tree=') || t.startsWith('--config-env=')) {
      i += 1;
      continue;
    }
    if (t.startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }

  const subcommand = tokens[i];
  if (!subcommand) return null;

  if (subcommand === 'config') {
    const joined = tokens.slice(i + 1).join(' ');
    if (/\bcore\.hookspath\b/i.test(joined) && !/--get\b|--list\b|-l\b/.test(joined)) {
      const setsGithooks = tokens.slice(i + 1).includes('.githooks');
      if (!setsGithooks) {
        return 'Changing core.hooksPath away from .githooks is blocked by the repository secret guard.';
      }
    }
    return null;
  }

  const hookBypassSubcommands = new Set(['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'am']);
  const shortNMeansNoVerify = new Set(['commit', 'merge', 'am']);

  if (!hookBypassSubcommands.has(subcommand)) {
    return null;
  }

  const valueFlags = new Set(['-m', '--message', '-F', '--file', '-c', '-C', '--author', '--date', '--cleanup', '-t', '--template']);
  for (let j = i + 1; j < tokens.length; j += 1) {
    const arg = tokens[j];
    if (arg === '--') break;
    if (valueFlags.has(arg)) {
      j += 1;
      continue;
    }
    if (arg.startsWith('--message=') || arg.startsWith('--file=')) {
      continue;
    }
    if (arg === '--no-verify') {
      return `Bypassing Git hooks with "git ${subcommand} --no-verify" is blocked by the repository secret guard.`;
    }
    if (shortNMeansNoVerify.has(subcommand) && /^-[A-Za-z]*n[A-Za-z]*$/.test(arg)) {
      return `Bypassing Git hooks with "git ${subcommand} ${arg}" is blocked by the repository secret guard.`;
    }
  }

  return null;
}

function inspectGhSegment(tokens, cwd, fullCommand) {
  const area = tokens[1];
  if (!area) return null;

  const isTrackedArea = ['pr', 'issue', 'release', 'gist', 'api'].includes(area);
  if (!isTrackedArea) return null;

  let isMutating = false;
  if (area === 'api') {
    for (let i = 2; i < tokens.length; i += 1) {
      const arg = tokens[i];
      if ((arg === '-X' || arg === '--method') && /^(POST|PATCH|PUT)$/i.test(tokens[i + 1] ?? '')) {
        isMutating = true;
        break;
      }
      if (/^--method=(POST|PATCH|PUT)$/i.test(arg)) {
        isMutating = true;
        break;
      }
      if (arg === '-f' || arg === '-F' || arg === '--field' || arg === '--raw-field' || arg === '--input') {
        isMutating = true;
        break;
      }
    }
  } else {
    const sub = tokens[2] ?? '';
    isMutating = ['create', 'edit', 'comment', 'review'].includes(sub);
  }

  if (!isMutating) return null;

  // Scan the entire shell command (covers inline args, multiline heredocs, and piped text).
  const textToScan = typeof fullCommand === 'string' && fullCommand.length > 0 ? fullCommand : tokens.slice(1).join(' ');
  const inlineFindings = scanTextForSecrets(textToScan, { filePath: 'gh-command' });
  if (inlineFindings.length > 0) {
    return `GitHub command blocked: detected ${inlineFindings[0].ruleId} in command arguments (${inlineFindings[0].redactedSnippet}).`;
  }

  // Scan referenced body/notes/input files.
  const filePaths = [];
  for (let i = 2; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (arg === '--body-file' || arg === '--notes-file' || arg === '--input') {
      if (tokens[i + 1] && tokens[i + 1] !== '-') filePaths.push(tokens[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith('--body-file=') || arg.startsWith('--notes-file=') || arg.startsWith('--input=')) {
      const val = arg.slice(arg.indexOf('=') + 1);
      if (val && val !== '-') filePaths.push(val);
      continue;
    }
    if (arg === '-f' || arg === '-F' || arg === '--field' || arg === '--raw-field') {
      const next = tokens[i + 1] ?? '';
      const atIdx = next.indexOf('=@');
      if (atIdx >= 0) filePaths.push(next.slice(atIdx + 2));
      i += 1;
      continue;
    }
  }

  for (const candidate of filePaths) {
    const resolved = resolve(cwd || process.cwd(), candidate);
    if (!existsSync(resolved)) continue;
    try {
      const st = statSync(resolved);
      if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) continue;
      const content = readFileSync(resolved, 'utf8');
      const findings = scanTextForSecrets(content, { filePath: candidate });
      if (findings.length > 0) {
        return `GitHub command blocked: detected ${findings[0].ruleId} in ${candidate}:${findings[0].line} (${findings[0].redactedSnippet}).`;
      }
    } catch {
      // Unreadable file will fail in gh itself; don't crash the hook.
    }
  }

  return null;
}

/**
 * Inspect a Claude Code `PreToolUse` hook payload.
 * Returns `{ denied: false }` or `{ denied: true, reason: string }`.
 */
export function inspectClaudePreToolUse(payload, { cwd = process.cwd() } = {}) {
  const command = payload?.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) {
    return { denied: false };
  }

  if (/\bKB_SKIP_SECRET_GUARD\s*=/.test(command)) {
    return {
      denied: true,
      reason: 'Disabling KB_SKIP_SECRET_GUARD is blocked by the repository secret guard.',
    };
  }

  const segments = tokenizeShellCommand(command);
  for (const rawTokens of segments) {
    const tokens = stripEnvPrefixes(rawTokens);
    if (tokens.length === 0) continue;
    const bin = basename(tokens[0]);

    if (bin === 'git') {
      const reason = inspectGitSegment(tokens);
      if (reason) return { denied: true, reason };
    } else if (bin === 'gh') {
      const reason = inspectGhSegment(tokens, cwd, command);
      if (reason) return { denied: true, reason };
    }
  }

  return { denied: false };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function findGitleaksBinary() {
  const candidates = ['gitleaks', '/opt/homebrew/bin/gitleaks', '/usr/local/bin/gitleaks'];
  for (const candidate of candidates) {
    try {
      if (candidate.includes('/') && !existsSync(candidate)) continue;
      execFileSync(candidate, ['version'], { stdio: ['ignore', 'ignore', 'ignore'] });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function runGitleaks(cwd, extraArgs) {
  const gitleaks = findGitleaksBinary();
  if (!gitleaks) return [];
  const configPath = resolve(cwd, '.gitleaks.toml');
  const args = ['git', ...extraArgs];
  if (existsSync(configPath)) {
    args.push('--config', configPath);
  }
  args.push('--redact', '--no-banner');

  try {
    execFileSync(gitleaks, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return [];
  } catch (err) {
    const output = sanitizeSecrets(`${err.stdout ?? ''}\n${err.stderr ?? ''}`.trim());
    return [
      {
        ruleId: 'gitleaks',
        filePath: '',
        line: 0,
        redactedSnippet: output.split(/\r?\n/).slice(0, 12).join('\n') || 'gitleaks reported a potential secret',
      },
    ];
  }
}

export function scanStaged(cwd) {
  const findings = [];
  const namesRaw = runGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  const files = namesRaw.split(/\r?\n/).filter(Boolean);

  for (const file of files) {
    const pathError = checkForbiddenPath(file);
    if (pathError) {
      findings.push({ ruleId: 'forbidden-path', filePath: normalizePath(file), line: 0, redactedSnippet: pathError });
    }
    if (normalizePath(file) === '.claude/settings.json') {
      const content = runGit(cwd, ['show', ':0:.claude/settings.json']);
      findings.push(...checkClaudeSettingsJson(content, file));
    }
  }

  const diffText = runGit(cwd, ['diff', '--cached', '-U0', '--diff-filter=ACMR']);
  findings.push(...scanUnifiedDiff(diffText));

  if (findings.length === 0) {
    findings.push(...runGitleaks(cwd, ['--staged']));
  }
  return findings;
}

export function scanRange(cwd, baseRef, headRef) {
  const findings = [];
  const revSpec = baseRef === EMPTY_TREE_SHA ? headRef : `${baseRef}..${headRef}`;

  // Inspect every commit in the range so secrets or forbidden files added in one
  // commit and deleted in a later commit cannot slip past a net diff check.
  const namesRaw = runGit(cwd, ['log', '--format=', '--name-only', '--diff-filter=ACMR', revSpec]);
  const files = [...new Set(namesRaw.split(/\r?\n/).filter(Boolean))];

  for (const file of files) {
    const pathError = checkForbiddenPath(file);
    if (pathError) {
      findings.push({ ruleId: 'forbidden-path', filePath: normalizePath(file), line: 0, redactedSnippet: pathError });
    }
  }

  const settingsCommitsRaw = runGit(cwd, ['log', '--format=%H', revSpec, '--', '.claude/settings.json']);
  const settingsCommits = settingsCommitsRaw.split(/\r?\n/).filter(Boolean);
  for (const commitSha of settingsCommits) {
    try {
      const content = runGit(cwd, ['show', `${commitSha}:.claude/settings.json`]);
      findings.push(...checkClaudeSettingsJson(content, '.claude/settings.json'));
    } catch {
      // File may have been deleted in this commit.
    }
  }

  const diffText = runGit(cwd, ['log', '-p', '-U0', '--diff-filter=ACMR', revSpec]);
  findings.push(...scanUnifiedDiff(diffText));

  if (findings.length === 0) {
    findings.push(...runGitleaks(cwd, ['--log-opts', revSpec]));
  }
  return findings;
}

function resolveBaseForNewBranch(cwd, localSha) {
  for (const candidate of ['origin/master', 'origin/main', 'master', 'main']) {
    try {
      const base = runGit(cwd, ['merge-base', candidate, localSha]).trim();
      if (base && base !== localSha) return base;
    } catch {
      // Try next candidate.
    }
  }
  try {
    return runGit(cwd, ['rev-parse', `${localSha}~1`]).trim();
  } catch {
    return EMPTY_TREE_SHA; // git empty tree
  }
}

function isAncestor(cwd, ancestorSha, descendantSha) {
  try {
    runGit(cwd, ['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
    return true;
  } catch {
    return false;
  }
}

export function scanPrePush(cwd, stdinText) {
  const findings = [];
  const lines = String(stdinText ?? '').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha, , remoteSha] = parts;
    if (!localSha || localSha === ZERO_SHA) continue;
    // After a rebase (force-push), remoteSha is not an ancestor of localSha; diffing
    // remoteSha..localSha would re-scan unrelated upstream master commits.
    const useBranchBase =
      !remoteSha || remoteSha === ZERO_SHA || !isAncestor(cwd, remoteSha, localSha);
    const baseSha = useBranchBase ? resolveBaseForNewBranch(cwd, localSha) : remoteSha;
    findings.push(...scanRange(cwd, baseSha, localSha));
  }
  return findings;
}

function formatFindings(findings) {
  const lines = ['Secret guard blocked this operation:'];
  for (const f of findings) {
    const loc = f.filePath ? (f.line > 0 ? `${f.filePath}:${f.line}` : f.filePath) : 'repository';
    lines.push(`  - [${f.ruleId}] ${loc}: ${f.redactedSnippet}`);
  }
  return lines.join('\n');
}

function installHooks(cwd) {
  try {
    runGit(cwd, ['rev-parse', '--show-toplevel']);
  } catch {
    return;
  }
  runGit(cwd, ['config', '--local', 'core.hooksPath', '.githooks']);
  for (const hook of ['.githooks/pre-commit', '.githooks/pre-push']) {
    const full = resolve(cwd, hook);
    if (existsSync(full)) {
      chmodSync(full, 0o755);
    }
  }
}

function parseFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return null;
}

function main() {
  const args = process.argv.slice(2);
  const cwd = parseFlagValue(args, '--cwd') || process.cwd();

  if (args.includes('--install-hooks')) {
    installHooks(cwd);
    process.stdout.write('Installed repository hooks (.githooks).\n');
    return;
  }

  if (args.includes('--check-claude-hook')) {
    const raw = readFileSync(0, 'utf8');
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      payload = {};
    }
    const result = inspectClaudePreToolUse(payload, { cwd });
    if (result.denied) {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: result.reason,
          },
        })}\n`,
      );
    }
    return;
  }

  if (args.includes('--staged')) {
    const findings = scanStaged(cwd);
    if (findings.length > 0) {
      process.stderr.write(`${formatFindings(findings)}\n`);
      process.exit(1);
    }
    return;
  }

  if (args.includes('--pre-push')) {
    const stdinText = readFileSync(0, 'utf8');
    const findings = scanPrePush(cwd, stdinText);
    if (findings.length > 0) {
      process.stderr.write(`${formatFindings(findings)}\n`);
      process.exit(1);
    }
    return;
  }

  const verifyIdx = args.indexOf('--verify-range');
  if (verifyIdx >= 0) {
    const baseRef = args[verifyIdx + 1];
    const headRef = args[verifyIdx + 2];
    if (!baseRef || !headRef) {
      process.stderr.write('Usage: secret-guard.mjs --verify-range <base> <head> [--cwd <dir>]\n');
      process.exit(2);
    }
    const findings = scanRange(cwd, baseRef, headRef);
    if (findings.length > 0) {
      process.stderr.write(`${formatFindings(findings)}\n`);
      process.exit(1);
    }
    return;
  }

  process.stderr.write(
    'Usage: secret-guard.mjs (--staged | --pre-push | --verify-range <base> <head> | --check-claude-hook | --install-hooks) [--cwd <dir>]\n',
  );
  process.exit(2);
}

const isDirectExecution =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectExecution) {
  main();
}
