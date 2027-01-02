/**
 * Safe `@`-mention listing & structured `contextRefs` resolution (`S-509.2`).
 *
 * Reuses `openWorkspaceFileSafely`, `normalizeRelativeInputPath`,
 * `isSecretWorkspacePath`, and `GIT_SAFE_PREFIX` from `session-workspace-files-handler.ts`.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type {
  AgentContextRef,
  WorkspaceMentionItem,
  WorkspaceMentionsResponse,
} from '../../contracts/index.js';
import { redactSecrets } from '../../backends/redactor.js';
import { sanitizeToolEnv, validatePath } from '../../tools/utils.js';
import { getAgentWorkspace } from '../../workspace/agent-workspace.js';
import { assertAgentCapability } from './operator-gate.js';
import { assertSessionAccess } from './session-access.js';
import {
  GIT_SAFE_PREFIX,
  isSecretWorkspacePath,
  normalizeRelativeInputPath,
  openWorkspaceFileSafely,
} from './session-workspace-files-handler.js';
import { validSessionId } from './session-organization-handler.js';

const execFileAsync = promisify(execFile);

export const MAX_MENTION_RESULTS = 25;
export const MAX_CONTEXT_REFS = 10;
export const MAX_CONTEXT_REF_BYTES = 32 * 1024;
export const MAX_TOTAL_CONTEXT_BYTES = 96 * 1024;
const MAX_FALLBACK_WALK_FILES = 1500;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.kb', '.next', 'coverage']);

function isInternalKbPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return norm === '.kb' || norm.startsWith('.kb/') || norm.includes('/.kb/');
}

function filterSecretGitDiff(rawDiff: string): string {
  if (!rawDiff.trim()) {
    return '';
  }
  const chunks = rawDiff.split(/^(?=diff --git )/m).filter((chunk) => chunk.trim().length > 0);
  const safeChunks: string[] = [];
  for (const chunk of chunks) {
    const header = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(chunk);
    if (!header) {
      continue;
    }
    const oldPath = header[1]!;
    const newPath = header[2]!;
    if (
      isSecretWorkspacePath(oldPath)
      || isSecretWorkspacePath(newPath)
      || isInternalKbPath(oldPath)
      || isInternalKbPath(newPath)
    ) {
      continue;
    }
    safeChunks.push(chunk);
  }
  return safeChunks.join('\n');
}

async function listSafeWorkspacePaths(workingDir: string): Promise<string[]> {
  try {
    const out = await execFileAsync(
      'git',
      [...GIT_SAFE_PREFIX, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { cwd: workingDir, timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: sanitizeToolEnv(process.env) },
    );
    const candidates = out.stdout
      .split('\0')
      .map((entry) => entry.replace(/\\/g, '/').trim())
      .filter((entry) => entry.length > 0 && !isInternalKbPath(entry) && !isSecretWorkspacePath(entry));
    if (candidates.length > 0) {
      const realFiles: string[] = [];
      for (const rel of candidates) {
        try {
          const stat = await fs.lstat(path.join(workingDir, rel));
          if (stat.isSymbolicLink() || !stat.isFile()) {
            continue;
          }
          realFiles.push(rel);
        } catch {
          // Ignore deleted or inaccessible entries.
        }
      }
      return realFiles;
    }
  } catch {
    // Non-git directory: fall back to bounded directory walk.
  }

  const collected: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (collected.length >= MAX_FALLBACK_WALK_FILES) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (collected.length >= MAX_FALLBACK_WALK_FILES) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        await walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && !isInternalKbPath(rel) && !isSecretWorkspacePath(rel)) {
        collected.push(rel);
      }
    }
  };
  await walk(workingDir, '');
  return collected;
}

function rankMatch(candidate: string, query: string): number {
  if (!query) {
    return 100;
  }
  const lower = candidate.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === query || lower === query) {
    return 0;
  }
  if (base.startsWith(query)) {
    return 1;
  }
  if (lower.startsWith(query)) {
    return 2;
  }
  if (base.includes(query)) {
    return 3;
  }
  if (lower.includes(query)) {
    return 4;
  }
  return -1;
}

/**
 * GET /workspace/mentions?q=<query>&sessionId=<optional>
 */
