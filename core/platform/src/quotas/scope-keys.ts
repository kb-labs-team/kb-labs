/**
 * @module @kb-labs/core-platform/quotas/scope-keys
 *
 * Canonical 5-part composite scope keys, UTC window bucket keys, UTC reset
 * timestamps, and hierarchy resolution chains (ADR-0076 §2 & §6).
 */

import type { BillingContext, QuotaScopeType, QuotaWindow } from './types.js';

export interface ScopeCoordinate {
  installationId: string;
  tenantId: string;
  projectId: string;
  scopeType: QuotaScopeType;
  scopeId: string;
}

export interface CanonicalScopeCoordinate extends ScopeCoordinate {
  scopeKey: string;
}

function validateSegment(value: string, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RangeError(`Scope coordinate "${name}" must be a non-empty string`);
  }
  if (value.includes('|')) {
    throw new RangeError(
      `Scope coordinate "${name}" must not contain "|": ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * Normalize a scope coordinate to canonical ADR-0076 §2 rules:
 * - `installation`: `ten:'_all'`, `prj:'_all'`, `id:'_all'`
 * - `tenant`, `project_default`: `prj:'_org'`
 * - `app` with `_platform`/`_org` projectId: `prj:'_org'`
 * - `project`, `user_default`, `user`, `automation`, project-bound `app`: `prj:'<projectId>'`
 */
export function normalizeScopeCoordinate(
  coord: ScopeCoordinate,
): ScopeCoordinate {
  const installationId = validateSegment(coord.installationId, 'installationId');

  if (coord.scopeType === 'installation') {
    return {
      installationId,
      tenantId: '_all',
      projectId: '_all',
      scopeType: 'installation',
      scopeId: '_all',
    };
  }

  const tenantId = validateSegment(coord.tenantId, 'tenantId');

  if (coord.scopeType === 'tenant') {
    return {
      installationId,
      tenantId,
      projectId: '_org',
      scopeType: 'tenant',
      scopeId: tenantId,
    };
  }

  if (coord.scopeType === 'project_default') {
    return {
      installationId,
      tenantId,
      projectId: '_org',
      scopeType: 'project_default',
      scopeId: '_default',
    };
  }

  const rawProjectId = validateSegment(coord.projectId, 'projectId');
  const isOrgWideApp =
    coord.scopeType === 'app' &&
    (rawProjectId === '_platform' || rawProjectId === '_org');
  const projectId = isOrgWideApp ? '_org' : rawProjectId;

  if (coord.scopeType === 'project') {
    return {
      installationId,
      tenantId,
      projectId,
      scopeType: 'project',
      scopeId: projectId,
    };
  }

  if (coord.scopeType === 'user_default') {
    return {
      installationId,
      tenantId,
      projectId,
      scopeType: 'user_default',
      scopeId: '_default',
    };
  }

  const scopeId = validateSegment(coord.scopeId, 'scopeId');
  return {
    installationId,
    tenantId,
    projectId,
    scopeType: coord.scopeType,
    scopeId,
  };
}

/**
 * Produce the canonical 5-part composite scope key:
 * `inst:<installationId>|ten:<tenantId>|prj:<projectId>|kind:<scopeType>|id:<scopeId>`
 */
export function buildScopeKey(coord: ScopeCoordinate): string {
  const norm = normalizeScopeCoordinate(coord);
  return `inst:${norm.installationId}|ten:${norm.tenantId}|prj:${norm.projectId}|kind:${norm.scopeType}|id:${norm.scopeId}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Build canonical UTC window bucket key for a quota window (ADR-0076 §2).
 */
export function buildUtcWindowBucketKey(
  window: QuotaWindow,
  nowMs: number,
  executionId?: string,
): string {
  if (window === 'gauge') {
    return 'gauge';
  }
  if (window === 'per_call') {
    return 'per_call';
  }
  if (window === 'per_execution') {
    if (!executionId || executionId.length === 0) {
      throw new RangeError(
        'executionId is required for per_execution window bucket keys',
      );
    }
    return `per_execution:${executionId}`;
  }

  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = pad2(d.getUTCMonth() + 1);
  if (window === 'calendar_month') {
    return `${year}-${month}`;
  }
  const day = pad2(d.getUTCDate());
  if (window === 'day') {
    return `${year}-${month}-${day}`;
  }
  const hour = pad2(d.getUTCHours());
  if (window === 'hour') {
    return `${year}-${month}-${day}T${hour}`;
  }
  const minute = pad2(d.getUTCMinutes());
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

/**
 * Compute the ISO-8601 UTC timestamp of the next reset boundary for a window.
 */
export function getNextUtcResetIso(window: QuotaWindow, nowMs: number): string {
  if (window === 'gauge' || window === 'per_call' || window === 'per_execution') {
    return 'never';
  }

  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();

  if (window === 'minute') {
    return new Date(Date.UTC(year, month, day, hour, minute + 1, 0, 0)).toISOString();
  }
  if (window === 'hour') {
    return new Date(Date.UTC(year, month, day, hour + 1, 0, 0, 0)).toISOString();
  }
  if (window === 'day') {
    return new Date(Date.UTC(year, month, day + 1, 0, 0, 0, 0)).toISOString();
  }
  return new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)).toISOString();
}

/**
 * Resolve the hierarchy chain from most-specific actor scope up to installation.
 *
 * - Project-bound scopes: `actor (prj:<projectId>) -> project -> tenant -> installation`
 * - Org-wide apps (`_platform`/`_org`): `app (prj:_org) -> tenant -> installation`
 *   (skips `project` and `project_default`).
 */
export function buildHierarchyChain(
  billing: BillingContext,
  actorScopeType?: 'user' | 'automation' | 'app',
): CanonicalScopeCoordinate[] {
  const effectiveActorType: 'user' | 'automation' | 'app' | undefined =
    actorScopeType ??
    (billing.subjectKind === 'user' ||
    billing.subjectKind === 'automation' ||
    billing.subjectKind === 'app'
      ? billing.subjectKind
      : undefined);

  const isOrgWide =
    billing.projectId === '_platform' || billing.projectId === '_org';

  const coords: ScopeCoordinate[] = [];

  if (effectiveActorType && billing.subjectId) {
    coords.push({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: isOrgWide ? '_org' : billing.projectId,
      scopeType: effectiveActorType,
      scopeId: billing.subjectId,
    });
  }

  if (!isOrgWide) {
    coords.push({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType: 'project',
      scopeId: billing.projectId,
    });
  }

  coords.push({
    installationId: billing.installationId,
    tenantId: billing.tenantId,
    projectId: '_org',
    scopeType: 'tenant',
    scopeId: billing.tenantId,
  });

  coords.push({
    installationId: billing.installationId,
    tenantId: '_all',
    projectId: '_all',
    scopeType: 'installation',
    scopeId: '_all',
  });

  return coords.map((coord) => {
    const norm = normalizeScopeCoordinate(coord);
    return {
      ...norm,
      scopeKey: buildScopeKey(norm),
    };
  });
}
