import type { QualityWindow } from '../contracts/index.js';

export {
  QualityServiceError,
  createInvalidInputError,
  createNotFoundError,
  createPolicyReadonlyError,
  toCliFailure,
  type QualityServiceErrorOptions,
} from './errors.js';

export function toPosixPath(input: string): string {
  const normalized = input.replace(/\\/g, '/').trim();
  const withoutDot = normalized.startsWith('./') ? normalized.slice(2) : normalized;
  if (withoutDot === '.' || withoutDot === '') {
    return '';
  }
  return withoutDot.replace(/\/+$/, '');
}

export function isQualityWindow(value: unknown): value is QualityWindow {
  return value === '7d' || value === '30d' || value === '90d';
}

export function sortObjectKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortObjectKeysDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = sortObjectKeysDeep(entry);
      }
    }
    return sorted as T;
  }
  return value;
}

export function isPermissionOrProtectedError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const name = 'name' in err && typeof err.name === 'string' ? err.name : '';
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  const message = 'message' in err && typeof err.message === 'string' ? err.message : '';
  return (
    name === 'PermissionError' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'PERMISSION_DENIED' ||
    /permission|security pattern|access denied/i.test(message)
  );
}

export function isReadOnlyWriteError(err: unknown): boolean {
  if (isPermissionOrProtectedError(err)) {
    return true;
  }
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code === 'EROFS' || err.code === 'ENOSPC';
  }
  return false;
}
