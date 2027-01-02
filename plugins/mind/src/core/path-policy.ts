/**
 * Workspace path, indexId, secret-exclusion, and safe-read containment policy
 * shared across discovery, ingest, incremental sync, manifest store, and
 * vector collection scoping.
 */

import { constants, realpathSync, lstatSync } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { INDEX_ID_PATTERN, isSafeRelativePath } from '../contracts/schema/validation.js';

export { INDEX_ID_PATTERN, isSafeRelativePath };

/** Skip empty and oversized (usually generated/minified) files. */
export const MAX_TEXT_FILE_BYTES = 512 * 1024;

const ALLOWED_SECRET_LIKE_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const DENIED_EXACT_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const DENIED_EXTENSIONS = [
  '.env',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.agekey',
  '.tfstate',
  '.tfvars',
];

const DENIED_PREFIXES = [
  '.env.',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
];

export function assertValidIndexId(indexId: string): string {
  if (typeof indexId !== 'string' || !INDEX_ID_PATTERN.test(indexId)) {
    throw new Error(
      `mind: invalid indexId "${indexId}" — must match ${INDEX_ID_PATTERN.source}`,
    );
  }
  return indexId;
}

export function assertSafeRelativePath(relPath: string, label = 'path'): string {
  if (!isSafeRelativePath(relPath)) {
    throw new Error(
      `mind: invalid ${label} "${relPath}" — must be a safe workspace-relative path`,
    );
  }
  return relPath;
}

function stripTrailingDotsAndSpaces(s: string): string {
  let end = s.length;
  while (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code === 46 /* '.' */ || code === 32 /* ' ' */) {
      end--;
    } else {
      break;
    }
  }
  return s.slice(0, end);
}

export function isExcludedSecretFilePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/');
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => {
    const lower = stripTrailingDotsAndSpaces(s).toLowerCase();
    return lower === '.git' || lower === '.kb';
  })) {
    return true;
  }

  const rawBase = (segments[segments.length - 1] ?? '').toLowerCase();
  if (!rawBase) {
    return false;
  }
  // Check allowlist strictly against the unstripped basename so variants like `.env.example.` stay blocked.
  if (ALLOWED_SECRET_LIKE_BASENAMES.has(rawBase)) {
    return false;
  }
  const base = stripTrailingDotsAndSpaces(rawBase);
  if (DENIED_EXACT_BASENAMES.has(base)) {
    return true;
  }
  if (DENIED_PREFIXES.some((prefix) => base.startsWith(prefix))) {
    return true;
  }
  if (DENIED_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return true;
  }
  if (base.includes('.tfstate.')) {
    return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) {
    return true;
  }
  return false;
}

/** Cheap binary sniff: a NUL byte in the first `sampleBytes` bytes ⇒ binary. */
export function isBinaryBuffer(buf: Buffer, sampleBytes = 4096): boolean {
  const end = Math.min(buf.length, sampleBytes);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function isNotEscaping(rel: string): boolean {
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isWithinOrEqual(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || isNotEscaping(rel);
}

export function isStrictlyInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && isNotEscaping(rel);
}

/** Extract the static directory/file prefix before the first glob metacharacter. */
function staticGlobPrefix(pattern: string): string {
  const normalized = pattern.replaceAll('\\', '/');
  let cut = normalized.length;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' || ch === '?' || ch === '[' || ch === '{') {
      cut = i;
      break;
    }
  }
  if (cut === normalized.length) {
    return normalized;
  }
  const before = normalized.slice(0, cut);
  if (before.endsWith('/')) {
    return before;
  }
  const lastSlash = before.lastIndexOf('/');
  return lastSlash === -1 ? '.' : before.slice(0, lastSlash);
}

function isErrnoCode(err: unknown, code: string): boolean {
  return err !== null && typeof err === 'object' && 'code' in err && (err as NodeJS.ErrnoException).code === code;
}

function pathExistsLstat(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
      return false;
    }
    throw err;
  }
}

