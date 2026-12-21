/**
 * Pre-commit secret and forbidden-path guard for @kb-labs/commit.
 *
 * Mirrors repository rules in scripts/security/secret-guard.mjs so committing
 * through `kb commit` rejects secrets and runtime artifacts even if invoked
 * outside a Git hook context. Never includes raw secret values in errors.
 */

import { basename } from "node:path";
import type { SimpleGit } from "simple-git";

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

const ALLOWED_ENV_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.test",
]);

const PLACEHOLDER_VALUE_RE =
  /^(?:example|placeholder|changeme|change-me|change_me|dummy|fixture|sample|mock|fake|test|redacted|none|null|undefined|empty|todo|tbd|your[_-])/i;

const PLACEHOLDER_CREDS = new Set([
  "user",
  "username",
  "pass",
  "password",
  "pwd",
  "postgres",
  "mysql",
  "mongo",
  "mongodb",
  "redis",
  "amqp",
  "guest",
  "test",
  "testing",
  "admin",
  "root",
  "example",
  "placeholder",
  "changeme",
  "dummy",
  "fixture",
  "redacted",
  "secret",
  "token",
]);

const REDACTED = "[REDACTED]";

const TOKEN_RULES: ReadonlyArray<{
  id: string;
  regex: RegExp;
  replacement: string;
}> = [
  {
    id: "pem-private-key-header",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    replacement: "[REDACTED PRIVATE KEY]",
  },
  {
    id: "github-token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: REDACTED,
  },
  {
    id: "anthropic-api-key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "openai-api-key",
    regex: /\bsk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "openai-legacy-key",
    regex: /\bsk-[A-Za-z0-9]{32,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "aws-access-key",
    regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replacement: REDACTED,
  },
  {
    id: "google-api-key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: REDACTED,
  },
  {
    id: "google-oauth-token",
    regex: /\bya29\.[0-9A-Za-z_-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "gitlab-pat",
    regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "slack-token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "npm-token",
    regex: /\bnpm_[A-Za-z0-9]{30,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "sops-age-secret-key",
    regex: /\bAGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}\b/gi,
    replacement: REDACTED,
  },
  {
    id: "kb-labs-token",
    regex: /\bkb_(?:app|live|sec|pat)_[A-Za-z0-9_-]{24,}\b/g,
    replacement: REDACTED,
  },
  {
    id: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED JWT]",
  },
];

const CREDENTIALED_URL_RE =
  /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/)([^/\s:@]+):([^/\s@]{6,})@/gi;

const GENERIC_ASSIGNMENT_RE =
  /\b(GITHUB_WORKFLOW_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|KB_INTERNAL_SECRET|KB_JWT_SECRET|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|ACCESS_TOKEN|API_KEY|SECRET_KEY|PASSWORD)(\s*[:=]\s*["']?)([^\s"',;>]{16,})/gi;

function normalizePath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.includes("[REDACTED") || trimmed.includes("***")) {
    return true;
  }
  if (/^<[^>]+>$/.test(trimmed)) {
    return true;
  }
  if (/^\$\{[^}]+\}$/.test(trimmed) || /^\$[A-Z_][A-Z0-9_]*$/.test(trimmed)) {
    return true;
  }
  if (/^process\.env\./.test(trimmed)) {
    return true;
  }
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) {
    return true;
  }
  if (/(?:example|placeholder|changeme|dummy|fixture|redacted)/i.test(trimmed)) {
    return true;
  }
  return /^(.)\1+$/.test(trimmed);
}

function isPlaceholderCredentialPair(user: string, password: string): boolean {
  const u = user.trim().toLowerCase();
  const p = password.trim().toLowerCase();
  if (!p) {
    return true;
  }
  if (
    p.includes("[redacted") ||
    /^<[^>]+>$/.test(p) ||
    /^\$\{[^}]+\}$/.test(p) ||
    /^\$[a-z_]/i.test(p)
  ) {
    return true;
  }
  if (isPlaceholderSecret(password)) {
    return true;
  }
  if (u && p && u === p && PLACEHOLDER_CREDS.has(u)) {
    return true;
  }
  return PLACEHOLDER_CREDS.has(p);
}

export function redactSecretLine(line: string): string {
  let out = line;
  for (const rule of TOKEN_RULES) {
    out = out.replace(rule.regex, rule.replacement);
  }
  out = out.replace(CREDENTIALED_URL_RE, (match, scheme: string, user: string, pass: string) => {
    if (isPlaceholderCredentialPair(user, pass)) {
      return match;
    }
    return `${scheme}${REDACTED}:${REDACTED}@`;
  });
  out = out.replace(GENERIC_ASSIGNMENT_RE, (match, key: string, sep: string, val: string) => {
    if (isPlaceholderSecret(val)) {
      return match;
    }
    return `${key}${sep}${REDACTED}`;
  });
  return out;
}

