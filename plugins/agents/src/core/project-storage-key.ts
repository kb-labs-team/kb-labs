import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export const DEFAULT_PROJECT_KEY = '_default';

// normalizeExecutionScope supplies _platform when the host has no project.
export function registeredProjectId(value?: string): string | undefined {
  const id = value?.trim();
  return !id || id === DEFAULT_PROJECT_KEY || id === '_platform' ? undefined : id;
}

/** Registered IDs travel with a project. A local checkout has no portable
 * identity. Never hydrate it from another checkout's unscoped legacy rows. */
export function projectStorageKey(root: string, projectId?: string): string {
  const registered = registeredProjectId(projectId);
  if (registered) { return registered; }
  let directory: string;
  try { directory = realpathSync(root); }
  catch { directory = resolve(root); }
  return 'local:' + createHash('sha256').update(directory).digest('hex');
}
