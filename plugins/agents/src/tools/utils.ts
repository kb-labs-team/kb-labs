import type { ToolRunScope } from '../contracts/tool-pack.js';
/**
 * Shared utilities for agent tool implementations.
 */

import type { ToolContext } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Normalize offset and limit parameters from tool input.
 *
 * Handles NaN, negative values, and enforces configured max/default limits.
 * Previously duplicated in filesystem.ts and search.ts.
 *
 * @example
 * const { offset, limit } = normalizeOffsetLimit(input, {
 *   defaultLimit: FILESYSTEM_CONFIG.defaultLines,
 *   maxLimit: FILESYSTEM_CONFIG.maxLinesPerRead,
 * });
 */
export function normalizeOffsetLimit(
  input: Record<string, unknown>,
  config: { defaultLimit: number; maxLimit: number },
): { offset: number; limit: number } {
  const rawOffset = Number(input.offset);
  const rawLimit = Number(input.limit);

  const offset =
    Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(config.maxLimit, Math.floor(rawLimit))
      : config.defaultLimit;

  return { offset, limit };
}

const PLATFORM_SECRET_ENV_KEYS = new Set([
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_INTERNAL_SECRET',
  'KB_PLATFORM_SOCKET_TOKEN',
  'KB_AUTH_SECRET',
  'KB_PROJECT_RUNTIME_TOKEN',
  'KB_RUNTIME_TOKEN',
  'KB_PLATFORM_SOCKET_PATH',
]);

const DANGEROUS_INJECTION_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'GIT_EXEC_PATH',
  'SHELLOPTS',
  'BASHOPTS',
  'IFS',
]);

/**
 * Strip platform internal secrets and dynamic-loader/shell/Node injection
 * variables before passing env to child processes spawned by agent tools.
 */
export function sanitizeToolEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    const upper = key.toUpperCase();
    if (
      PLATFORM_SECRET_ENV_KEYS.has(upper) ||
      upper.endsWith('_INTERNAL_SECRET') ||
      upper.startsWith('KB_MCP_') ||
      upper.startsWith('SOPS_AGE_KEY') ||
      DANGEROUS_INJECTION_ENV_KEYS.has(upper)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function canonicalizePath(targetPath: string, depth = 0): string {
  if (depth > 16) {
    return targetPath;
  }
  const missingSegments: string[] = [];
  let current = targetPath;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments)
        : real;
    } catch {
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), linkTarget);
          const next = missingSegments.length > 0
            ? path.join(resolvedLink, ...missingSegments)
            : resolvedLink;
          return canonicalizePath(next, depth + 1);
        }
      } catch {
        // Not a symlink (e.g. non-existent path segment); walk up to parent.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return targetPath;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

const SAFE_ENV_FILENAMES = new Set(['.env.example', '.env.sample']);

function normalizeRelativePosix(inputPath: string): string {
  return path.posix.normalize(inputPath.split('\\').join('/')).replace(/^\.\//, '');
}

/**
 * Paths that filesystem write tools must never mutate directly (even outside `auto` mode):
 * git internals (`.git/**`, including `.git/config` `core.fsmonitor` and `.git/hooks/*`),
 * internal agent session state (`.kb/agents/**`), and workspace config (`.kb/kb.config.json`).
 */
export function isHardBlockedWritePath(relativePath: string): boolean {
  const normalized = normalizeRelativePosix(relativePath).toLowerCase();
  if (!normalized || normalized === '.') {
    return false;
  }
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '.git') {
      return true;
    }
    if (seg === '.kb') {
      const next = segments[i + 1];
      if (next === 'agents' || next === 'kb.config.json') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Workspace-relative paths whose silent modification in `auto` mode can lead to
 * code execution (`.git/**`, `.github/workflows/**`), config/state tampering (`.kb/**`),
 * or secret mutation (`.env*` except `.env.example` / `.env.sample`).
 */
export function isSensitiveWritePath(relativePath: string): boolean {
  const normalized = normalizeRelativePosix(relativePath);
  if (!normalized || normalized === '.') {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (lower === '..' || lower.startsWith('../') || path.posix.isAbsolute(lower)) {
    return true;
  }
  const segments = lower.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === '.git' || seg === '.kb') {
      return true;
    }
    if (seg === '.github' && segments[i + 1] === 'workflows') {
      return true;
    }
  }
  const base = segments[segments.length - 1] ?? '';
  if ((base === '.env' || base === '.env*' || base.startsWith('.env.')) && !SAFE_ENV_FILENAMES.has(base)) {
    return true;
  }
  return false;
}

/**
 * Canonicalize a write target relative to `workingDir` when available, resolving
 * symlinks along existing ancestors so symlink escapes and aliases cannot bypass
 * sensitive-path checks.
 */
export function canonicalizeWriteTarget(
  workingDir: string | undefined,
  targetPath: string,
): { relative: string; escapes: boolean } {
  if (!workingDir) {
    const normalized = normalizeRelativePosix(targetPath);
    const escapes =
      normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized);
    return { relative: normalized, escapes };
  }
  let canonicalWorkingDir: string;
  try {
    canonicalWorkingDir = fs.realpathSync(workingDir);
  } catch {
    canonicalWorkingDir = path.resolve(workingDir);
  }
  const resolved = canonicalizePath(path.resolve(canonicalWorkingDir, targetPath));
  const rel = path.relative(canonicalWorkingDir, resolved);
  const escapes = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return { relative: rel.split(path.sep).join('/'), escapes };
}

/**
 * Validate that a file path stays within the working directory.
 *
 * Canonicalizes both `workingDir` and `filePath` (walking up to the nearest
 * existing ancestor for non-existent paths) to prevent symlink-based traversal
 * bypasses. Uses path.relative() which is more robust than startsWith().
 */
export function validatePath(
  workingDir: string,
  filePath: string,
  options?: { blockInternalKbState?: boolean },
): { valid: boolean; resolved: string; error?: string } {
  let canonicalWorkingDir: string;
  try {
    canonicalWorkingDir = fs.realpathSync(workingDir);
  } catch {
    canonicalWorkingDir = path.resolve(workingDir);
  }

  const rawResolved = path.resolve(canonicalWorkingDir, filePath);
  const resolved = canonicalizePath(rawResolved);
  const relative = path.relative(canonicalWorkingDir, resolved);

  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return {
      valid: false,
      resolved,
      error: `PATH_TRAVERSAL_ERROR: Cannot access "${filePath}" - path is outside working directory.

HOW TO FIX: Use paths relative to the working directory. Do not use ".." to navigate above it.
WORKING_DIR: ${workingDir}
ATTEMPTED_PATH: ${resolved}`,
    };
  }

  if (options?.blockInternalKbState) {
    const relPosix = relative.split(path.sep).join('/');
    if (isHardBlockedWritePath(relPosix)) {
      return {
        valid: false,
        resolved,
        error: `PATH_TRAVERSAL_ERROR: Cannot modify protected internal path "${filePath}".`,
      };
    }
  }

  return { valid: true, resolved };
}