function checkForbiddenPath(relPath: string): string | null {
  const normalized = normalizePath(relPath);
  const base = basename(normalized).toLowerCase();

  if (base === ".env" || (base.startsWith(".env.") && !ALLOWED_ENV_BASENAMES.has(base))) {
    return `forbidden environment file (${normalized})`;
  }
  if (/^\.kb\/run-artifacts\//.test(normalized)) {
    return `forbidden pipeline artifact path (${normalized})`;
  }
  if (/^\.kb\/ai-review\//.test(normalized)) {
    return `forbidden AI review artifact path (${normalized})`;
  }
  if (/^\.kb\/qa\/snapshots\//.test(normalized)) {
    return `forbidden QA snapshot path (${normalized})`;
  }
  if (/^\.kb\/v2\/\.?secret-state/.test(normalized)) {
    return `forbidden launcher secret state file (${normalized})`;
  }
  if (normalized === ".claude/settings.local.json") {
    return `forbidden local Claude settings file (${normalized})`;
  }
  if (/(^|\/)PLAN\.md$/.test(normalized)) {
    return `forbidden transient plan file (${normalized})`;
  }
  const allowKey = PRIVATE_KEY_ALLOWLIST_PATHS.some((re) => re.test(normalized));
  const isPrivateKeyName =
    /^id_(?:rsa|ed25519|ecdsa)(?:$|[_.-])/.test(base) ||
    /\.(?:pem|key|p12|pfx|agekey)$/.test(base);
  if (!allowKey && !base.endsWith(".pub") && isPrivateKeyName) {
    return `forbidden private key file (${normalized})`;
  }
  return null;
}

function findSecretRuleInLine(line: string, filePath: string): string | null {
  if (!line || line.includes("gitleaks:allow")) {
    return null;
  }
  if (FIXTURE_ALLOWLIST_PATHS.some((re) => re.test(filePath))) {
    return null;
  }

  for (const rule of TOKEN_RULES) {
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    if (re.test(line)) {
      return rule.id;
    }
  }
  const urlRe = new RegExp(CREDENTIALED_URL_RE.source, CREDENTIALED_URL_RE.flags);
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = urlRe.exec(line)) !== null) {
    if (!isPlaceholderCredentialPair(urlMatch[2] ?? "", urlMatch[3] ?? "")) {
      return "credentialed-url";
    }
  }
  const assignRe = new RegExp(GENERIC_ASSIGNMENT_RE.source, GENERIC_ASSIGNMENT_RE.flags);
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = assignRe.exec(line)) !== null) {
    if (!isPlaceholderSecret(assignMatch[3] ?? "")) {
      return "generic-assignment";
    }
  }
  return null;
}

function checkClaudeSettings(content: string): string[] {
  const issues: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return issues;
  }
  if (!parsed || typeof parsed !== "object") {
    return issues;
  }
  const env = (parsed as { env?: unknown }).env;
  if (!env || typeof env !== "object") {
    return issues;
  }
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim().length > 0) {
      issues.push(
        `[claude-settings-env] .claude/settings.json: env.${key}="${REDACTED}" (must be empty in tracked settings)`,
      );
    }
  }
  return issues;
}

async function unstageFiles(git: SimpleGit, files: string[]): Promise<void> {
  if (files.length === 0) {
    return;
  }
  const restored = await git
    .raw(["restore", "--staged", "--", ...files])
    .then(() => true)
    .catch(() => false);
  if (!restored) {
    for (const file of files) {
      await git.raw(["rm", "--cached", "--", file]).catch(() => {});
    }
  }
}

function scanUnifiedDiff(diff: string): string[] {
  const violations: string[] = [];
  let currentFile = "";
  let currentLine = 0;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = normalizePath(line.slice(6));
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = line.match(/\+(\d+)(?:,\d+)?/);
      currentLine = match ? Number(match[1]) : 1;
      continue;
    }
    if (!currentFile || !line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }
    const added = line.slice(1);
    const ruleId = findSecretRuleInLine(added, currentFile);
    if (ruleId) {
      violations.push(
        `[${ruleId}] ${currentFile}:${currentLine}: ${redactSecretLine(added.trim()).slice(0, 120)}`,
      );
    }
    currentLine += 1;
  }

  return violations;
}

/**
 * Check candidate commit plan file paths before staleness checks so forbidden
 * runtime artifacts (e.g. `.kb/run-artifacts/*`) are always rejected with a
 * security error rather than a stale-file hint suggesting `--force`.
 */
export function findForbiddenPlanPaths(files: string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const normalized = normalizePath(file);
    const reason = checkForbiddenPath(normalized);
    if (reason) {
      violations.push(`[forbidden-path] ${normalized}: ${reason}`);
    }
  }
  return violations;
}

/**
 * Inspect staged files and added diff lines for forbidden paths and secrets.
 * Unstages offending files and throws a redacted error before committing.
 */
export async function inspectStagedSecrets(
  git: SimpleGit,
  stagedFiles: string[],
): Promise<void> {
  const violations: string[] = [];
  const normalizedFiles = stagedFiles.map(normalizePath);

  for (const file of normalizedFiles) {
    const pathViolation = checkForbiddenPath(file);
    if (pathViolation) {
      violations.push(`[forbidden-path] ${file}: ${pathViolation}`);
    }
    if (file === ".claude/settings.json") {
      const content = await git.show([":0:.claude/settings.json"]).catch(() => "");
      if (content) {
        violations.push(...checkClaudeSettings(content));
      }
    }
  }

  if (normalizedFiles.length > 0) {
    const diff = await git
      .raw(["diff", "--cached", "-U0", "--diff-filter=ACMR", "--", ...normalizedFiles])
      .catch(() => "");
    violations.push(...scanUnifiedDiff(diff));
  }

  if (violations.length > 0) {
    await unstageFiles(git, normalizedFiles);
    throw new Error(
      `Secret guard blocked commit:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    );
  }
}
