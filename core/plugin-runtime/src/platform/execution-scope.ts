/**
 * @module @kb-labs/plugin-runtime/platform/execution-scope
 *
 * Platform-owned execution scope and canonical namespace encoding helpers.
 */

import { createHash } from 'node:crypto';
import { PermissionError } from '@kb-labs/plugin-contracts';

export interface ExecutionScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly userId: string;
  readonly actorType: 'plugin' | 'app';
  readonly principalId: string;
  readonly mode?: 'local' | 'secured';
}

export interface ExecutionScopeInput {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly actorType: 'plugin' | 'app';
  readonly principalId: string;
  readonly mode?: 'local' | 'secured';
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const MAX_SCOPE_SEGMENT_LENGTH = 128;

function assertCleanSegment(label: string, value: string | undefined, principalId: string): void {
  if (value === undefined) {
    return;
  }
  if (value.length > MAX_SCOPE_SEGMENT_LENGTH) {
    throw new PermissionError(
      `ExecutionScope ${label} exceeds maximum length of ${MAX_SCOPE_SEGMENT_LENGTH}`,
      { plugin: principalId, permission: 'platform.scope' },
    );
  }
  if (hasControlChar(value)) {
    throw new PermissionError(
      `ExecutionScope ${label} contains disallowed control characters`,
      { plugin: principalId, permission: 'platform.scope' },
    );
  }
}

/**
 * Normalize and validate an ExecutionScope for platform governance.
 *
 * - `mode === 'secured'`: fails closed if `tenantId` is missing/blank.
 * - `mode === 'local'` (default): defaults missing `tenantId` to `'local'`,
 *   `userId` to `'local-admin'`, and `projectId` to `'_platform'`.
 */
export function normalizeExecutionScope(input: ExecutionScopeInput): ExecutionScope {
  const mode = input.mode ?? 'local';
  const rawPrincipal = input.principalId;

  if (typeof rawPrincipal !== 'string') {
    throw new PermissionError(
      'ExecutionScope principalId must be a non-empty string',
      { plugin: '', permission: 'platform.scope' },
    );
  }

  assertCleanSegment('principalId', rawPrincipal, rawPrincipal);
  const principalId = rawPrincipal.trim();
  if (!principalId) {
    throw new PermissionError(
      'ExecutionScope principalId must be a non-empty string',
      { plugin: '', permission: 'platform.scope' },
    );
  }
  if (principalId.startsWith('sys__') || principalId.startsWith('auth:')) {
    throw new PermissionError(
      `ExecutionScope principalId '${principalId}' uses a reserved prefix`,
      { plugin: principalId, permission: 'platform.scope' },
    );
  }

  assertCleanSegment('tenantId', input.tenantId, principalId);
  assertCleanSegment('projectId', input.projectId, principalId);
  assertCleanSegment('userId', input.userId, principalId);

  if (mode === 'secured') {
    const tenantId = input.tenantId?.trim();
    if (!tenantId) {
      throw new PermissionError(
        'ExecutionScope tenantId is required in secured mode',
        { plugin: principalId, permission: 'platform.scope' },
      );
    }
    const projectId = input.projectId?.trim() || '_platform';
    const userId = input.userId?.trim() || '_system';
    return {
      tenantId,
      projectId,
      userId,
      actorType: input.actorType,
      principalId,
      mode,
    };
  }

  const tenantId = input.tenantId?.trim() || 'local';
  const projectId = input.projectId?.trim() || '_platform';
  const userId = input.userId?.trim() || 'local-admin';
  return {
    tenantId,
    projectId,
    userId,
    actorType: input.actorType,
    principalId,
    mode,
  };
}

/**
 * Encode a single scope segment so delimiters (`.`, `*`, `:`, `/`, `%`, etc.)
 * cannot escape or collide with sibling segments.
 */
export function encodeScopeSegment(value: string): string {
  return encodeURIComponent(value)
    .replace(/\./g, '%2E')
    .replace(/\*/g, '%2A')
    .replace(/:/g, '%3A')
    .replace(/!/g, '%21')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/'/g, '%27')
    .replace(/~/g, '%7E');
}

/**
 * Format the canonical cache/state namespace prefix for an ExecutionScope.
 */
export function formatCacheScopePrefix(
  scope: ExecutionScope,
  opts?: { userScoped?: boolean },
): string {
  const t = encodeScopeSegment(scope.tenantId);
  const p = encodeScopeSegment(scope.projectId);
  const pl = encodeScopeSegment(scope.principalId);

  if (opts?.userScoped === true) {
    const userId = scope.userId?.trim();
    if (!userId || (scope.mode === 'secured' && userId === '_system')) {
      throw new PermissionError(
        'User-scoped cache/state access requires a concrete userId',
        { plugin: scope.principalId, permission: 'platform.scope.user' },
      );
    }
    const u = encodeScopeSegment(userId);
    return `v1/t:${t}/p:${p}/u:${u}/pl:${pl}/`;
  }

  return `v1/t:${t}/p:${p}/pl:${pl}/`;
}

/**
 * Format the canonical object/blob storage namespace prefix for an ExecutionScope.
 */
export function formatStorageScopePrefix(scope: ExecutionScope): string {
  return `v1/t_${encodeScopeSegment(scope.tenantId)}/p_${encodeScopeSegment(scope.projectId)}/pl_${encodeScopeSegment(scope.principalId)}/`;
}

/**
 * Encode an identifier into a bounded, collision-free SQL-safe token.
 * Non-alphanumeric runs collapse to a single `_` and a 12-hex-character
 * SHA-256 suffix is always appended so distinct identifiers never collide.
 */
export function encodeSqlIdentifierToken(id: string): string {
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 12);
  const prefix = id
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 16);
  return prefix ? `${prefix}_${hash}` : `id_${hash}`;
}
