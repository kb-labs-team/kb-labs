/**
 * Pure wire-boundary validation helpers for Mind identifiers and relative paths.
 *
 * Kept inside `contracts/` (imports only `zod`) so request schemas and `core/`
 * share a single source of truth without violating dependency direction.
 */

import { z } from 'zod';

export const INDEX_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isSafeRelativePath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return false;
  }
  if (relPath.includes('\0')) {
    return false;
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const segments = relPath.replaceAll('\\', '/').split('/');
  return !segments.includes('..');
}

export const indexIdSchema = z
  .string()
  .regex(INDEX_ID_PATTERN, 'Invalid indexId: must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/');

export const optionalIndexIdSchema = indexIdSchema.optional();

export const safeRelativePathSchema = z
  .string()
  .refine(isSafeRelativePath, 'Invalid path: must be a safe workspace-relative path');

export const optionalSafeRelativePathSchema = safeRelativePathSchema.optional();
