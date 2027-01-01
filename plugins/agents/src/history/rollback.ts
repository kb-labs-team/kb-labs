import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { validatePath } from '../tools/utils.js';
import type { FileChange } from './types.js';

export interface RollbackConflict {
  filePath: string;
  changeId: string;
  reason: string;
}

export async function rollbackChanges(
  workingDir: string, changes: readonly FileChange[],
): Promise<{ rolledBack: number; errors: string[] }> {
  const { rolledBack, conflicts } = await restoreChanges(workingDir, changes);
  return { rolledBack, errors: conflicts.map(({ filePath, reason }) => `${filePath}: ${reason}`) };
}

/** Restore snapshots from chronological ChangeStore results, newest first. */
export async function restoreChanges(
  workingDir: string,
  changes: readonly FileChange[],
  { selectedIds, skipConflicts = false }: { selectedIds?: ReadonlySet<string>; skipConflicts?: boolean } = {},
): Promise<{ rolledBack: number; conflicts: RollbackConflict[] }> {
  const conflicts: RollbackConflict[] = [];
  const blockedFiles = new Set<string>();
  const unselectedAuthors = new Map<string, Set<string>>();
  let rolledBack = 0;

  for (const change of [...changes].reverse()) {
    const selected = !selectedIds || selectedIds.has(change.id);
    if (!selected && skipConflicts) { continue; }

    const location = validatePath(workingDir, change.filePath, { blockInternalKbState: true });
    const laterAuthors = unselectedAuthors.get(location.resolved);
    if (!selected) {
      if (location.valid) {
        const authors = laterAuthors ?? new Set<string>();
        authors.add(change.agentId);
        unselectedAuthors.set(location.resolved, authors);
      }
      continue;
    }

    try {
      if (!location.valid) { throw new Error(location.error); }
      if (laterAuthors) {
        throw new Error(`File was modified after this change by: ${[...laterAuthors].join(', ')}. Use skipConflicts: true to force.`);
      }
      if (blockedFiles.has(location.resolved)) { throw new Error('A newer change to this file could not be rolled back.'); }
      await restore(location.resolved, change, skipConflicts);
      rolledBack++;
    } catch (error) {
      if (!skipConflicts) { blockedFiles.add(location.resolved); }
      conflicts.push({
        filePath: change.filePath,
        changeId: change.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { rolledBack, conflicts };
}

async function restore(filePath: string, change: FileChange, skipConflicts: boolean): Promise<void> {
  const current = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') { return undefined; }
    throw error;
  });
  if (!skipConflicts) {
    const conflict = 'The file changed after the recorded edit. Review the current file before retrying rollback.';
    if (change.operation === 'delete') {
      if (current) { throw new Error(conflict); }
    } else if (current) {
      if (!current.isFile() || !(await fs.readFile(filePath)).equals(Buffer.from(change.after.content))) {
        throw new Error(conflict);
      }
    } else if (change.before) {
      throw new Error(conflict);
    }
  }

  if (change.before) {
    if (current && !current.isFile()) { throw new Error('Cannot restore a snapshot over a non-regular file.'); }
    if (!current) { await fs.mkdir(dirname(filePath), { recursive: true }); }
    await fs.writeFile(filePath, change.before.content, { encoding: 'utf8', flag: current ? 'w' : 'wx' });
  } else if (current) {
    await fs.unlink(filePath);
  }
}
