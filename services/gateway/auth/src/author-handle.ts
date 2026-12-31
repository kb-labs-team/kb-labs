/**
 * @module @kb-labs/gateway-auth/author-handle
 *
 * Canonical author handle validation shared by Hub Registry public signup,
 * recovery, and login flows. Mirrors `@kb-labs/scaffold-core`'s
 * `validateAuthorHandle` rules so handles accepted at signup are guaranteed
 * valid for standalone scaffold and Registry package scopes (`@<handle>/*`).
 */

const AUTHOR_HANDLE_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

export const RESERVED_AUTHOR_HANDLES: ReadonlySet<string> = new Set([
  'kb-labs',
  'kblabs',
  'kb',
  'core',
  'sdk',
  'official',
  'system',
  'admin',
  'root',
  'registry',
  'marketplace',
]);

export function canonicalizeAuthorHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateAuthorHandle(handle: string): string | null {
  if (!handle) {
    return 'author handle is required';
  }
  if (RESERVED_AUTHOR_HANDLES.has(handle)) {
    return `author handle "${handle}" is reserved`;
  }
  if (!AUTHOR_HANDLE_RE.test(handle)) {
    return 'author handle must be 2-32 chars, lowercase a-z 0-9 -, start with a letter, and end with a letter or digit';
  }
  return null;
}

export function isReservedAuthorHandle(handle: string): boolean {
  return RESERVED_AUTHOR_HANDLES.has(canonicalizeAuthorHandle(handle));
}
