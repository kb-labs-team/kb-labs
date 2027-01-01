/**
 * Sandboxed filesystem implementation
 *
 * Security model:
 * - Plugins declare what they WANT in manifest (allow-list)
 * - Platform enforces hardcoded security patterns (deny-list below)
 * - Users can further restrict via kb.config.json (future)
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FSShim, FileStat, DirEntry, MkdirOptions, RmOptions, WriteFileOptions, GlobOptions, PermissionSpec } from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type { BillingContext, QuotaGovernanceEngine } from '@kb-labs/core-platform';
import {
  DEFAULT_FS_MAX_SINGLE_WRITE_BYTES,
  DEFAULT_FS_RUN_WRITE_BYTES,
  enforceByteLimit,
  runWithQuotaReservation,
  type QuotaExecutionHandle,
} from '../platform/quota-binding.js';

/**
 * Patterns that are ALWAYS denied (platform security, not configurable)
 *
 * These are enforced regardless of what plugin requests in manifest.
 * This protects against malicious or buggy plugins.
 */
const HARDCODED_DENIED_PATTERNS = [
  /node_modules/,
  /\.git\//,
  /\.env$/,
  /\.env\./,
  /\.ssh/,
  /\/etc\//,
  /\/usr\//,
  /\.pem$/,
  /\.key$/,
  /\.secret$/,
];

const SENSITIVE_NAME_DENIED_PATTERNS = [
  /credentials/i,
  /password/i,
];

const DOCS_MARKDOWN_EXT_PATTERN = /\.mdx?$/i;

const VAR_PATH_PATTERN = /\/var(?:\/|$)/;

function isWithinPath(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** Resolve existing symlinks in a path while retaining any missing suffix. */
async function realPathForSecurity(filePath: string): Promise<string> {
  let existingPath = filePath;
  const missingSegments: string[] = [];

  while (true) {
    try {
      return path.resolve(await fs.realpath(existingPath), ...missingSegments.reverse());
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }

      const parent = path.dirname(existingPath);
      if (parent === existingPath) {
        return filePath;
      }
      missingSegments.push(path.basename(existingPath));
      existingPath = parent;
    }
  }
}

/**
 * Convert glob pattern to regex
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special chars
    .replace(/\*\*/g, '{{GLOBSTAR}}')     // Temp placeholder for **
    .replace(/\*/g, '[^/]*')              // * matches anything except /
    .replace(/\?/g, '.')                   // ? matches single char
    .replace(/{{GLOBSTAR}}/g, '.*');      // ** matches anything including /
  return new RegExp(`^${escaped}$`);
}

export interface CreateFSShimOptions {
  pluginId: string;
  permissions: PermissionSpec;
  cwd: string;
  outdir?: string;
  strictPermissions?: boolean;
  /** Maximum single write/copy/move size in bytes (defaults to 50 MiB for container/remote). */
  maxSingleWriteBytes?: bigint;
  /** Maximum cumulative bytes written in this execution (`per_execution:<executionId>`). */
  runWriteBytes?: bigint;
  /** Per-execution quota handle bound from trusted `BillingContext`. */
  quotaExecutionHandle?: QuotaExecutionHandle;
  /** Trusted `BillingContext` (used for `platform_system` exemption checks). */
  billing?: BillingContext;
  /** Authoritative quota engine for dynamic SQLite fs.max_single_write_bytes / fs.run_write_bytes policies. */
  quotaEngine?: QuotaGovernanceEngine;
}

/**
 * Check if a path matches a glob pattern (resolved to absolute path)
 */
function matchesGlobPattern(filePath: string, pattern: string, cwd: string): boolean {
  // SPECIAL CASE: ** wildcard means "match everything"
  if (pattern === '**') {
    return true;
  }

  // If pattern doesn't contain glob chars, treat as prefix match
  if (!pattern.includes('*') && !pattern.includes('?')) {
    const resolvedPattern = path.resolve(cwd, pattern);
    return isWithinPath(filePath, resolvedPattern);
  }

  // Convert glob to regex and match
  const resolvedPattern = path.resolve(cwd, pattern);
  const regex = globToRegex(resolvedPattern);
  return regex.test(filePath);
}

/**
 * Create a sandboxed filesystem shim
 */
