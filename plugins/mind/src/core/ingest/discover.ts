/**
 * Adaptive source-file discovery via `globby` over the real filesystem.
 *
 * Reads the repo relative to `cwd` — NOT the platform `storage` adapter, which
 * is a blob store that recurses into node_modules and chokes on pnpm symlink
 * chains. Symlinks are not followed and dependency/build dirs are excluded.
 *
 * No language allowlist: we glob every file and KEEP whatever looks like source
 * text, excluding only binaries, media, archives, data blobs, lockfiles and
 * oversized/generated files. A new language (`.cs`, `.vue`, `.kt`, …) is indexed
 * automatically — discovery adapts to the repo instead of being hand-curated.
 *
 * Returns paths relative to `cwd`.
 */

import globby from 'globby';
import {
  constants,
  lstatSync,
  realpathSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
} from 'node:fs';
import path from 'node:path';
import {
  MAX_TEXT_FILE_BYTES,
  assertSafeDiscoverScope,
  isBinaryBuffer,
  isExcludedSecretFilePath,
  isSafeRelativePath,
  isStrictlyInside,
} from '../path-policy';

const IGNORE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/coverage/**',
  '**/.git/**',
  '**/.kb/**',
  '**/bin/**',
  '**/obj/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/vendor/**',
  '**/__pycache__/**',
];

/**
 * Non-source extensions — binary, media, archives, data blobs, sourcemaps,
 * minified bundles. Everything NOT here is treated as source if it is text.
 */
const DENY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'ico', 'webp', 'bmp', 'tif', 'tiff', 'avif',
  'mp4', 'mov', 'avi', 'webm', 'mp3', 'wav', 'ogg', 'flac', 'pdf',
  'woff', 'woff2', 'ttf', 'eot', 'otf',
  'zip', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'rar', '7z',
  'exe', 'dll', 'so', 'dylib', 'bin', 'wasm', 'class', 'node', 'pdb',
  'xlsx', 'xls', 'docx', 'doc', 'pptx', 'ppt', 'parquet', 'db', 'sqlite',
  'map', 'min.js', 'min.css', 'snap',
  // Bulk data / logs / dumps — text, but no semantic value and they bloat the
  // index + embedding cost (the old extension allowlist excluded these by omission).
  'csv', 'tsv', 'ndjson', 'jsonl', 'log', 'sql', 'dump', 'out',
]);

/** Generated/lock files that are text but carry no semantic signal. */
const DENY_FILE = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.sum', 'Cargo.lock', 'composer.lock',
]);

function extOf(file: string): string {
  const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
  if (name.endsWith('.min.js')) {
    return 'min.js';
  }
  if (name.endsWith('.min.css')) {
    return 'min.css';
  }
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1);
}

/** Open safely with `O_NOFOLLOW`, verify file identity/size, and sniff first 4 KB for NUL. */
function isReadableTextFile(realCwd: string, abs: string): boolean {
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    return false;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size === 0 || lst.size > MAX_TEXT_FILE_BYTES) {
    return false;
  }

  let realAbs: string;
  try {
    realAbs = realpathSync(abs);
  } catch {
    return false;
  }
  if (!isStrictlyInside(realCwd, realAbs)) {
    return false;
  }

  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(abs, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size === 0 || fst.size > MAX_TEXT_FILE_BYTES) {
      return false;
    }
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return false;
    }
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return n > 0 && !isBinaryBuffer(buf.subarray(0, n));
  } catch {
    return false; // unreadable or symlink race ⇒ skip
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Strip trailing slashes without a backtracking regex (avoids polynomial ReDoS). */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return s.slice(0, end);
}

/** Scope the engine discovers against — config-driven include/exclude globs. */
export interface DiscoverScope {
  /** Repo-relative roots/globs to index. Empty/undefined ⇒ whole repo. */
  include?: string[];
  /** Globs subtracted from the include set (added to the ignore list). */
  exclude?: string[];
}

export async function discover(cwd: string, scope?: DiscoverScope): Promise<string[]> {
  const safeScope = assertSafeDiscoverScope(cwd, scope);
  const include = safeScope?.include && safeScope.include.length > 0 ? safeScope.include : ['.'];
  const exclude = safeScope?.exclude ?? [];
  const realCwd = realpathSync(cwd);

  // Each include root → a recursive glob ('.' ⇒ whole repo). exclude globs
  // join the ignore list, so they're subtracted from whatever include matched.
  const patterns = include.map((p) => {
    const base = p && p !== '.' ? trimTrailingSlashes(p) : '';
    return base ? `${base}/**/*` : '**/*';
  });

  const candidates = await globby(patterns, {
    cwd,
    ignore: [...IGNORE, ...exclude],
    dot: false,
    followSymbolicLinks: false,
    gitignore: false,
    onlyFiles: true,
  });

  return candidates.filter((rel) => {
    if (!isSafeRelativePath(rel)) {
      return false;
    }
    if (isExcludedSecretFilePath(rel)) {
      return false;
    }
    if (DENY_FILE.has(path.basename(rel))) {
      return false;
    }
    if (DENY_EXT.has(extOf(rel))) {
      return false;
    }
    const abs = path.resolve(cwd, rel);
    return isReadableTextFile(realCwd, abs);
  });
}
