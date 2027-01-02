/**
 * Security-hardened session workspace file viewer, file index, and multi-runner
 * git diff REST handlers (`S-511.1`, `S-511.2`, `S-511.3`).
 */

import { execFile } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { redactSecrets } from '../../backends/redactor.js';
import { createProjectSessionManager } from '../../core/index.js';
import { countDiffLines, generateUnifiedDiff } from '../../history/index.js';
import { sanitizeToolEnv, validatePath } from '../../tools/utils.js';
import { agentSessionNotFound } from './session-errors.js';
import { validSessionId } from './session-organization-handler.js';

const execFileAsync = promisify(execFile);

export const MAX_FILE_VIEW_BYTES = 500 * 1024;
export const MAX_IMAGE_VIEW_BYTES = 2 * 1024 * 1024;
export const MAX_UNTRACKED_DIFF_BYTES = 200 * 1024;
export const MAX_GIT_DIFF_BYTES = 2 * 1024 * 1024;
export const MAX_GIT_DIFF_FILES = 200;

export const GIT_SAFE_PREFIX = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'diff.external=',
  '-c', 'protocol.ext.allow=never',
] as const;

export interface SessionFileResponse {
  path: string;
  sizeBytes: number;
  isBinary: boolean;
  isImage: boolean;
  mimeType?: string;
  imageDataUrl?: string;
  content: string;
  truncated: boolean;
  lineCount?: number;
  mtimeMs: number;
}

export interface SessionFilesListResponse {
  sessionId: string;
  files: Array<{ path: string }>;
  total: number;
  truncated: boolean;
}

export type GitDiffFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'binary';

export interface SessionGitDiffFileEntry {
  filePath: string;
  status: GitDiffFileStatus;
  added: number;
  removed: number;
  untracked: boolean;
  binary: boolean;
  diff: string;
}

export interface SessionGitDiffResponse {
  sessionId: string;
  available: boolean;
  branch: string | null;
  files: SessionGitDiffFileEntry[];
  diffStats: { files: number; added: number; removed: number };
  truncated: boolean;
}

const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SECRET_BASENAME_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\..*)?$|^credentials\.json$|^service-account.*\.json$|^secrets\.(?:json|ya?ml)$|^\.npmrc$|^\.netrc$|^\.pypirc$|^\.dockercfg$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const SECRET_INFIX_RE = /\.secrets\./i;

export function isSecretWorkspacePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const lower = normalized.toLowerCase();
  const segments = lower.split('/').filter(Boolean);
  if (segments.length === 0) {
    return true;
  }
  const base = segments[segments.length - 1]!;

  if (segments.includes('.git') || segments.includes('.ssh')) {
    return true;
  }
  if (lower === '.docker/config.json' || lower.endsWith('/.docker/config.json')) {
    return true;
  }
  if (lower === '.aws/credentials' || lower.endsWith('/.aws/credentials')) {
    return true;
  }
  if (lower.startsWith('.kb/secrets') || lower.includes('/.kb/secrets')) {
    return true;
  }
  if (base === '.env' || base.startsWith('.env.')) {
    return !ALLOWED_ENV_TEMPLATES.has(base);
  }
  if (SECRET_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base) || SECRET_INFIX_RE.test(base)) {
    return true;
  }
  return false;
}

export function normalizeRelativeInputPath(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PluginError('Query parameter "path" is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'path' });
  }
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0')) {
    throw new PluginError('Invalid file path.', 'KB_RUNTIME_INPUT_INVALID', { field: 'path' });
  }
  if (path.isAbsolute(trimmed) || /^[a-zA-Z]:\//.test(trimmed)) {
    throw new PluginError('Absolute paths are not allowed.', 'KB_RUNTIME_INPUT_INVALID', { field: 'path' });
  }
  const normalized = path.posix.normalize(trimmed).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new PluginError('Path traversal is not allowed.', 'KB_RUNTIME_INPUT_INVALID', { field: 'path' });
  }
  return normalized;
}

