import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import { createProjectSessionManager } from '../../core/index.js';
import { ChangeStore, generateUnifiedDiff, countDiffLines, type FileChange } from '../../history/index.js';
import { validatePath } from '../../tools/utils.js';
import { agentSessionNotFound } from './session-errors.js';
import { validSessionId } from './session-organization-handler.js';

export type NetDiffStatus = 'modified' | 'added' | 'deleted' | 'reverted' | 'conflict' | 'binary';

export interface NetDiffFileEntry {
  filePath: string;
  status: NetDiffStatus;
  added: number;
  removed: number;
  editCount: number;
  reverted: boolean;
  deletedAndRecreated: boolean;
  conflict: boolean;
  binary: boolean;
  diff: string;
}

export interface SessionNetDiffResponse {
  sessionId: string;
  files: NetDiffFileEntry[];
  revertedFiles: NetDiffFileEntry[];
  diffStats: { files: number; added: number; removed: number };
}

function isBinaryContent(content: string): boolean {
  return content.includes('\0');
}

export function computeSessionNetDiff(
  changes: readonly FileChange[],
  currentDiskContents: ReadonlyMap<string, { exists: boolean; content?: string; isBinary?: boolean }>,
): Omit<SessionNetDiffResponse, 'sessionId'> {
  const byFile = new Map<string, FileChange[]>();
  for (const change of changes) {
    const list = byFile.get(change.filePath) ?? [];
    list.push(change);
    byFile.set(change.filePath, list);
  }

  const files: NetDiffFileEntry[] = [];
  const revertedFiles: NetDiffFileEntry[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const [filePath, list] of byFile.entries()) {
    const ordered = [...list].sort((a, b) => a.timestamp - b.timestamp);
    const first = ordered[0]!;
    const last = ordered[ordered.length - 1]!;
    const initialExists = Boolean(first.before);
    const initialContent = first.before?.content ?? '';
    const finalExists = last.operation !== 'delete';
    const finalContent = finalExists ? (last.after?.content ?? '') : '';

    const hadDelete = ordered.some((c) => c.operation === 'delete');
    const deletedAndRecreated = hadDelete && finalExists;
    const binary = isBinaryContent(initialContent) || isBinaryContent(finalContent)
      || currentDiskContents.get(filePath)?.isBinary === true;

    const disk = currentDiskContents.get(filePath);
    const conflict = Boolean(
      disk && (
        disk.exists !== finalExists
        || (finalExists && disk.exists && !binary && disk.content !== undefined && disk.content !== finalContent)
      ),
    );

    if (initialExists === finalExists && initialContent === finalContent && !conflict) {
      revertedFiles.push({
        filePath,
        status: 'reverted',
        added: 0,
        removed: 0,
        editCount: ordered.length,
        reverted: true,
        deletedAndRecreated,
        conflict: false,
        binary,
        diff: '',
      });
      continue;
    }

    if (binary) {
      files.push({
        filePath,
        status: conflict ? 'conflict' : 'binary',
        added: 0,
        removed: 0,
        editCount: ordered.length,
        reverted: false,
        deletedAndRecreated,
        conflict,
        binary: true,
        diff: '',
      });
      continue;
    }

    const diff = generateUnifiedDiff(filePath, initialExists ? initialContent : null, finalExists ? finalContent : null);
    const counts = countDiffLines(diff);
    const status: NetDiffStatus = conflict
      ? 'conflict'
      : !initialExists && finalExists
        ? 'added'
        : initialExists && !finalExists
          ? 'deleted'
          : 'modified';

    totalAdded += counts.added;
    totalRemoved += counts.removed;
    files.push({
      filePath,
      status,
      added: counts.added,
      removed: counts.removed,
      editCount: ordered.length,
      reverted: false,
      deletedAndRecreated,
      conflict,
      binary: false,
      diff,
    });
  }

  return {
    files,
    revertedFiles,
    diffStats: {
      files: files.length,
      added: totalAdded,
      removed: totalRemoved,
    },
  };
}

/**
 * GET /sessions/:sessionId/net-diff (`S-494.1–3`).
 * Keeps existing GET /sessions/:sessionId/changes strictly intact as per-turn history.
 */
export const sessionNetDiffHandler = defineHandler({
  async execute(ctx: PluginContextV3, input: RestInput): Promise<SessionNetDiffResponse> {
    try {
      const sessionId = validSessionId((input.params as Record<string, unknown> | undefined)?.sessionId);
      const sessionManager = createProjectSessionManager(ctx);
      const session = await sessionManager.loadSession(sessionId);
      if (!session) {
        throw agentSessionNotFound(sessionId);
      }

      const workingDir = session.workingDir || ctx.cwd;
      const store = new ChangeStore(workingDir);
      const changes = await store.listSession(sessionId);

      const diskMap = new Map<string, { exists: boolean; content?: string; isBinary?: boolean }>();
      const uniquePaths = [...new Set(changes.map((c) => c.filePath))];
      await Promise.all(uniquePaths.map(async (relPath) => {
        const loc = validatePath(workingDir, relPath, { blockInternalKbState: true });
        if (!loc.valid) { return; }
        try {
          const stat = await fs.lstat(loc.resolved);
          if (!stat.isFile()) { return; }
          const buf = await fs.readFile(loc.resolved);
          const isBin = buf.includes(0);
          diskMap.set(relPath, {
            exists: true,
            isBinary: isBin,
            ...(isBin ? {} : { content: buf.toString('utf8') }),
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            diskMap.set(relPath, { exists: false });
          }
        }
      }));

      return {
        sessionId,
        ...computeSessionNetDiff(changes, diskMap),
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default sessionNetDiffHandler;
