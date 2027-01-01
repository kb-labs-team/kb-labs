/**
 * @module @kb-labs/plugin-runtime/platform/billing-context
 *
 * Trusted `BillingContext` resolution and child-call derivation (ADR-0076 §5).
 *
 * Kept strictly separate from `ExecutionScope` (which owns namespace prefixing
 * only — INV-14).
 */

import { randomUUID } from 'node:crypto';
import type {
  BillingContext,
  QuotaFundingClass,
  QuotaSubjectKind,
} from '@kb-labs/core-platform';
import {
  PermissionError,
  type PluginCallerDescriptor,
} from '@kb-labs/plugin-contracts';

export interface ResolveBillingContextInput {
  readonly installationId?: string;
  readonly mode?: 'local' | 'secured';
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly caller?: PluginCallerDescriptor;
  readonly subjectKind?: QuotaSubjectKind;
  readonly subjectId?: string;
  readonly credentialKind?: string;
  readonly credentialId?: string;
  readonly executingPluginId: string;
  readonly executionId?: string;
  readonly operationId?: string;
  readonly fundingClass?: QuotaFundingClass;
  readonly settlementOwner?: boolean;
}

function inferSubjectKind(
  caller: PluginCallerDescriptor | undefined,
  mode: 'local' | 'secured',
): QuotaSubjectKind {
  if (!caller) {
    return mode === 'local' ? 'user' : 'system';
  }
  switch (caller.principalType) {
    case 'user':
    case 'pat':
    case 'proxy-session':
    case 'local':
      return 'user';
    case 'automation':
      return 'automation';
    case 'platform-app':
    case 'machine':
      return 'app';
    default:
      return mode === 'local' ? 'user' : 'system';
  }
}

/**
 * Resolve a trusted, immutable `BillingContext` for a plugin execution.
 *
 * - In `secured` mode: fails closed if `tenantId` is missing or blank.
 * - In `local` mode: defaults `tenantId` to `'local'`, `projectId` to `'_platform'`,
 *   and `subjectId` to `'local-admin'`.
 */
export function resolveBillingContext(
  input: ResolveBillingContextInput,
): BillingContext {
  const mode = input.mode ?? 'local';
  const executingPluginId = input.executingPluginId.trim();
  if (!executingPluginId) {
    throw new PermissionError(
      'BillingContext executingPluginId must be a non-empty string',
      { plugin: '', permission: 'platform.billing' },
    );
  }

  const installationId = input.installationId?.trim() || 'default';
  const rawTenantId = (input.tenantId ?? input.caller?.tenantId)?.trim();

  if (mode === 'secured' && !rawTenantId) {
    throw new PermissionError(
      'BillingContext tenantId is required in secured mode',
      { plugin: executingPluginId, permission: 'platform.billing' },
    );
  }

  const tenantId = rawTenantId || 'local';
  const projectId =
    (input.projectId ?? input.caller?.projectId)?.trim() || '_platform';

  const subjectKind = input.subjectKind ?? inferSubjectKind(input.caller, mode);
  const subjectId =
    input.subjectId?.trim() ||
    input.userId?.trim() ||
    input.caller?.userId?.trim() ||
    input.caller?.principalId?.trim() ||
    (mode === 'local' ? 'local-admin' : 'anonymous');

  const credentialKind =
    input.credentialKind?.trim() ||
    input.caller?.source?.trim() ||
    (mode === 'local' ? 'local' : 'unknown');

  const credentialId =
    input.credentialId?.trim() ||
    input.caller?.principalId?.trim() ||
    subjectId;

  const executionId = input.executionId?.trim() || randomUUID();
  const operationId = input.operationId?.trim() || randomUUID();
  const fundingClass: QuotaFundingClass = input.fundingClass ?? 'caller';
  const settlementOwner = input.settlementOwner ?? true;

  return Object.freeze({
    installationId,
    mode,
    tenantId,
    projectId,
    subjectKind,
    subjectId,
    credentialKind,
    credentialId,
    executingPluginId,
    executionId,
    operationId,
    fundingClass,
    settlementOwner,
  });
}

export interface DeriveChildBillingContextOverrides {
  readonly executingPluginId?: string;
  readonly operationId?: string;
  readonly fundingClass?: QuotaFundingClass;
}

/**
 * Derive a child `BillingContext` for nested calls (`ctx.invoke.call` and
 * child workflows).
 *
 * Preserves the parent billing subject and execution identity while assigning:
 * - a fresh `operationId` (guaranteeing distinct idempotency keys)
 * - `settlementOwner: false` (so nested calls never double-charge the parent)
 */
export function deriveChildBillingContext(
  parent: BillingContext,
  overrides?: DeriveChildBillingContextOverrides,
): BillingContext {
  const nextOperationId = overrides?.operationId?.trim() || randomUUID();
  const operationId =
    nextOperationId === parent.operationId ? randomUUID() : nextOperationId;

  return Object.freeze({
    installationId: parent.installationId,
    mode: parent.mode,
    tenantId: parent.tenantId,
    projectId: parent.projectId,
    subjectKind: parent.subjectKind,
    subjectId: parent.subjectId,
    credentialKind: parent.credentialKind,
    credentialId: parent.credentialId,
    executingPluginId:
      overrides?.executingPluginId?.trim() || parent.executingPluginId,
    executionId: parent.executionId,
    operationId,
    fundingClass: overrides?.fundingClass ?? parent.fundingClass,
    settlementOwner: false,
  });
}