function detectSafeRasterImage(ext: string, header: Buffer): string | null {
  const lower = ext.toLowerCase();
  // Explicitly NEVER treat SVG as inline raster image (XSS/script vector).
  if (lower === '.svg' || lower === '.svgz') {
    return null;
  }
  if (lower === '.png' && header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png';
  }
  if ((lower === '.jpg' || lower === '.jpeg') && header.length >= 3 &&
    header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  if (lower === '.gif' && header.length >= 6) {
    const sig = header.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (lower === '.webp' && header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export async function openWorkspaceFileSafely(workingDir: string, relPath: string): Promise<{ handle: fs.FileHandle; stat: Awaited<ReturnType<fs.FileHandle['stat']>> }> {
  if (isSecretWorkspacePath(relPath)) {
    throw new PluginError('Access to sensitive files is forbidden.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
  }
  const loc = validatePath(workingDir, relPath, { blockInternalKbState: true });
  if (!loc.valid) {
    throw new PluginError(loc.error ?? 'Access outside workspace is forbidden.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
  }

  let handle: fs.FileHandle;
  try {
    const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    handle = await fs.open(loc.resolved, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new PluginError('Requested file was not found.', 'KB_RUNTIME_RESOURCE_NOT_FOUND');
    }
    if (code === 'ELOOP' || code === 'EINVAL' || code === 'EACCES' || code === 'EPERM') {
      throw new PluginError('Symlinks and inaccessible files are forbidden.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
    }
    throw err;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new PluginError('Requested path is not a regular file.', 'KB_RUNTIME_INPUT_INVALID', { field: 'path' });
    }
    const realRoot = await fs.realpath(workingDir);
    const realTarget = await fs.realpath(loc.resolved);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new PluginError('Symlink target escapes workspace root.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
    }
    const targetLstat = await fs.lstat(realTarget);
    if (targetLstat.dev !== stat.dev || targetLstat.ino !== stat.ino) {
      throw new PluginError('File changed during open; access denied.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
    }
    return { handle, stat };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function readHandleBounded(handle: fs.FileHandle, maxBytes: number): Promise<{ buffer: Buffer; bytesRead: number }> {
  const buf = Buffer.allocUnsafe(maxBytes);
  let totalRead = 0;
  while (totalRead < maxBytes) {
    const { bytesRead } = await handle.read(buf, totalRead, maxBytes - totalRead, totalRead);
    if (bytesRead === 0) {
      break;
    }
    totalRead += bytesRead;
  }
  return { buffer: buf.subarray(0, totalRead), bytesRead: totalRead };
}

async function walkWorkspaceFallback(rootDir: string, maxFiles = 5000): Promise<string[]> {
  const results: string[] = [];
  const skipDirs = new Set(['.git', 'node_modules', '.kb', 'dist', '.next', 'coverage']);

  async function visit(absDir: string, relPrefix: string): Promise<void> {
    if (results.length >= maxFiles) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) {
          continue;
        }
        await visit(path.join(absDir, entry.name), rel);
      } else if (entry.isFile() && !isSecretWorkspacePath(rel)) {
        results.push(rel);
      }
    }
  }

  await visit(rootDir, '');
  return results;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...GIT_SAFE_PREFIX, ...args], {
    cwd,
    env: sanitizeToolEnv(process.env),
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'utf8',
  });
  return stdout;
}

function parseGitDiffSections(rawDiff: string): SessionGitDiffFileEntry[] {
  if (!rawDiff.trim()) {
    return [];
  }
  const chunks = rawDiff.split(/^(?=diff --git )/m).filter((c) => c.trim().length > 0);
  const entries: SessionGitDiffFileEntry[] = [];

  for (const chunk of chunks) {
    const headerMatch = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(chunk);
    const filePath = headerMatch?.[2] ?? headerMatch?.[1] ?? '';
    if (!filePath || isSecretWorkspacePath(filePath) || filePath.startsWith('.kb/')) {
      continue;
    }
    const isBinary = /^Binary files .+ differ$/m.test(chunk) || /^GIT binary patch$/m.test(chunk);
    const isDeleted = /^deleted file mode /m.test(chunk);
    const isAdded = /^new file mode /m.test(chunk);
    if (isBinary) {
      entries.push({
        filePath,
        status: 'binary',
        added: 0,
        removed: 0,
        untracked: false,
        binary: true,
        diff: '',
      });
      continue;
    }
    const redactedDiff = redactSecrets(chunk);
    const counts = countDiffLines(redactedDiff);
    entries.push({
      filePath,
      status: isAdded ? 'added' : isDeleted ? 'deleted' : 'modified',
      added: counts.added,
      removed: counts.removed,
      untracked: false,
      binary: false,
      diff: redactedDiff,
    });
  }
  return entries;
}

export const sessionFileHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<SessionFileResponse> {
    try {
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      const relPath = normalizeRelativeInputPath((input.query as Record<string, unknown> | undefined)?.path);
      const { handle, stat } = await openWorkspaceFileSafely(workingDir, relPath);
      try {
        const ext = path.posix.extname(relPath);
        const header = await readHandleBounded(handle, 16);
        const mimeType = detectSafeRasterImage(ext, header.buffer);
        if (mimeType) {
          if (stat.size <= MAX_IMAGE_VIEW_BYTES) {
            const full = await readHandleBounded(handle, stat.size);
            return {
              path: relPath,
              sizeBytes: stat.size,
              isBinary: true,
              isImage: true,
              mimeType,
              imageDataUrl: `data:${mimeType};base64,${full.buffer.toString('base64')}`,
              content: '',
              truncated: false,
              mtimeMs: stat.mtimeMs,
            };
          }
          return {
            path: relPath,
            sizeBytes: stat.size,
            isBinary: true,
            isImage: false,
            mimeType,
            content: '',
            truncated: true,
            mtimeMs: stat.mtimeMs,
          };
        }

        const read = await readHandleBounded(handle, MAX_FILE_VIEW_BYTES + 1);
        const isBinary = read.buffer.includes(0);
        if (isBinary) {
          return {
            path: relPath,
            sizeBytes: stat.size,
            isBinary: true,
            isImage: false,
            content: '',
            truncated: false,
            mtimeMs: stat.mtimeMs,
          };
        }
        const truncated = stat.size > MAX_FILE_VIEW_BYTES || read.bytesRead > MAX_FILE_VIEW_BYTES;
        const rawText = read.buffer.subarray(0, MAX_FILE_VIEW_BYTES).toString('utf8');
        const content = redactSecrets(rawText);
        const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
        return {
          path: relPath,
          sizeBytes: stat.size,
          isBinary: false,
          isImage: false,
          content,
          truncated,
          lineCount,
          mtimeMs: stat.mtimeMs,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      rethrowForRest(error);
    }
  },
});

export const sessionFilesListHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<SessionFilesListResponse> {
    try {
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      const query = input.query as Record<string, unknown> | undefined;
      const q = typeof query?.q === 'string' ? query.q.trim().toLowerCase() : '';
      const rawLimit = Number(query?.limit);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 200;

      let allPaths: string[];
      try {
        const stdout = await runGit(workingDir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
        allPaths = stdout.split('\0').filter(Boolean);
      } catch {
        allPaths = await walkWorkspaceFallback(workingDir);
      }

      const filtered = allPaths
        .filter((p) => {
          const norm = p.replace(/\\/g, '/');
          if (norm.startsWith('.kb/') || norm === '.kb' || norm.startsWith('node_modules/') || norm.startsWith('.git/')) {
            return false;
          }
          if (isSecretWorkspacePath(norm)) {
            return false;
          }
          if (q && !norm.toLowerCase().includes(q)) {
            return false;
          }
          return true;
        })
        .sort();

      return {
        sessionId,
        files: filtered.slice(0, limit).map((p) => ({ path: p })),
        total: filtered.length,
        truncated: filtered.length > limit,
      };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});

export const sessionGitDiffHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<SessionGitDiffResponse> {
    try {
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      try {
        const inside = (await runGit(workingDir, ['rev-parse', '--is-inside-work-tree'])).trim();
        if (inside !== 'true') {
          return { sessionId, available: false, branch: null, files: [], diffStats: { files: 0, added: 0, removed: 0 }, truncated: false };
        }
      } catch {
        return { sessionId, available: false, branch: null, files: [], diffStats: { files: 0, added: 0, removed: 0 }, truncated: false };
      }

      let branch: string | null = null;
      try {
        branch = (await runGit(workingDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim() || null;
      } catch {
        branch = null;
      }

      let trackedDiff = '';
      try {
        trackedDiff = await runGit(workingDir, ['diff', '--no-ext-diff', '--no-color', '--no-renames', 'HEAD']);
      } catch {
        try {
          trackedDiff = await runGit(workingDir, ['diff', '--no-ext-diff', '--no-color', '--no-renames']);
        } catch {
          trackedDiff = '';
        }
      }

      const allEntries = parseGitDiffSections(trackedDiff);

      let untrackedPaths: string[] = [];
      try {
        const out = await runGit(workingDir, ['ls-files', '--others', '--exclude-standard', '-z']);
        untrackedPaths = out.split('\0').filter(Boolean);
      } catch {
        untrackedPaths = [];
      }

      let totalBytes = allEntries.reduce((sum, e) => sum + e.diff.length, 0);
      let truncated = false;

      for (const rel of untrackedPaths) {
        if (allEntries.length >= MAX_GIT_DIFF_FILES || totalBytes >= MAX_GIT_DIFF_BYTES) {
          truncated = true;
          break;
        }
        const norm = rel.replace(/\\/g, '/');
        if (norm.startsWith('.kb/') || isSecretWorkspacePath(norm)) {
          continue;
        }
        try {
          const { handle } = await openWorkspaceFileSafely(workingDir, norm);
          try {
            const read = await readHandleBounded(handle, MAX_UNTRACKED_DIFF_BYTES + 1);
            if (read.buffer.includes(0)) {
              allEntries.push({
                filePath: norm,
                status: 'binary',
                added: 0,
                removed: 0,
                untracked: true,
                binary: true,
                diff: '',
              });
              continue;
            }
            const text = redactSecrets(read.buffer.subarray(0, MAX_UNTRACKED_DIFF_BYTES).toString('utf8'));
            const diff = generateUnifiedDiff(norm, null, text);
            const counts = countDiffLines(diff);
            if (read.bytesRead > MAX_UNTRACKED_DIFF_BYTES) {
              truncated = true;
            }
            totalBytes += diff.length;
            allEntries.push({
              filePath: norm,
              status: 'added',
              added: counts.added,
              removed: counts.removed,
              untracked: true,
              binary: false,
              diff,
            });
          } finally {
            await handle.close();
          }
        } catch {
          // Skip unreadable or symlinked untracked files safely.
        }
      }

      let totalAdded = 0;
      let totalRemoved = 0;
      for (const entry of allEntries) {
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      }

      return {
        sessionId,
        available: true,
        branch,
        files: allEntries,
        diffStats: {
          files: allEntries.length,
          added: totalAdded,
          removed: totalRemoved,
        },
        truncated,
      };
    } catch (error) {
      rethrowForRest(error);
    }
  },
});