export function createFSShim(options: CreateFSShimOptions): FSShim {
  const {
    permissions,
    cwd,
    outdir,
    pluginId,
    strictPermissions = false,
    maxSingleWriteBytes,
    runWriteBytes,
    quotaExecutionHandle,
    billing,
    quotaEngine,
  } = options;
  const effectiveBilling = quotaExecutionHandle?.billing ?? billing;
  const enforceDefaultFsLimits =
    strictPermissions || effectiveBilling?.mode === 'secured';
  const effectiveMaxSingleWriteBytes: bigint | undefined =
    maxSingleWriteBytes !== undefined
      ? maxSingleWriteBytes
      : enforceDefaultFsLimits
        ? DEFAULT_FS_MAX_SINGLE_WRITE_BYTES
        : undefined;
  const effectiveRunWriteBytes: bigint | undefined =
    runWriteBytes !== undefined
      ? runWriteBytes
      : quotaExecutionHandle !== undefined && enforceDefaultFsLimits
        ? DEFAULT_FS_RUN_WRITE_BYTES
        : undefined;
  const permissionDetails = (permission: string) => ({ plugin: pluginId, permission });

  function calculateContentBytes(
    content: string | Uint8Array,
    encoding: BufferEncoding = 'utf-8',
  ): bigint {
    if (typeof content === 'string') {
      return BigInt(Buffer.byteLength(content, encoding));
    }
    return BigInt(content.byteLength);
  }

  async function measureExistingFileSize(filePath: string): Promise<bigint> {
    try {
      const stats = await fs.lstat(filePath);
      return stats.isFile() ? BigInt(stats.size) : 0n;
    } catch (error) {
      if (isMissingPathError(error)) {
        return 0n;
      }
      throw error;
    }
  }

  async function measurePathBytes(targetPath: string): Promise<bigint> {
    const stats = await fs.lstat(targetPath);
    if (stats.isSymbolicLink()) {
      return 0n;
    }
    if (stats.isFile()) {
      return BigInt(stats.size);
    }
    if (!stats.isDirectory()) {
      return 0n;
    }
    let total = 0n;
    const entries = await fs.readdir(targetPath);
    for (const entry of entries) {
      total += await measurePathBytes(path.join(targetPath, entry));
    }
    return total;
  }

  async function enforceWriteQuota(singleBytes: bigint, runDeltaBytes: bigint): Promise<void> {
    if (effectiveBilling?.fundingClass === 'platform_system') {
      return;
    }
    if (quotaEngine && effectiveBilling) {
      await quotaEngine.enforceMatchingPerCallLimits({
        billing: effectiveBilling,
        resource: 'runtime.fs',
        metric: 'fs.max_single_write_bytes',
        value: singleBytes,
        ...(effectiveMaxSingleWriteBytes !== undefined
          ? { explicitLimit: effectiveMaxSingleWriteBytes }
          : {}),
        recoveryActions: ['reduce_write_size', 'request_limit_increase'],
      });
    } else if (effectiveMaxSingleWriteBytes !== undefined) {
      enforceByteLimit({
        resource: 'runtime.fs',
        metric: 'fs.max_single_write_bytes',
        bytes: singleBytes,
        limit: effectiveMaxSingleWriteBytes,
        billing: effectiveBilling,
      });
    }
    if (quotaExecutionHandle && effectiveRunWriteBytes !== undefined) {
      quotaExecutionHandle.consumeRunWriteBytes(runDeltaBytes, effectiveRunWriteBytes);
    }
    if (quotaEngine && effectiveBilling && runDeltaBytes > 0n) {
      await runWithQuotaReservation({
        engine: quotaEngine,
        billing: effectiveBilling,
        resource: 'runtime.fs',
        metric: 'fs.run_write_bytes',
        requestedHoldFemto: runDeltaBytes,
        execute: async () => undefined,
      });
    }
  }

  // Store patterns for glob matching (not resolved to absolute paths yet)
  const readablePatterns: string[] = [
    ...(strictPermissions ? [] : ['.']), // trusted/local execution retains cwd access
    ...(permissions.fs?.read ?? []),
  ];

  // Store patterns for writing
  const writablePatterns: string[] = [
    ...(strictPermissions ? [] : [outdir ? path.relative(cwd, path.resolve(outdir)) : '.kb/output']),
    ...(permissions.fs?.write ?? []),
  ];
  let realTempDirPromise: Promise<string> | undefined;

  function getRealTempDir(): Promise<string> {
    realTempDirPromise ??= fs.realpath(os.tmpdir());
    return realTempDirPromise;
  }

  function normalizePath(filePath: string): string {
    return path.normalize(path.resolve(cwd, filePath));
  }

  async function isSafeDocsMarkdownFile(normalizedPath: string, realPath: string): Promise<boolean> {
    if (!DOCS_MARKDOWN_EXT_PATTERN.test(normalizedPath) || !DOCS_MARKDOWN_EXT_PATTERN.test(realPath)) {
      return false;
    }
    const normalizedDocsRoot = path.resolve(cwd, 'docs');
    const realCwd = await realPathForSecurity(cwd);
    const realDocsRoot = path.resolve(realCwd, 'docs');
    return isWithinPath(normalizedPath, normalizedDocsRoot) && isWithinPath(realPath, realDocsRoot);
  }

  async function checkDeniedPatterns(
    normalizedPath: string,
    options?: { allowDocsMarkdownNames?: boolean },
  ): Promise<string> {
    const realPath = await realPathForSecurity(normalizedPath);
    const realTempDir = await getRealTempDir();
    const macUserTempDir = process.platform === 'darwin' &&
      realTempDir.includes(`${path.sep}var${path.sep}folders${path.sep}`);
    const isInsideMacUserTemp = macUserTempDir && isWithinPath(realPath, realTempDir);

    // Check hardcoded security patterns (platform-level, not configurable)
    for (const pattern of HARDCODED_DENIED_PATTERNS) {
      if (pattern.test(normalizedPath) || pattern.test(realPath)) {
        throw new PermissionError('Access denied: path matches security pattern', permissionDetails('fs.access'));
      }
    }

    const exemptDocsMarkdown =
      options?.allowDocsMarkdownNames === true &&
      await isSafeDocsMarkdownFile(normalizedPath, realPath);
    if (!exemptDocsMarkdown) {
      for (const pattern of SENSITIVE_NAME_DENIED_PATTERNS) {
        if (pattern.test(normalizedPath) || pattern.test(realPath)) {
          throw new PermissionError('Access denied: path matches security pattern', permissionDetails('fs.access'));
        }
      }
    }

    if (!isInsideMacUserTemp && (VAR_PATH_PATTERN.test(normalizedPath) || VAR_PATH_PATTERN.test(realPath))) {
      throw new PermissionError('Access denied: path matches security pattern', permissionDetails('fs.access'));
    }

    return realPath;
  }

  async function checkReadPermission(filePath: string): Promise<string> {
    const normalized = normalizePath(filePath);
    const realPath = await checkDeniedPatterns(normalized, { allowDocsMarkdownNames: true });
    const realCwd = await realPathForSecurity(cwd);

    const isAllowed = readablePatterns.some(pattern =>
      matchesGlobPattern(realPath, pattern, realCwd)
    );

    if (!isAllowed) {
      throw new PermissionError('Read access denied', permissionDetails('fs.read'));
    }

    return normalized;
  }

  async function canTraverseGlobDirectory(dirPath: string): Promise<boolean> {
    const normalized = normalizePath(dirPath);
    const realDir = await checkDeniedPatterns(normalized, { allowDocsMarkdownNames: true });
    const realCwd = await realPathForSecurity(cwd);

    return readablePatterns.some((pattern) => {
      if (matchesGlobPattern(realDir, pattern, realCwd)) {
        return true;
      }
      const wildcardIdx = pattern.search(/[*?]/);
      const staticPrefix = wildcardIdx === -1
        ? pattern
        : pattern.slice(0, wildcardIdx).replace(/\/+$/, '');
      const resolvedBase = staticPrefix ? path.resolve(realCwd, staticPrefix) : realCwd;
      return isWithinPath(resolvedBase, realDir) || isWithinPath(realDir, resolvedBase);
    });
  }

  async function checkWritePermission(filePath: string): Promise<string> {
    const normalized = normalizePath(filePath);
    const realPath = await checkDeniedPatterns(normalized);
    const realCwd = await realPathForSecurity(cwd);

    const isAllowed = writablePatterns.some(pattern =>
      matchesGlobPattern(realPath, pattern, realCwd)
    );

    if (!isAllowed) {
      throw new PermissionError('Write access denied', permissionDetails('fs.write'));
    }

    return normalized;
  }

  return {
    async readFile(filePath: string, encoding: BufferEncoding = 'utf-8'): Promise<string> {
      const resolved = await checkReadPermission(filePath);
      return fs.readFile(resolved, encoding);
    },

    async readFileBuffer(filePath: string): Promise<Uint8Array> {
      const resolved = await checkReadPermission(filePath);
      const buffer = await fs.readFile(resolved);
      return new Uint8Array(buffer);
    },

    async writeFile(
      filePath: string,
      content: string | Uint8Array,
      options?: WriteFileOptions
    ): Promise<void> {
      // Security denied-pattern checks MUST execute before quota checks.
      const resolved = await checkWritePermission(filePath);

      const encoding: BufferEncoding = options?.encoding ?? 'utf-8';
      const deltaBytes = calculateContentBytes(content, encoding);
      const singleWriteBytes = options?.append
        ? (await measureExistingFileSize(resolved)) + deltaBytes
        : deltaBytes;
      await enforceWriteQuota(singleWriteBytes, deltaBytes);

      // Ensure parent directory exists
      await fs.mkdir(path.dirname(resolved), { recursive: true });

      const writeOptions: { encoding?: BufferEncoding; flag?: string } = {
        encoding,
      };

      if (options?.append) {
        writeOptions.flag = 'a';
      }

      await fs.writeFile(resolved, content, writeOptions);
    },

    async readdir(dirPath: string): Promise<string[]> {
      const resolved = await checkReadPermission(dirPath);
      return fs.readdir(resolved);
    },

    async readdirWithStats(dirPath: string): Promise<DirEntry[]> {
      const resolved = await checkReadPermission(dirPath);
      const entries = await fs.readdir(resolved, { withFileTypes: true });

      return entries.map(entry => ({
        name: entry.name,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
      }));
    },

    async stat(filePath: string): Promise<FileStat> {
      const resolved = await checkReadPermission(filePath);
      const stats = await fs.stat(resolved);

      return {
        isFile: () => stats.isFile(),
        isDirectory: () => stats.isDirectory(),
        size: stats.size,
        mtime: stats.mtimeMs,
        ctime: stats.ctimeMs,
      };
    },

    async exists(filePath: string): Promise<boolean> {
      try {
        const resolved = await checkReadPermission(filePath);
        await fs.access(resolved);
        return true;
      } catch {
        return false;
      }
    },

    async mkdir(dirPath: string, options?: MkdirOptions): Promise<void> {
      const resolved = await checkWritePermission(dirPath);
      await fs.mkdir(resolved, { recursive: options?.recursive ?? false });
    },

    async rm(filePath: string, options?: RmOptions): Promise<void> {
      const resolved = await checkWritePermission(filePath);
      await fs.rm(resolved, {
        recursive: options?.recursive ?? false,
        force: options?.force ?? false,
      });
    },

    async copy(src: string, dest: string): Promise<void> {
      // Security denied-pattern checks MUST execute before quota checks.
      const resolvedSrc = await checkReadPermission(src);
      const resolvedDest = await checkWritePermission(dest);

      const bytes = await measurePathBytes(resolvedSrc);
      await enforceWriteQuota(bytes, bytes);

      // Ensure parent directory exists
      await fs.mkdir(path.dirname(resolvedDest), { recursive: true });
      await fs.cp(resolvedSrc, resolvedDest, {
        recursive: true,
        filter: async (sourceItem, destItem) => {
          await checkReadPermission(sourceItem);
          await checkWritePermission(destItem);
          return true;
        },
      });
    },

    async move(src: string, dest: string): Promise<void> {
      // Security denied-pattern checks MUST execute before quota checks.
      const resolvedSrc = await checkWritePermission(src); // Need write to delete source
      const resolvedDest = await checkWritePermission(dest);

      const bytes = await measurePathBytes(resolvedSrc);
      await enforceWriteQuota(bytes, bytes);

      // Ensure parent directory exists
      await fs.mkdir(path.dirname(resolvedDest), { recursive: true });
      await fs.rename(resolvedSrc, resolvedDest);
    },

    async glob(pattern: string, options?: GlobOptions): Promise<string[]> {
      // Use node:fs to implement simple glob
      const searchCwd = options?.cwd ? path.resolve(cwd, options.cwd) : cwd;
      const ignorePatterns = options?.ignore ?? [];

      // Simple recursive file walker
      const matches: string[] = [];

      async function walk(dir: string): Promise<void> {
        // Check read/traversal permission for directory
        try {
          if (!(await canTraverseGlobDirectory(dir))) {
            return;
          }
        } catch {
          return; // Skip directories we can't read
        }

        const entries = await fs.readdir(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const relativePath = path.relative(searchCwd, fullPath);

          // Skip ignored patterns
          if (ignorePatterns.some((ignore: string) => matchesGlobPattern(fullPath, ignore, searchCwd))) {
            continue;
          }

          if (entry.isDirectory()) {
            await walk(fullPath);
          } else if (entry.isFile() && matchesGlobPattern(fullPath, pattern, searchCwd)) {
            // Check if file is readable and does not match denied patterns
            try {
              await checkReadPermission(fullPath);
            } catch {
              continue;
            }
            matches.push(options?.absolute ? fullPath : relativePath);
          }
        }
      }

      await walk(searchCwd);
      return matches;
    },

    resolve(filePath: string): string {
      return path.resolve(cwd, filePath);
    },

    relative(filePath: string): string {
      return path.relative(cwd, filePath);
    },

    join(...segments: string[]): string {
      return path.join(...segments);
    },

    dirname(filePath: string): string {
      return path.dirname(filePath);
    },

    basename(filePath: string, ext?: string): string {
      return path.basename(filePath, ext);
    },

    extname(filePath: string): string {
      return path.extname(filePath);
    },
  };
}
