import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, win32 } from 'node:path';

function invalidPath(): never {
  throw Object.assign(new Error('Invalid commit path'), {
    statusCode: 400,
    code: 'INVALID_COMMIT_PATH',
    hint: 'Use a relative path inside the selected scope, outside .git.',
  });
}

export function assertRelativePath(value: string): void {
  if (typeof value !== 'string' || !value || value.includes('\0') || isAbsolute(value) || win32.isAbsolute(value)
    || value.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) {
    invalidPath();
  }
}

function checkedRealPath(root: string, candidate: string): string {
  let target: string;
  try {
    target = realpathSync.native(candidate);
  } catch {
    invalidPath();
  }
  if (target !== root) {
    assertRelativePath(relative(root, target));
  }
  return target;
}

export function resolveDirectory(base: string, value: string): string {
  assertRelativePath(value);
  const root = realpathSync.native(base);
  const target = checkedRealPath(root, resolve(root, value));
  if (!statSync(target).isDirectory()) {
    invalidPath();
  }
  return target;
}

/** Deleted files still have a Git diff. Only existing regular files may be read. */
export function resolveDiffFile(scope: string, file: string): string | undefined {
  assertRelativePath(file);
  const root = realpathSync.native(scope);
  const candidate = resolve(root, file);
  let ancestor = candidate;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      invalidPath();
    }
    ancestor = parent;
  }
  const target = checkedRealPath(root, ancestor);
  if (ancestor !== candidate) {
    return undefined;
  }
  if (!statSync(target).isFile()) {
    invalidPath();
  }
  return target;
}