function assertSafeScopeEntry(entry: string, label: string): void {
  assertSafeRelativePath(entry, label);
  if (entry.startsWith('!')) {
    throw new Error(`mind: invalid ${label} "${entry}" — negation patterns are not allowed`);
  }
}

function assertPrefixWithinRoot(
  entry: string,
  resolvedCwd: string,
  realCwd: string,
): void {
  let candidate = path.resolve(resolvedCwd, staticGlobPrefix(entry));
  while (candidate !== resolvedCwd) {
    if (pathExistsLstat(candidate)) {
      let realTarget: string;
      try {
        realTarget = realpathSync(candidate);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`mind: scope.include entry "${entry}" could not be resolved safely (${reason})`);
      }
      if (!isWithinOrEqual(realCwd, realTarget)) {
        throw new Error(`mind: scope.include entry "${entry}" escapes workspace root`);
      }
      return;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return;
    }
    candidate = parent;
  }
}

export function assertSafeDiscoverScope(
  cwd: string,
  scope?: { include?: string[]; exclude?: string[] },
): { include?: string[]; exclude?: string[] } | undefined {
  if (!scope) {
    return scope;
  }

  for (const entry of scope.exclude ?? []) {
    assertSafeScopeEntry(entry, 'scope.exclude');
  }

  const includes = scope.include ?? [];
  for (const entry of includes) {
    assertSafeScopeEntry(entry, 'scope.include');
  }

  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) {
      return scope;
    }
    throw err;
  }

  const resolvedCwd = path.resolve(cwd);
  for (const entry of includes) {
    assertPrefixWithinRoot(entry, resolvedCwd, realCwd);
  }

  return scope;
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'ELOOP', 'ENOTDIR', 'EISDIR']);

function isIgnorableFsError(err: unknown): boolean {
  if (err === null || typeof err !== 'object' || !('code' in err)) {
    return false;
  }
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && IGNORABLE_FS_CODES.has(code);
}

async function resolveSafeFileIdentity(
  cwd: string,
  relPath: string,
  maxBytes: number,
): Promise<{ abs: string; dev: number; ino: number } | null> {
  const realCwd = await realpath(cwd);
  const abs = path.resolve(cwd, relPath);
  const lst = await lstat(abs);
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size === 0 || lst.size > maxBytes) {
    return null;
  }
  const realAbs = await realpath(abs);
  if (!isStrictlyInside(realCwd, realAbs)) {
    return null;
  }
  return { abs, dev: lst.dev, ino: lst.ino };
}

async function readBoundedHandleText(
  handle: FileHandle,
  expected: { dev: number; ino: number },
  maxBytes: number,
): Promise<string | null> {
  const fst = await handle.stat();
  if (!fst.isFile() || fst.size === 0 || fst.size > maxBytes) {
    return null;
  }
  if (fst.dev !== expected.dev || fst.ino !== expected.ino) {
    return null;
  }

  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  while (total < buf.length) {
    const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
    if (bytesRead === 0) {
      break;
    }
    total += bytesRead;
  }
  if (total === 0 || total > maxBytes) {
    return null;
  }

  const slice = buf.subarray(0, total);
  return isBinaryBuffer(slice) ? null : slice.toString('utf8');
}

export async function readSafeWorkspaceTextFile(
  cwd: string,
  relPath: string,
  maxBytes = MAX_TEXT_FILE_BYTES,
): Promise<string | null> {
  assertSafeRelativePath(relPath, 'path');
  if (isExcludedSecretFilePath(relPath)) {
    return null;
  }

  let handle: FileHandle | undefined;
  try {
    const target = await resolveSafeFileIdentity(cwd, relPath, maxBytes);
    if (!target) {
      return null;
    }
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    handle = await open(target.abs, openFlags);
    return await readBoundedHandleText(handle, target, maxBytes);
  } catch (err) {
    if (isIgnorableFsError(err)) {
      return null;
    }
    throw err;
  } finally {
    await handle?.close();
  }
}