export const workspaceMentionsHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, { q?: string; sessionId?: string }>,
  ): Promise<WorkspaceMentionsResponse> {
    try {
      assertAgentCapability(ctx, 'read');
      const query = (input.query ?? {}) as { q?: string; sessionId?: string };
      const rawQ = typeof query.q === 'string' ? query.q.trim().slice(0, 200).toLowerCase() : '';
      let workingDir = ctx.cwd;
      if (query.sessionId !== undefined && query.sessionId !== '') {
        const sessionId = validSessionId(query.sessionId);
        const { session } = await assertSessionAccess(ctx, sessionId, {
          capability: 'read',
          allowAutomation: true,
          actionLabel: 'inspect files for this session',
        });
        if (session.workspaceOwnerRunId) {
          const ws = await getAgentWorkspace(session.workspaceOwnerRunId, ctx.cwd, sessionId);
          if (ws?.rootPath) {
            workingDir = ws.rootPath;
          } else {
            workingDir = session.workingDir || ctx.cwd;
          }
        } else {
          workingDir = session.workingDir || ctx.cwd;
        }
      }

      const files = await listSafeWorkspacePaths(workingDir);
      const folderSet = new Set<string>();
      for (const file of files) {
        let idx = file.indexOf('/');
        while (idx > 0) {
          const folder = file.slice(0, idx);
          if (!isInternalKbPath(folder) && !isSecretWorkspacePath(folder)) {
            folderSet.add(folder);
          }
          idx = file.indexOf('/', idx + 1);
        }
      }

      const gitItems: WorkspaceMentionItem[] = [
        { kind: 'git', value: 'diff', label: 'git:diff', description: 'Current working-tree git diff' },
        { kind: 'git', value: 'branch', label: 'git:branch', description: 'Current git branch and status' },
      ];

      const scored: Array<{ score: number; item: WorkspaceMentionItem }> = [];
      for (const item of gitItems) {
        const labelRank = rankMatch(item.label, rawQ);
        const valueRank = rankMatch(item.value, rawQ);
        const score = Math.min(labelRank >= 0 ? labelRank : 999, valueRank >= 0 ? valueRank : 999);
        if (!rawQ || score < 999) {
          scored.push({ score: rawQ ? score : 5, item });
        }
      }
      for (const file of files) {
        const score = rankMatch(file, rawQ);
        if (score >= 0) {
          scored.push({ score: score + 10, item: { kind: 'file', value: file, label: file } });
        }
      }
      for (const folder of folderSet) {
        const score = rankMatch(folder, rawQ);
        if (score >= 0) {
          scored.push({ score: score + 15, item: { kind: 'folder', value: folder, label: `${folder}/` } });
        }
      }

      scored.sort((a, b) => a.score - b.score || a.item.label.localeCompare(b.item.label));
      const truncated = scored.length > MAX_MENTION_RESULTS;
      return {
        items: scored.slice(0, MAX_MENTION_RESULTS).map((entry) => entry.item),
        truncated,
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export interface ResolvedContextRefs {
  refs: AgentContextRef[];
  promptBlock: string;
}

/**
 * Validate and resolve structured `contextRefs` with strict security checks:
 * - max 10 refs, 32 KB per ref, 96 KB total
 * - `openWorkspaceFileSafely` for `file` refs (`isSecretWorkspacePath` + `O_NOFOLLOW` + realpath)
 * - safe directory listing for `folder` refs
 * - `GIT_SAFE_PREFIX` + `--no-color` + secret-chunk filtering for `git:diff`
 * - `redactSecrets()` applied to every resolved snippet
 */
export async function resolveContextRefsForRun(
  workingDir: string,
  rawRefs: AgentContextRef[] | undefined,
): Promise<ResolvedContextRefs> {
  if (!rawRefs || rawRefs.length === 0) {
    return { refs: [], promptBlock: '' };
  }
  if (!Array.isArray(rawRefs)) {
    throw new PluginError('contextRefs must be an array.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contextRefs' });
  }
  if (rawRefs.length > MAX_CONTEXT_REFS) {
    throw new PluginError(
      `At most ${MAX_CONTEXT_REFS} context references are allowed per turn.`,
      'KB_RUNTIME_INPUT_INVALID',
      { field: 'contextRefs' },
    );
  }

  const normalizedRefs: AgentContextRef[] = [];
  const sections: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  const appendSection = (header: string, rawBody: string): void => {
    const remaining = MAX_TOTAL_CONTEXT_BYTES - totalBytes;
    if (remaining <= 0) {
      return;
    }
    const redacted = redactSecrets(rawBody);
    const maxLen = Math.min(MAX_CONTEXT_REF_BYTES, remaining);
    const bodyBuf = Buffer.from(redacted, 'utf8');
    const truncated = bodyBuf.length > maxLen;
    const clipped = truncated ? bodyBuf.subarray(0, maxLen).toString('utf8') + '\n...[truncated]' : redacted;
    totalBytes += Math.min(bodyBuf.length, maxLen);
    sections.push(`${header}\n${clipped}`);
  };

  for (const ref of rawRefs) {
    if (!ref || typeof ref !== 'object' || typeof ref.value !== 'string') {
      throw new PluginError('Invalid context reference.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contextRefs' });
    }
    if (ref.kind !== 'file' && ref.kind !== 'folder' && ref.kind !== 'git') {
      throw new PluginError('Unsupported context reference kind.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contextRefs' });
    }

    const dedupeKey = `${ref.kind}:${ref.value}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    if (ref.kind === 'file') {
      const relPath = normalizeRelativeInputPath(ref.value);
      const { handle, stat } = await openWorkspaceFileSafely(workingDir, relPath);
      try {
        const fileSize = Number((stat ?? (await handle.stat())).size);
        const readBytes = Math.min(fileSize, MAX_CONTEXT_REF_BYTES);
        const buf = Buffer.alloc(readBytes);
        await handle.read(buf, 0, readBytes, 0);
        if (buf.includes(0x00)) {
          appendSection(`@file:${relPath}`, `[binary file, ${fileSize} bytes]`);
        } else {
          appendSection(`@file:${relPath}${fileSize > MAX_CONTEXT_REF_BYTES ? ' (truncated)' : ''}`, buf.toString('utf8'));
        }
      } finally {
        await handle.close();
      }
      normalizedRefs.push({ kind: 'file', value: relPath, ...(ref.label ? { label: ref.label.slice(0, 120) } : {}) });
    } else if (ref.kind === 'folder') {
      const relPath = normalizeRelativeInputPath(ref.value);
      if (isInternalKbPath(relPath) || isSecretWorkspacePath(relPath)) {
        throw new PluginError('Access to sensitive folders is forbidden.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
      }
      const loc = validatePath(workingDir, relPath, { blockInternalKbState: true });
      if (!loc.valid) {
        throw new PluginError(loc.error ?? 'Access outside workspace is forbidden.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
      }
      const realRoot = await fs.realpath(workingDir);
      const realTarget = await fs.realpath(loc.resolved);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        throw new PluginError('Symlink target escapes workspace root.', 'KB_AUTH_FORBIDDEN', { permission: 'workspace:file:read' });
      }
      const dirEntries = await fs.readdir(realTarget, { withFileTypes: true });
      const listing = dirEntries
        .filter((entry) => !entry.isSymbolicLink() && !isInternalKbPath(`${relPath}/${entry.name}`) && !isSecretWorkspacePath(`${relPath}/${entry.name}`))
        .slice(0, 200)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
        .join('\n');
      appendSection(`@folder:${relPath}/`, listing || '(empty)');
      normalizedRefs.push({ kind: 'folder', value: relPath, ...(ref.label ? { label: ref.label.slice(0, 120) } : {}) });
    } else {
      const value = ref.value.trim();
      if (value !== 'diff' && value !== 'branch') {
        throw new PluginError('Unsupported git context reference. Use "diff" or "branch".', 'KB_RUNTIME_INPUT_INVALID', { field: 'contextRefs' });
      }
      try {
        if (value === 'diff') {
          const out = await execFileAsync(
            'git',
            [...GIT_SAFE_PREFIX, 'diff', '--no-color', '--no-ext-diff', '--'],
            { cwd: workingDir, timeout: 5000, maxBuffer: 2 * 1024 * 1024, env: sanitizeToolEnv(process.env) },
          );
          const safeDiff = filterSecretGitDiff(out.stdout);
          appendSection('@git:diff', safeDiff || '(no non-sensitive working-tree changes)');
        } else {
          const [branchOut, statusOut] = await Promise.all([
            execFileAsync('git', [...GIT_SAFE_PREFIX, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workingDir, timeout: 3000, env: sanitizeToolEnv(process.env) }),
            execFileAsync('git', [...GIT_SAFE_PREFIX, 'status', '--short'], { cwd: workingDir, timeout: 3000, env: sanitizeToolEnv(process.env) }),
          ]);
          const safeStatus = statusOut.stdout
            .split('\n')
            .filter((line) => {
              const trimmed = line.trim();
              if (!trimmed) { return false; }
              const filePart = trimmed.slice(2).trim();
              const paths = filePart.split(' -> ').map((p) => p.trim().replace(/^"(.*)"$/, '$1'));
              return paths.every((p) => p.length > 0 && !isInternalKbPath(p) && !isSecretWorkspacePath(p));
            })
            .join('\n');
          appendSection('@git:branch', `Branch: ${branchOut.stdout.trim()}\n${safeStatus || '(clean)'}`);
        }
      } catch {
        appendSection(`@git:${value}`, '(git information unavailable)');
      }
      normalizedRefs.push({ kind: 'git', value, ...(ref.label ? { label: ref.label.slice(0, 120) } : {}) });
    }
  }

  return {
    refs: normalizedRefs,
    promptBlock: sections.join('\n\n'),
  };
}

export default workspaceMentionsHandler;
