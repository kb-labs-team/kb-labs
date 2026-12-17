import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export function projectPath(root: string, path: string, createParents = false): string {
  if (!root || !path || isAbsolute(path) || path.split(/[\\/]/).some(part => part === '..' || part === '.')) {
    throw new Error('Provide a project-relative path.');
  }
  const base = realpathSync(root);
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) { throw new Error('Path is outside the project.'); }
  const parts = rel.split(sep);
  let current = base;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    if (existsSync(current) || (() => { try { return lstatSync(current).isSymbolicLink(); } catch { return false; } })()) {
      if (lstatSync(current).isSymbolicLink()) { throw new Error('Symbolic links are not allowed for project settings.'); }
      if (i < parts.length - 1 && !lstatSync(current).isDirectory()) { throw new Error('Expected a directory.'); }
    } else if (createParents && i < parts.length - 1) {
      mkdirSync(current);
    }
  }
  return target;
}
