/**
 * Shared utilities for agent tool implementations.
 */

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

function canonicalizePath(targetPath: string): string {
  const missingSegments: string[] = [];
  let current = targetPath;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments)
        : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return targetPath;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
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
    const relPosixLower = relative.split(path.sep).join('/').toLowerCase();
    if (
      relPosixLower === '.kb/agents'
      || relPosixLower.startsWith('.kb/agents/')
      || relPosixLower === '.kb/kb.config.json'
      || relPosixLower === '.git/hooks'
      || relPosixLower.startsWith('.git/hooks/')
    ) {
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