/**
 * Suggest a similar directory when the requested one doesn't exist.
 *
 * Handles common agent mistakes like nested paths (e.g. "foo/bar" when "foo-bar/" exists).
 * Returns null if no good suggestion found.
 */
export function suggestDirectory(workingDir: string, requestedDir: string): string | null {
  // Normalize: strip leading ./ and trailing /
  const clean = requestedDir.replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean || clean === '.') {return null;}

  // Only suggest for paths that look like nested mistakes (contain /)
  const parts = clean.split('/');
  if (parts.length < 2) {return null;}

  // Strategy: join first two segments with - instead of /
  // e.g. "kb-labs/agents" → "kb-labs-agents"
  const candidate = `${parts[0]}-${parts[1]}`;
  const rest = parts.slice(2).join('/');
  const fullCandidate = rest ? path.join(candidate, rest) : candidate;
  const resolved = path.resolve(workingDir, fullCandidate);

  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    return fullCandidate;
  }

  return null;
}

/** One revision per workspace path, even when callers change the spelling. */
export function revisionKey(root: string, file: string): string {
  return path.relative(root, path.resolve(root, file));
}

/** A cheap invalidation signal for previously authorized reads, not proof of content. */
export function fileRevision(stats: fs.Stats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':');
}

// Consult only paths authorized by a previous tool, never a path guessed
// from prose. A receipt proves freshness, not the correctness of the result.
export function currentRevision(context: ToolContext, file: string, revisions?: ReadonlyMap<string, string>): boolean {
  const key = revisionKey(context.workingDir, file);
  const observed = revisions?.get(key);
  if (!observed) { return false; }
  try {
    const current = validatePath(context.workingDir, key);
    return current.valid && fileRevision(fs.statSync(current.resolved)) === observed;
  } catch { return false; }
}

/** A write permits the next edit, but never satisfies an inspection. */
export function recordFileWrite(context: ToolContext, file: string, target: string, hash: string, scope?: ToolRunScope): void {
  const key = revisionKey(context.workingDir, file);
  context.filesRead?.add(file);
  (context.filesReadHash ??= new Map()).set(key, hash);
  context.readRevisions?.delete(key);
  const receipts = scope?.writeRevisions ?? (context.writeRevisions ??= new Map());
  receipts.delete(key);
  // A concurrent removal invalidates the receipt, not the completed write.
  try { receipts.set(key, fileRevision(fs.statSync(target))); }
  catch { /* No verifiable output. */ }
}
